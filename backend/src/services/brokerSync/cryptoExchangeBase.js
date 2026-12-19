/**
 * Shared sync machinery for crypto exchanges (Coinbase, Kraken, Hyperliquid).
 *
 * Trade shape: one trade per position cycle (flat -> flat) per market, the
 * same model the CSV importers use (utils/csv/parsers/generic.js). The cycle
 * building, fingerprinting and import (create / extend in place / skip) live
 * in positionCycles.js, shared with the generic OAuth brokers; see its header
 * for why per-lot pairing (OAuthBrokerBase.pairFillsToTrades) is not used.
 * Crypto orders fill in many fractional pieces, which is exactly where
 * per-lot pairing broke down first.
 *
 * Symbols: the bare base asset ticker ("BTC", "ETH"), which is what the app's
 * crypto price/chart paths recognise (cryptoAssets.js, finnhubClient
 * isCryptoSymbol -> CoinGecko). Kraken's XBT/XDG/NANO are mapped to BTC/DOGE/XNO.
 * instrument_type is 'crypto'. Pairing is keyed on the exchange market, not
 * the display symbol, so BTC-USD, BTC-EUR, spot BTC and a BTC perpetual never
 * net against each other.
 *
 * Currency: USD and USD stablecoin quotes are stored as USD. Fiat quotes
 * (EUR, GBP, ...) are stored in their native currency with original_currency
 * set; utils/tradeFx.js converts those rows at query time. Pairs quoted in
 * another crypto asset (ETH/BTC) are skipped with a warning because their
 * P&L is not in a currency the app can convert.
 *
 * Fees are exchange trading fees expressed in the quote currency and stored
 * in `fees` (as the Delta crypto CSV parser does). Fees an exchange charges in
 * the base asset reduce the received quantity instead (see hyperliquidService).
 */
const { addQuantity } = require('../../utils/tradeQuantity');
const OAuthBrokerBase = require('./oauthBrokerBase');
const BrokerConnection = require('../../models/BrokerConnection');
const { dateInTimezone } = require('../pnlEngine');
const { getUserTimezone } = require('../../utils/timezone');
const {
  buildPositionCycles,
  cycleFingerprint,
  stampSyncIdentity,
  weightedAverage,
  importCycleTrades,
  getUnsyncedTrades,
  finishImport,
  sigfig,
  isNearZero,
  toIso
} = require('./positionCycles');

const ASSET_ALIASES = Object.freeze({ XBT: 'BTC', XDG: 'DOGE', NANO: 'XNO' });

// Quotes treated as US dollars. Stablecoins trade within a fraction of a
// percent of USD; treating them as USD keeps P&L in a currency the app sums.
const USD_QUOTES = new Set([
  'USD', 'USDC', 'USDT', 'USDT0', 'PYUSD', 'DAI', 'USDG', 'USDH', 'USDE', 'FDUSD', 'TUSD', 'USDP', 'BUSD', 'RLUSD'
]);

const FIAT_QUOTES = new Set([
  'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'SGD', 'NZD', 'HKD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'ZAR',
  'AED', 'TRY', 'MXN', 'BRL', 'KRW', 'INR'
]);

function normalizeAsset(code) {
  const upper = String(code || '').trim().toUpperCase();
  return ASSET_ALIASES[upper] || upper;
}

/** 'USD' for USD/stablecoins, the ISO code for fiat, null for crypto quotes. */
function settlementCurrency(quote) {
  const code = normalizeAsset(quote);
  if (USD_QUOTES.has(code)) return 'USD';
  if (FIAT_QUOTES.has(code)) return code;
  return null;
}

function safeError(message, { transient = false, status } = {}) {
  const error = new Error(message);
  error.transient = transient;
  if (status) error.status = status;
  return error;
}

function fillExecutions(cycle) {
  return cycle.fills.map(fill => ({
    action: fill.action,
    quantity: fill.quantity,
    price: fill.price,
    datetime: fill.time,
    commission: 0,
    fees: fill.fees,
    execution_id: String(fill.executionId),
    order_id: fill.orderId != null ? String(fill.orderId) : null,
    // What a later sync needs to feed this fill back into the cycle builder.
    market_key: fill.marketKey,
    allow_short: Boolean(fill.allowShort),
    currency: fill.currency || null,
    ...(fill.extra || {})
  }));
}

// Stored execution fields that are not part of a fill's `extra`: the fill
// itself, sync stamps and the P&L engine's annotations.
const EXECUTION_CORE_FIELDS = new Set([
  'action', 'quantity', 'price', 'datetime', 'commission', 'fees', 'execution_id', 'order_id',
  'market_key', 'allow_short', 'currency', 'sync_fingerprint', 'sync_fill_ids', 'sync_fill_legs',
  'gross_realized_pnl', 'realized_pnl', 'exit_date', '_originalIndex'
]);

class CryptoExchangeBase extends OAuthBrokerBase {
  isEnabled() {
    return true;
  }

  /** Subclasses return { fills: [normalized fill], warnings: [string] }. */
  async fetchFills() {
    return { fills: [], warnings: [] };
  }

  /** Executions for one cycle; the default stores the raw fills. */
  buildExecutions(cycle) {
    return fillExecutions(cycle);
  }

  cycleToTrade(cycle, connection, timezone) {
    const opening = cycle.side === 'long' ? 'buy' : 'sell';
    const entries = cycle.fills.filter(fill => fill.action === opening);
    const exits = cycle.fills.filter(fill => fill.action !== opening);
    const executions = stampSyncIdentity(this.buildExecutions(cycle), cycle);
    const entryTime = cycle.openedAt;
    return {
      symbol: cycle.symbol,
      side: cycle.side,
      quantity: entries.reduce((sum, fill) => addQuantity(sum, fill.quantity), 0),
      entryPrice: weightedAverage(entries),
      exitPrice: cycle.closedAt ? weightedAverage(exits) : null,
      entryTime,
      exitTime: cycle.closedAt,
      tradeDate: dateInTimezone(entryTime, timezone),
      commission: 0,
      fees: cycle.fills.reduce((sum, fill) => sum + (fill.fees || 0), 0),
      broker: this.config.brokerType,
      instrumentType: 'crypto',
      accountIdentifier: this.accountIdentifier(connection),
      originalCurrency: cycle.currency || 'USD',
      exchangeRate: 1,
      executionData: executions,
      broker_trade_id: `${this.config.brokerType}:${cycle.fills[0].executionId}`
    };
  }

  accountIdentifier() {
    return null;
  }

  describeStats(stats) {
    const warnings = [];
    if (stats.unmatchedSellFills) {
      warnings.push(`${stats.unmatchedSellFills} sell fill(s) had no matching buy in the synced history (coins deposited or bought before the sync start) and were skipped.`);
    }
    if (stats.orphanFills) {
      warnings.push(`${stats.orphanFills} fill(s) belonged to positions opened before the available history and were skipped.`);
    }
    if (stats.positionMismatches) {
      warnings.push(`${stats.positionMismatches} fill(s) did not line up with the exchange-reported position; some history may be missing.`);
    }
    return warnings;
  }

  /**
   * A stored synced execution back as a cycle fill (seedStoredFills). Only
   * fill-shaped executions that recorded their market qualify; perp legs
   * (hyperliquidService) and rows from before market_key was stored do not,
   * and seedStoredFills then leaves the whole row out.
   *
   * Crypto market keys carry no account, so a row of another wallet (kept
   * with broker_connection_id NULL after its connection was removed) must not
   * join this connection's cycles: only rows stamped with this connection's
   * account identifier are used.
   */
  storedExecutionToFill(execution, row, isLegacy, connection = null) {
    if (isLegacy || !execution || typeof execution !== 'object' || !execution.market_key) return null;
    if (!connection || (row.account_identifier ?? null) !== (this.accountIdentifier(connection) ?? null)) return null;
    const action = String(execution.action || '').toLowerCase();
    const quantity = Math.abs(Number(execution.quantity));
    const price = Number(execution.price);
    // The stored time as written, so a re-cut cycle stores the same fill.
    const time = typeof execution.datetime === 'string' ? execution.datetime : toIso(execution.datetime);
    if (!['buy', 'sell'].includes(action) || !(quantity > 0) || !(price > 0) || !time || !toIso(time) || !execution.execution_id) return null;
    const id = String(execution.execution_id);
    const extra = {};
    for (const [key, value] of Object.entries(execution)) {
      if (!EXECUTION_CORE_FIELDS.has(key)) extra[key] = value;
    }
    return {
      marketKey: String(execution.market_key),
      symbol: row.symbol,
      currency: execution.currency || row.original_currency || 'USD',
      action,
      quantity,
      price,
      time,
      fees: Number(execution.fees) || 0,
      executionId: id,
      orderId: execution.order_id != null ? String(execution.order_id) : null,
      allowShort: execution.allow_short === true,
      storedTradeId: String(row.id),
      // Stored halves of a reversal: the close sorts before the open.
      sequence: id.endsWith(':close') ? -2 : (id.endsWith(':open') ? -1 : 0),
      ...(Object.keys(extra).length ? { extra } : {})
    };
  }

  async syncTrades(connection, options = {}) {
    const { startDate, endDate, syncLogId, importLimit = null } = options;
    if (!connection.apiCredentials) {
      throw new Error(`${this.config.displayName} credentials are missing. Reconnect the account.`);
    }

    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'fetching');
    // The end date is applied to whole cycles below, never to the fetch, so a
    // cycle that closes after it is not stored truncated.
    const { fills: fetched, warnings = [] } = await this.fetchFills(connection, { startDate });
    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'parsing', { tradesFetched: fetched.length });

    // Stored open trades (and synced trades closed inside the fetched span)
    // are fed back in, so a window that starts after a position opened still
    // closes it in place instead of dropping or shorting the closing fill.
    // Cycles made only of stored fills are left alone.
    for (const fill of fetched) fill.fetched = true;
    const { fills } = await this.seedStoredFills(connection, fetched, startDate);
    const { cycles: allCycles, stats } = buildPositionCycles(fills);
    const cycles = allCycles.filter(cycle => cycle.fills.some(fill => fill.fetched));
    const timezone = await getUserTimezone(connection.userId);
    const trades = cycles.map(cycle => ({
      ...this.cycleToTrade(cycle, connection, timezone),
      lastFillTime: cycle.fills[cycle.fills.length - 1].time
    }));
    if (syncLogId) await BrokerConnection.updateSyncLog(syncLogId, 'importing');
    return this.importCycleTrades(connection, trades, {
      startDate, endDate, importLimit, timezone,
      warnings: [...warnings, ...this.describeStats(stats)]
    });
  }

  importCycleTrades(connection, trades, options = {}) {
    return importCycleTrades(connection, trades, {
      ...options,
      brokerType: this.config.brokerType,
      logPrefix: this.config.logPrefix,
      legacyCheck: (trade, legacyRows) => (this.isDuplicateTrade(trade, legacyRows) ? { duplicate: true } : null),
      finish: result => this.finishImport(connection.userId, result)
    });
  }

  getUnsyncedTrades(userId, trades) {
    return getUnsyncedTrades(userId, trades);
  }

  finishImport(userId, result) {
    return finishImport(userId, result, { logPrefix: this.config.logPrefix });
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = {
  CryptoExchangeBase,
  buildPositionCycles,
  cycleFingerprint,
  normalizeAsset,
  settlementCurrency,
  safeError,
  toIso,
  sigfig,
  isNearZero
};
