/**
 * Hyperliquid sync from the public Info API. Needs only the wallet address;
 * no secret is stored or sent.
 *
 * Built against Hyperliquid's docs, fetched 2026-12-01:
 *   Info endpoint (userFillsByTime, userRole):
 *     https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint
 *   spotMeta: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/spot
 *   Rate limits: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits
 *
 * userFillsByTime returns at most 2000 fills per response, oldest first
 * (checked against the live API today). The docs say only the 10,000 most
 * recent fills are available; a live address returned more, so no hard cap
 * is assumed. Pages advance from the last returned
 * time (inclusive) and are de-duplicated on `tid`.
 *
 * Weight: 20 per call plus 1 per 20 fills returned, against 1200 per minute
 * per server IP, so a process-wide budget paces every connection together.
 *
 * Perpetuals: position state comes from `startPosition` + `side` + `sz`
 * (not from the `dir` label). Fills that flip a position are split. Each
 * closing fill becomes one grouped leg whose entry price is the one implied
 * by Hyperliquid's own `closedPnl` (exit -/+ closedPnl/size), so stored gross
 * P&L equals Hyperliquid's closed P&L exactly; `closedPnl` excludes fees
 * (opening fills carry closedPnl 0 alongside a fee). Funding payments are not
 * part of fills and are not synced. HIP-3 builder perps keep their
 * `dex:COIN` name and k-prefixed coins (kPEPE = 1000 PEPE) keep their name,
 * so their prices are never confused with the underlying asset.
 *
 * Spot: `@n` coins resolve through spotMeta (cached). Spot fills are stored
 * as raw fills; a fee charged in the base token reduces the received size.
 */
const Decimal = require('decimal.js');
const { normalizePositionQuantity, addQuantity } = require('../../utils/tradeQuantity');
const axios = require('axios');
const { CryptoExchangeBase, settlementCurrency, safeError } = require('./cryptoExchangeBase');

const INFO_URL = 'https://api.hyperliquid.xyz/info';
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const MAX_PAGES = 200;
const MINUTE_WEIGHT_BUDGET = 1000;
const SPOT_META_CACHE_MS = 60 * 60 * 1000;
// Unit-bridged spot tokens that the Hyperliquid app shows under the plain name.
const SPOT_ALIASES = Object.freeze({ UBTC: 'BTC', UETH: 'ETH', USOL: 'SOL' });

let weightWindow = [];
let spotMetaCache = { at: 0, markets: null };

// Spot dust conversions arrive with tid 0 and a zero hash, so they need a
// composite identity; every real fill has a unique non-zero tid.
function fillId(fill) {
  if (fill.tid && String(fill.tid) !== '0') return String(fill.tid);
  return `${fill.coin}:${fill.oid}:${fill.time}:${fill.side}:${fill.sz}`;
}

function normalizeAddress(value) {
  const address = String(value || '').trim();
  return ADDRESS_PATTERN.test(address) ? address.toLowerCase() : null;
}

class HyperliquidService extends CryptoExchangeBase {
  constructor() {
    super({ brokerType: 'hyperliquid', displayName: 'Hyperliquid', logPrefix: 'HYPERLIQUID' });
    this.descriptor = {
      brokerType: 'hyperliquid',
      displayName: 'Hyperliquid',
      category: 'crypto',
      abbrev: 'HL',
      tagline: 'Perpetual and spot fills by wallet address',
      docsUrl: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint',
      credentialFields: [
        {
          key: 'address', label: 'Wallet address', type: 'text', required: true,
          help: 'Your public 0x… address (master account or sub-account). No private key is needed.'
        }
      ],
      setupSteps: [
        'Copy the public address of the Hyperliquid account you trade with (0x followed by 40 characters).',
        'Use the master or sub-account address, not an API (agent) wallet address.',
        'Never paste a private key or seed phrase. Hyperliquid fills are public and only the address is needed.',
        'Hyperliquid may only provide your most recent fills (its docs say 10,000), so very old trades can be missing. Funding payments are not included.'
      ]
    };
  }

  async reserveWeight(weight) {
    for (;;) {
      const now = Date.now();
      weightWindow = weightWindow.filter(entry => now - entry.at < 60000);
      const used = weightWindow.reduce((sum, entry) => sum + entry.weight, 0);
      if (used + weight <= MINUTE_WEIGHT_BUDGET || weightWindow.length === 0) {
        weightWindow.push({ at: now, weight });
        return;
      }
      await this.sleep(Math.max(250, 60000 - (now - weightWindow[0].at)));
    }
  }

  async info(body, { weight = 20, retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      await this.reserveWeight(weight);
      try {
        const response = await axios.post(INFO_URL, body, {
          headers: { 'Content-Type': 'application/json' }, timeout: 30000, maxRedirects: 0
        });
        return response.data;
      } catch (error) {
        const status = error.response?.status;
        const transient = !status || status === 429 || status >= 500;
        if (transient && attempt < retries) {
          await this.sleep(Math.min(30000, 3000 * (attempt + 1)));
          continue;
        }
        throw safeError(status === 422 || status === 400
          ? 'Hyperliquid rejected the request. Check the wallet address.'
          : `Hyperliquid could not complete the request${status ? ` (HTTP ${status})` : ''}. Please try syncing again.`,
        { transient, status: status === 422 || status === 400 ? 400 : undefined });
      }
    }
  }

  async validateCredentials(bundle = {}) {
    const address = normalizeAddress(bundle.address);
    if (!address) {
      return { valid: false, message: 'Enter a Hyperliquid wallet address: 0x followed by 40 hexadecimal characters.' };
    }
    try {
      const data = await this.info({ type: 'userRole', user: address }, { retries: 1 });
      const role = data?.role;
      if (role === 'agent') {
        return { valid: false, message: 'This is an API (agent) wallet. Enter the address of the account it trades for instead.' };
      }
      if (role === 'missing') {
        return { valid: false, message: 'Hyperliquid has no account for this address.' };
      }
      if (!['user', 'subAccount', 'vault'].includes(role)) {
        return { valid: false, message: 'Hyperliquid did not recognise this address.' };
      }
      return {
        valid: true,
        message: 'Hyperliquid address is valid',
        accountId: address,
        accountLabel: `Hyperliquid ${address.slice(0, 6)}…${address.slice(-4)}`,
        metadata: { role },
        credentials: { address }
      };
    } catch (error) {
      return { valid: false, message: error.message };
    }
  }

  accountIdentifier(connection) {
    const address = normalizeAddress(connection.apiCredentials?.address || connection.externalAccountId);
    return address ? `${address.slice(0, 6)}…${address.slice(-4)}` : null;
  }

  async loadSpotMarkets() {
    if (spotMetaCache.markets && Date.now() - spotMetaCache.at < SPOT_META_CACHE_MS) return spotMetaCache.markets;
    const meta = await this.info({ type: 'spotMeta' });
    const tokens = new Map((meta?.tokens || []).map(token => [Number(token.index), String(token.name || '')]));
    const markets = new Map();
    for (const pair of meta?.universe || []) {
      const [baseIndex, quoteIndex] = pair.tokens || [];
      const base = tokens.get(Number(baseIndex));
      const quote = tokens.get(Number(quoteIndex));
      if (!base || !quote || !pair.name) continue;
      markets.set(String(pair.name), { base, quote, symbol: SPOT_ALIASES[base.toUpperCase()] || base.toUpperCase() });
    }
    spotMetaCache = { at: Date.now(), markets };
    return markets;
  }

  async fetchRawFills(address, { startDate } = {}) {
    let startTime = startDate ? Date.parse(`${String(startDate).slice(0, 10)}T00:00:00Z`) : 0;
    const fills = new Map();
    let stuck = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = { type: 'userFillsByTime', user: address, startTime };
      const batch = await this.info(body, { weight: 20 + 100 });
      if (!Array.isArray(batch)) throw safeError('Hyperliquid returned invalid fill history', { transient: true });
      let added = 0;
      let maxTime = startTime;
      for (const fill of batch) {
        const id = fillId(fill);
        if (!fills.has(id)) {
          fills.set(id, fill);
          added++;
        }
        if (Number(fill.time) > maxTime) maxTime = Number(fill.time);
      }
      // startTime is inclusive, so a page that never moves past one
      // millisecond repeats itself. When it is full (the docs give 500 for
      // time-range pages and 2000 for this endpoint; 500 is the safe floor)
      // that millisecond may hold more fills than one page: step over it,
      // flag the possible gap, and keep paging the later history.
      const saturated = maxTime === startTime && batch.length >= 500;
      if (added === 0 && !saturated) return { fills: [...fills.values()], stuck };
      if (maxTime === startTime) {
        if (saturated) stuck = true;
        startTime += 1;
      } else {
        startTime = maxTime;
      }
    }
    throw safeError('Hyperliquid fill history exceeded the maximum supported page count');
  }

  async fetchFills(connection, { startDate } = {}) {
    const address = normalizeAddress(connection.apiCredentials?.address);
    if (!address) throw safeError('The stored Hyperliquid address is invalid. Reconnect the account.', { status: 400 });
    const { fills: raw, stuck } = await this.fetchRawFills(address, { startDate });
    const needsSpot = raw.some(fill => this.isSpot(fill.coin));
    const spotMarkets = needsSpot ? await this.loadSpotMarkets() : new Map();

    const warnings = [];
    const skipped = new Set();
    let unknownFeeTokens = 0;
    const ordered = [...raw].sort((a, b) => Number(a.time) - Number(b.time));
    const fills = [];
    ordered.forEach((fill, sequence) => {
      const mapped = this.mapFill(fill, spotMarkets, sequence);
      if (!mapped) return;
      if (mapped.skipped) skipped.add(mapped.skipped);
      else {
        if (mapped.unknownFeeToken) unknownFeeTokens++;
        delete mapped.unknownFeeToken;
        fills.push(mapped);
      }
    });
    if (stuck) warnings.push('Hyperliquid returned more fills in one millisecond than one page holds; some fills may be missing.');
    if (skipped.size) warnings.push(`Spot pairs not quoted in a USD stablecoin are not synced: ${[...skipped].sort().join(', ')}.`);
    if (unknownFeeTokens) warnings.push(`${unknownFeeTokens} fill(s) paid fees in a token other than the pair's own; those fees were not recorded.`);
    return { fills, warnings };
  }

  isSpot(coin) {
    const name = String(coin || '');
    return name.startsWith('@') || name.includes('/');
  }

  mapFill(fill, spotMarkets, sequence = 0) {
    const price = Number(fill.px);
    let quantity = normalizePositionQuantity(fill.sz);
    const time = Number(fill.time);
    const action = fill.side === 'B' ? 'buy' : fill.side === 'A' ? 'sell' : null;
    if (!(price > 0) || !(quantity > 0) || !Number.isFinite(time) || !action) return null;
    const fee = Number(fill.fee) || 0;
    const feeToken = String(fill.feeToken || '');
    const iso = new Date(time).toISOString();
    const base = {
      action, price, time: iso, executionId: fillId(fill), orderId: fill.oid != null ? String(fill.oid) : null, sequence
    };

    if (this.isSpot(fill.coin)) {
      const market = spotMarkets.get(String(fill.coin));
      if (!market) return { skipped: String(fill.coin) };
      const currency = settlementCurrency(market.quote);
      if (!currency) return { skipped: `${market.base}/${market.quote}` };
      let fees = 0;
      let unknownFeeToken = false;
      if (!fee || feeToken === market.quote) fees = fee;
      else if (feeToken === market.base) {
        // Paid in the token bought: the account received sz - fee.
        if (action === 'buy') quantity = normalizePositionQuantity(new Decimal(fill.sz).minus(fee));
        fees = fee * price;
      } else unknownFeeToken = true;
      if (!(quantity > 0)) return null;
      return {
        ...base,
        marketKey: `spot:${fill.coin}`,
        symbol: market.symbol,
        currency,
        quantity,
        fees,
        allowShort: false,
        unknownFeeToken,
        extra: { coin: `${market.base}/${market.quote}` }
      };
    }

    const startPosition = Number(fill.startPosition);
    return {
      ...base,
      marketKey: `perp:${fill.coin}`,
      symbol: String(fill.coin).includes(':') ? String(fill.coin).toUpperCase() : String(fill.coin),
      currency: 'USD',
      quantity,
      fees: feeToken && feeToken !== 'USDC' && settlementCurrency(feeToken) !== 'USD' ? 0 : fee,
      unknownFeeToken: Boolean(feeToken && settlementCurrency(feeToken) !== 'USD' && fee),
      allowShort: true,
      startPosition: Number.isFinite(startPosition) ? startPosition : null,
      closedPnl: Number(fill.closedPnl) || 0,
      extra: { perp: true, ...(fill.liquidation ? { liquidation: true } : {}) }
    };
  }

  /**
   * Perp cycles become grouped legs: one leg per closing fill (entry price
   * implied by closedPnl, opening fees allocated by quantity, as Hyperliquid's
   * average-cost basis does) plus one open leg for any remaining size.
   */
  buildExecutions(cycle) {
    if (!String(cycle.marketKey).startsWith('perp:')) return super.buildExecutions(cycle);
    const opening = cycle.side === 'long' ? 'buy' : 'sell';
    const legs = [];
    let openQuantity = 0;
    let openCost = 0;
    let openFees = 0;
    for (const fill of cycle.fills) {
      if (fill.action === opening) {
        openQuantity = addQuantity(openQuantity, fill.quantity);
        openCost += fill.quantity * fill.price;
        openFees += fill.fees;
        continue;
      }
      const quantity = Math.min(fill.quantity, openQuantity) || fill.quantity;
      const share = openQuantity > 0 ? quantity / openQuantity : 0;
      const pnlPerUnit = (fill.closedPnl || 0) / fill.quantity;
      const entryPrice = cycle.side === 'long' ? fill.price - pnlPerUnit : fill.price + pnlPerUnit;
      const allocatedFees = openFees * share;
      legs.push({
        side: cycle.side,
        quantity: fill.quantity,
        entry_price: entryPrice,
        exit_price: fill.price,
        entry_time: cycle.openedAt,
        exit_time: fill.time,
        commission: 0,
        fees: allocatedFees + fill.fees,
        execution_id: String(fill.executionId),
        order_id: fill.orderId,
        broker_closed_pnl: fill.closedPnl || 0,
        ...(fill.extra || {})
      });
      openCost -= openCost * share;
      openFees -= allocatedFees;
      openQuantity = addQuantity(openQuantity, -quantity);
    }
    if (openQuantity > 0 && !cycle.closedAt) {
      legs.push({
        side: cycle.side,
        quantity: openQuantity,
        entry_price: openCost / openQuantity,
        exit_price: null,
        entry_time: cycle.openedAt,
        exit_time: null,
        commission: 0,
        fees: openFees,
        execution_id: `${cycle.fills[0].executionId}:open`,
        order_id: null,
        perp: true
      });
    }
    return legs;
  }
}

module.exports = new HyperliquidService();
module.exports.normalizeAddress = normalizeAddress;
module.exports.fillId = fillId;
module.exports.resetStateForTests = () => {
  weightWindow = [];
  spotMetaCache = { at: 0, markets: null };
};
