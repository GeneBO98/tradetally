const logger = require('../utils/logger');

// Finnhub's real-time trade WebSocket. One connection per API key, so run it
// in exactly one process (the one that runs the price monitor). The price
// monitor decides which symbols to subscribe and keeps polling everything the
// stream does not cover.
//
// Env:
//   FINNHUB_WEBSOCKET_ENABLED=true     opt in (off by default)
//   FINNHUB_WEBSOCKET_MAX_SYMBOLS=250  plan cap (Free 50, Basic+ 250)

const STREAM_URL = 'wss://ws.finnhub.io';
const DEFAULT_MAX_SYMBOLS = 50;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 60 * 1000;
// Finnhub sends a ping message roughly every 30-60s even when nothing trades.
const SILENCE_TIMEOUT_MS = 2 * 60 * 1000;
const LIVENESS_CHECK_MS = 30 * 1000;

function getPositiveIntEnv(name, fallback) {
  const value = parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

class FinnhubStreamService {
  constructor({ WebSocketImpl = globalThis.WebSocket, now = () => Date.now() } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.socket = null;
    this.connected = false;
    this.started = false;
    this.desiredSymbols = new Set();
    this.subscribedSymbols = new Set();
    this.lastTradeAt = new Map();
    this.pendingTrades = new Map();
    this.lastMessageAt = 0;
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.livenessTimer = null;
    this.tradeListeners = new Set();
  }

  get maxSymbols() {
    return getPositiveIntEnv('FINNHUB_WEBSOCKET_MAX_SYMBOLS', DEFAULT_MAX_SYMBOLS);
  }

  isEnabled() {
    const provider = String(process.env.MARKET_DATA_PROVIDER || 'finnhub').trim().toLowerCase();
    return process.env.FINNHUB_WEBSOCKET_ENABLED === 'true'
      && provider !== 'fmp'
      && Boolean(process.env.FINNHUB_API_KEY)
      && typeof this.WebSocketImpl === 'function';
  }

  isConnected() {
    return this.connected;
  }

  start() {
    if (this.started || !this.isEnabled()) return false;
    this.started = true;
    this.connect();
    this.livenessTimer = setInterval(() => this.checkLiveness(), LIVENESS_CHECK_MS);
    this.livenessTimer.unref?.();
    logger.info(`[FINNHUB-WS] Stream started (cap ${this.maxSymbols} symbols)`);
    return true;
  }

  stop() {
    this.started = false;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.livenessTimer);
    this.reconnectTimer = null;
    this.livenessTimer = null;
    this.closeSocket();
  }

  connect() {
    if (!this.started) return;
    let socket;
    try {
      // The URL carries the API key: never log it.
      socket = new this.WebSocketImpl(`${STREAM_URL}?token=${process.env.FINNHUB_API_KEY}`);
    } catch (error) {
      logger.warn(`[FINNHUB-WS] Could not open stream: ${error.message}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.lastMessageAt = this.now();

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.connected = true;
      this.reconnectDelayMs = RECONNECT_MIN_MS;
      this.lastMessageAt = this.now();
      this.subscribedSymbols.clear();
      logger.info('[FINNHUB-WS] Connected');
      this.syncSubscriptions();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(event.data);
    };
    socket.onerror = () => {
      // onclose follows and handles reconnecting.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.connected = false;
      this.subscribedSymbols.clear();
      if (this.started) {
        logger.warn(`[FINNHUB-WS] Disconnected (code ${event?.code ?? 'unknown'}); reconnecting in ${Math.round(this.reconnectDelayMs / 1000)}s`);
        this.scheduleReconnect();
      }
    };
  }

  closeSocket() {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.subscribedSymbols.clear();
    if (socket) {
      try { socket.close(); } catch { /* already closed */ }
    }
  }

  scheduleReconnect() {
    if (!this.started || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  // A half-open socket can stay "open" without delivering anything. Finnhub
  // pings regularly, so prolonged silence means the connection is dead.
  checkLiveness() {
    if (!this.socket || !this.connected) return;
    if (this.now() - this.lastMessageAt > SILENCE_TIMEOUT_MS) {
      logger.warn('[FINNHUB-WS] No messages for 2 minutes; reconnecting');
      this.closeSocket();
      this.scheduleReconnect();
    }
  }

  handleMessage(raw) {
    this.lastMessageAt = this.now();
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }

    if (message?.type === 'trade' && Array.isArray(message.data)) {
      let added = false;
      for (const trade of message.data) {
        const symbol = typeof trade?.s === 'string' ? trade.s.toUpperCase() : null;
        const price = Number(trade?.p);
        const time = Number(trade?.t) || this.now();
        if (!symbol || !Number.isFinite(price) || price <= 0) continue;
        if (!this.subscribedSymbols.has(symbol)) continue;
        const previous = this.pendingTrades.get(symbol);
        if (!previous || time >= previous.time) {
          this.pendingTrades.set(symbol, { price, time });
        }
        this.lastTradeAt.set(symbol, this.now());
        added = true;
      }
      if (added) {
        for (const listener of this.tradeListeners) {
          try { listener(); } catch (error) { logger.warn(`[FINNHUB-WS] Trade listener failed: ${error.message}`); }
        }
      }
    } else if (message?.type === 'error') {
      logger.warn(`[FINNHUB-WS] Provider error: ${message.msg || 'unknown'}`);
    }
  }

  onTrades(listener) {
    this.tradeListeners.add(listener);
    return () => this.tradeListeners.delete(listener);
  }

  // `symbols` is in priority order; only the first maxSymbols are streamed.
  setSymbols(symbols) {
    const capped = [];
    const seen = new Set();
    for (const raw of symbols) {
      const symbol = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      capped.push(symbol);
      if (capped.length >= this.maxSymbols) break;
    }
    this.desiredSymbols = new Set(capped);
    this.syncSubscriptions();
    return capped;
  }

  syncSubscriptions() {
    if (!this.socket || !this.connected) return;
    for (const symbol of [...this.subscribedSymbols]) {
      if (!this.desiredSymbols.has(symbol)) {
        this.send({ type: 'unsubscribe', symbol });
        this.subscribedSymbols.delete(symbol);
        this.lastTradeAt.delete(symbol);
        this.pendingTrades.delete(symbol);
      }
    }
    for (const symbol of this.desiredSymbols) {
      if (!this.subscribedSymbols.has(symbol)) {
        this.send({ type: 'subscribe', symbol });
        this.subscribedSymbols.add(symbol);
      }
    }
  }

  send(payload) {
    try {
      this.socket.send(JSON.stringify(payload));
    } catch (error) {
      logger.warn(`[FINNHUB-WS] Send failed: ${error.message}`);
    }
  }

  // A symbol counts as covered only while the stream is up, it is subscribed
  // and it has traded recently. Anything else stays on REST polling.
  isCovered(symbol, maxSilenceMs) {
    if (!this.connected || !this.subscribedSymbols.has(symbol)) return false;
    const last = this.lastTradeAt.get(symbol);
    return last !== undefined && this.now() - last <= maxSilenceMs;
  }

  // Latest trade per symbol since the previous drain.
  drainTrades() {
    const trades = this.pendingTrades;
    this.pendingTrades = new Map();
    return trades;
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      connected: this.connected,
      maxSymbols: this.maxSymbols,
      subscribed: this.subscribedSymbols.size,
      recentlyTraded: [...this.lastTradeAt.values()].filter(at => this.now() - at <= 5 * 60 * 1000).length
    };
  }
}

const finnhubStreamService = new FinnhubStreamService();
module.exports = finnhubStreamService;
module.exports.FinnhubStreamService = FinnhubStreamService;
