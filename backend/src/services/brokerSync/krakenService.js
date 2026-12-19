/**
 * Kraken spot sync (TradesHistory) with an API key + private key.
 *
 * Built against Kraken's docs, fetched 2026-12-01:
 *   Auth: https://docs.kraken.com/api/docs/guides/spot-rest-auth
 *   Rate limits: https://docs.kraken.com/api/docs/guides/spot-rest-ratelimits
 *   TradesHistory: https://docs.kraken.com/api/docs/rest-api/get-trade-history
 *   AssetPairs: https://docs.kraken.com/api/docs/rest-api/get-tradable-asset-pairs
 *
 * Signing: API-Sign = base64(HMAC-SHA512(base64decode(secret),
 *   uriPath + SHA256(nonce + urlencodedBody))). The nonce must always increase
 * per API key, so every private call for one key is serialised through a
 * queue and the nonce is a microsecond-scale counter that never repeats in
 * this process. Several processes sharing one key could still race, which is
 * why the setup steps ask for a dedicated key.
 *
 * Pagination uses with_cursor/cursor (offset `ofs` is deprecated in the docs).
 * Errors arrive as HTTP 200 with a non-empty `error` array.
 * Rate limit: history calls cost 2 against a counter of 15 decaying 0.33/s at
 * the Starter tier (the strictest), so calls are paced for that tier.
 *
 * Fees in TradesHistory are reported in the quote currency. Margin trades
 * (leverage) are tracked as their own market and may be short; their P&L is
 * computed from fills and does not include rollover fees. Kraken Futures is a
 * separate API (futures.kraken.com) and is not synced.
 */
const { normalizePositionQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const crypto = require('crypto');
const { CryptoExchangeBase, normalizeAsset, settlementCurrency, safeError } = require('./cryptoExchangeBase');

const API_BASE = 'https://api.kraken.com';
const TRADES_PATH = '/0/private/TradesHistory';
const PAIRS_PATH = '/0/public/AssetPairs';
const PAGE_SIZE = 100;
// TradesHistory's default page size, used when the server ignores with_cursor.
const LEGACY_PAGE_SIZE = 50;
const MAX_PAGES = 5000;
const PAIR_CACHE_MS = 6 * 60 * 60 * 1000;
const COUNTER_MAX = 15;
const COUNTER_DECAY_PER_SECOND = 0.33;
const HISTORY_CALL_COST = 2;

const queues = new Map();
const nonces = new Map();
const counters = new Map();
let pairCache = { at: 0, pairs: null };

function keyId(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey)).digest('hex');
}

function nextNonce(apiKey) {
  const id = keyId(apiKey);
  const candidate = Date.now() * 1000;
  const nonce = Math.max(candidate, (nonces.get(id) || 0) + 1);
  nonces.set(id, nonce);
  return String(nonce);
}

function sign(path, body, nonce, secret) {
  const hash = crypto.createHash('sha256').update(nonce + body).digest();
  return crypto.createHmac('sha512', Buffer.from(secret, 'base64'))
    .update(Buffer.concat([Buffer.from(path), hash]))
    .digest('base64');
}

/** Run calls for one API key strictly one after another (nonce ordering). */
function enqueue(apiKey, task) {
  const id = keyId(apiKey);
  const previous = queues.get(id) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  queues.set(id, tail);
  tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
  return run;
}

function classifyKrakenError(errors = []) {
  const text = errors.join(', ');
  if (/EAPI:Invalid key|EAPI:Invalid signature|EAPI:Bad request/i.test(text)) {
    return safeError('Kraken rejected the API key or private key.', { status: 400 });
  }
  if (/EGeneral:Permission denied|EAPI:Feature disabled/i.test(text)) {
    return safeError('This Kraken API key needs the "Query closed orders & trades" permission.', { status: 400 });
  }
  if (/EAPI:Invalid nonce/i.test(text)) {
    return safeError('Kraken rejected the request nonce. Use a dedicated API key for TradeTally that no other app uses.', { status: 400, transient: true });
  }
  if (/otp|EAPI:Invalid OTP/i.test(text)) {
    return safeError('This Kraken API key requires a 2FA password. Create a key without 2FA for TradeTally.', { status: 400 });
  }
  if (/Rate limit|Throttled|EService|EGeneral:Temporary lockout|EGeneral:Internal error/i.test(text)) {
    return safeError('Kraken is rate limiting or temporarily unavailable. Please try again shortly.', { transient: true });
  }
  return safeError('Kraken could not complete the request. Please try syncing again.');
}

function pairFromWsname(wsname) {
  const [base, quote, ...rest] = String(wsname || '').split('/');
  if (!base || !quote || rest.length) return null;
  return { base: normalizeAsset(base), quote: normalizeAsset(quote) };
}

class KrakenService extends CryptoExchangeBase {
  constructor() {
    super({ brokerType: 'kraken', displayName: 'Kraken', logPrefix: 'KRAKEN' });
    this.descriptor = {
      brokerType: 'kraken',
      displayName: 'Kraken',
      category: 'crypto',
      abbrev: 'KR',
      tagline: 'Spot and margin trade history',
      docsUrl: 'https://support.kraken.com/articles/360000919966-how-to-create-an-api-key',
      credentialFields: [
        { key: 'api_key', label: 'API key', type: 'text', required: true },
        { key: 'api_secret', label: 'Private key', type: 'password', required: true }
      ],
      setupSteps: [
        'In Kraken, go to Settings > API and create a new key used only by TradeTally.',
        'Grant only "Query closed orders & trades". Leave funds, trading and withdrawal permissions off.',
        'Do not add a 2FA password to the key.',
        'Paste the API key and private key here. Spot and margin trades are synced; Kraken Futures is not.'
      ]
    };
  }

  credentials(bundle = {}) {
    const apiKey = String(bundle.api_key || '').trim();
    const secret = String(bundle.api_secret || '').trim();
    if (!apiKey || !secret) throw safeError('Kraken API key and private key are required.', { status: 400 });
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(secret) || Buffer.from(secret, 'base64').length < 32) {
      throw safeError('The Kraken private key should be the base64 string shown when the key was created.', { status: 400 });
    }
    return { apiKey, secret };
  }

  /** Wait until a call of `cost` fits under the Starter-tier counter. */
  async throttle(apiKey, cost) {
    const id = keyId(apiKey);
    const now = Date.now();
    const state = counters.get(id) || { value: 0, at: now };
    const decayed = Math.max(0, state.value - ((now - state.at) / 1000) * COUNTER_DECAY_PER_SECOND);
    const overflow = decayed + cost - COUNTER_MAX;
    let waitMs = 0;
    if (overflow > 0) waitMs = Math.ceil((overflow / COUNTER_DECAY_PER_SECOND) * 1000);
    if (waitMs > 0) await this.sleep(waitMs);
    counters.set(id, { value: Math.max(0, decayed - (waitMs / 1000) * COUNTER_DECAY_PER_SECOND) + cost, at: Date.now() });
  }

  async privateCall(creds, path, params = {}, { cost = 1, retries = 3 } = {}) {
    return enqueue(creds.apiKey, async () => {
      for (let attempt = 0; ; attempt++) {
        await this.throttle(creds.apiKey, cost);
        const nonce = nextNonce(creds.apiKey);
        const body = new URLSearchParams({ nonce, ...params }).toString();
        let response;
        try {
          response = await axios.post(`${API_BASE}${path}`, body, {
            headers: {
              'API-Key': creds.apiKey,
              'API-Sign': sign(path, body, nonce, creds.secret),
              'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
              Accept: 'application/json'
            },
            timeout: 30000,
            maxRedirects: 0
          });
        } catch (error) {
          const status = error.response?.status;
          const transient = !status || status === 429 || status >= 500;
          if (transient && attempt < retries) {
            await this.sleep(Math.min(30000, 2000 * (attempt + 1)));
            continue;
          }
          // Never rethrow the axios error: it holds the signed headers.
          throw safeError(`Kraken could not complete the request${status ? ` (HTTP ${status})` : ''}. Please try syncing again.`, { transient });
        }
        const errors = Array.isArray(response.data?.error) ? response.data.error : [];
        if (errors.length) {
          const error = classifyKrakenError(errors);
          if (error.transient && !/nonce/i.test(error.message) && attempt < retries) {
            // Rate limited: let the counter drain fully before retrying.
            counters.set(keyId(creds.apiKey), { value: COUNTER_MAX, at: Date.now() });
            await this.sleep(Math.min(60000, 10000 * (attempt + 1)));
            continue;
          }
          throw error;
        }
        return response.data?.result || {};
      }
    });
  }

  async loadPairs() {
    if (pairCache.pairs && Date.now() - pairCache.at < PAIR_CACHE_MS) return pairCache.pairs;
    let response;
    try {
      response = await axios.get(`${API_BASE}${PAIRS_PATH}`, { timeout: 30000, maxRedirects: 0 });
    } catch (error) {
      throw safeError('Kraken pair list is unavailable. Please try again shortly.', { transient: true });
    }
    if (Array.isArray(response.data?.error) && response.data.error.length) throw classifyKrakenError(response.data.error);
    const result = response.data?.result || {};
    const pairs = new Map();
    for (const [key, info] of Object.entries(result)) {
      const parsed = pairFromWsname(info?.wsname);
      if (!parsed) continue;
      const entry = { ...parsed, key };
      pairs.set(key, entry);
      if (info.altname) pairs.set(info.altname, entry);
      if (info.wsname) pairs.set(info.wsname, entry);
    }
    if (!pairs.size) throw safeError('Kraken returned an empty pair list.', { transient: true });
    pairCache = { at: Date.now(), pairs };
    return pairs;
  }

  async validateCredentials(bundle) {
    let creds;
    try {
      creds = this.credentials(bundle);
    } catch (error) {
      return { valid: false, message: error.message };
    }
    try {
      await this.privateCall(creds, TRADES_PATH, { limit: '1' }, { cost: HISTORY_CALL_COST, retries: 0 });
      return { valid: true, message: 'Kraken connection is valid', accountLabel: 'Kraken' };
    } catch (error) {
      return { valid: false, message: error.message };
    }
  }

  async fetchTradePages(creds, { startDate } = {}) {
    const params = { with_cursor: 'true', limit: String(PAGE_SIZE) };
    if (startDate) params.start = String(Math.floor(Date.parse(`${String(startDate).slice(0, 10)}T00:00:00Z`) / 1000) - 1);

    const trades = new Map();
    const seenCursors = new Set();
    let cursor = null;
    let offset = 0;
    let legacyPaging = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const request = { ...params };
      if (cursor) request.cursor = cursor;
      if (legacyPaging) {
        // ofs must be absent or 0 whenever with_cursor is true.
        delete request.with_cursor;
        delete request.limit;
        request.ofs = String(offset);
      }
      const result = await this.privateCall(creds, TRADES_PATH, request, { cost: HISTORY_CALL_COST });
      const batch = Object.entries(result.trades || {});
      for (const [txid, trade] of batch) trades.set(txid, { ...trade, txid });

      // With with_cursor, cursor.next is present only while more trades
      // remain and count is always 0. A non-zero count without a cursor means
      // the server ignored with_cursor, so fall back to the deprecated ofs
      // paging (default 50 a page) until a short or empty page. count is not
      // a reliable total, so it never decides when to stop.
      if (legacyPaging || (!cursor && result.cursor?.next == null && Number(result.count) > 0)) {
        legacyPaging = true;
        offset += batch.length;
        if (batch.length < LEGACY_PAGE_SIZE) return trades;
        continue;
      }
      const next = result.cursor?.next ? String(result.cursor.next) : null;
      if (!next || batch.length === 0) return trades;
      if (seenCursors.has(next)) throw safeError('Kraken returned a repeated pagination cursor');
      seenCursors.add(next);
      cursor = next;
    }
    throw safeError('Kraken trade history exceeded the maximum supported page count');
  }

  async fetchFills(connection, { startDate } = {}) {
    const creds = this.credentials(connection.apiCredentials);
    const pairs = await this.loadPairs();
    const trades = await this.fetchTradePages(creds, { startDate });
    const skippedPairs = new Set();
    const unknownPairs = new Set();
    const fills = [];
    const ordered = [...trades.values()].sort((a, b) => Number(a.time) - Number(b.time));
    ordered.forEach((trade, sequence) => {
      const pair = pairs.get(trade.pair);
      if (!pair) {
        unknownPairs.add(String(trade.pair));
        return;
      }
      const currency = settlementCurrency(pair.quote);
      if (!currency) {
        skippedPairs.add(`${pair.base}/${pair.quote}`);
        return;
      }
      const fill = this.mapTrade(trade, pair, currency, sequence);
      if (fill) fills.push(fill);
    });
    const warnings = [];
    if (skippedPairs.size) warnings.push(`Pairs quoted in another crypto asset are not synced: ${[...skippedPairs].sort().join(', ')}.`);
    if (unknownPairs.size) warnings.push(`Kraken trades in unlisted pairs were skipped: ${[...unknownPairs].sort().join(', ')}.`);
    return { fills, warnings };
  }

  mapTrade(trade, pair, currency, sequence = 0) {
    const quantity = Number(trade.vol);
    const price = Number(trade.price);
    const seconds = Number(trade.time);
    const action = String(trade.type || '').toLowerCase();
    if (!(quantity > 0) || !(price > 0) || !Number.isFinite(seconds) || !['buy', 'sell'].includes(action)) return null;
    const misc = String(trade.misc || '').split(',').map(item => item.trim());
    const margin = Number(trade.margin) > 0 || misc.includes('closing') || trade.posstatus != null;
    const fee = Number(trade.fee);
    return {
      marketKey: `${margin ? 'margin' : 'spot'}:${pair.base}-${currency}`,
      symbol: pair.base,
      currency,
      action,
      quantity: normalizePositionQuantity(quantity),
      price,
      time: new Date(Math.round(seconds * 1000)).toISOString(),
      fees: Number.isFinite(fee) ? fee : 0,
      executionId: String(trade.txid),
      orderId: trade.ordertxid || null,
      allowShort: margin,
      sequence,
      extra: { pair: `${pair.base}/${pair.quote}`, ...(margin ? { margin: true } : {}) }
    };
  }
}

module.exports = new KrakenService();
module.exports.sign = sign;
module.exports.pairFromWsname = pairFromWsname;
module.exports.classifyKrakenError = classifyKrakenError;
module.exports.resetStateForTests = () => {
  queues.clear(); nonces.clear(); counters.clear(); pairCache = { at: 0, pairs: null };
};
