const { parse } = require('csv-parse/sync');
const { parseDateTime, parseNumeric, cleanString } = require('../shared');
const { parseGenericTransactions } = require('./generic');

// Hyperliquid fills, either from the web app's Trade History export
// (time, coin, dir, px, sz, ntl, fee, closedPnl) or from tools that dump the
// userFills API (time, coin, side, direction, price, size, notional, fee,
// feeToken, builderFee, closedPnl, oid, cloid, hash, crossed).
const COLUMN_ALIASES = {
  time: ['time'],
  coin: ['coin'],
  side: ['side'],
  direction: ['direction', 'dir'],
  price: ['price', 'px'],
  size: ['size', 'sz'],
  fee: ['fee'],
  feeToken: ['feetoken'],
  builderFee: ['builderfee'],
  orderId: ['oid'],
  hash: ['hash']
};

const STABLE_FEE_TOKENS = new Set(['', 'USDC', 'USDT', 'USD', 'USDH', 'USDE']);

function normalizeHeader(header) {
  return String(header || '').trim().toLowerCase();
}

function hasHyperliquidFillHeaders(headers = []) {
  const set = new Set(headers.map(normalizeHeader));
  return set.has('coin') &&
    set.has('closedpnl') &&
    set.has('time') &&
    (set.has('px') || set.has('price')) &&
    (set.has('sz') || set.has('size')) &&
    (set.has('dir') || set.has('direction') || set.has('side'));
}

function readField(record, field) {
  for (const [key, value] of Object.entries(record)) {
    if (COLUMN_ALIASES[field].includes(normalizeHeader(key))) return value;
  }
  return '';
}

// Hyperliquid writes buys as "B" (bid) and sells as "A" (ask). The direction
// column ("Open Long", "Close Short", "Long > Short", "Buy") also implies it.
function resolveSide(rawSide, rawDirection) {
  const side = cleanString(rawSide).toUpperCase();
  if (['B', 'BUY', 'BID'].includes(side)) return 'buy';
  if (['A', 'S', 'SELL', 'ASK'].includes(side)) return 'sell';

  const direction = cleanString(rawDirection).toLowerCase();
  if (/^(open long|close short|short > long|buy)$/.test(direction)) return 'buy';
  if (/^(open short|close long|long > short|sell)$/.test(direction)) return 'sell';
  return null;
}

function resolveTime(rawTime) {
  const value = cleanString(rawTime);
  if (!value) return null;

  if (/^\d{10,13}$/.test(value)) {
    const epoch = Number(value);
    const date = new Date(value.length === 13 ? epoch : epoch * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().replace('.000Z', 'Z');
  }

  // The web export separates date and time with " - ": "26/11/2026 - 14:03:22".
  return parseDateTime(value.replace(/\s+-\s+/, ' '));
}

async function parseHyperliquidFills(csvString, context = {}) {
  const records = parse(csvString, { columns: true, skip_empty_lines: true, trim: true, relax_column_count: true });
  const diagnostics = context.diagnostics;
  diagnostics.totalRows = records.length;
  diagnostics.headerAnalysis.foundHeaders = Object.keys(records[0] || {});
  const normalized = [];

  const reject = (row, reason) => {
    diagnostics.invalidRows++;
    diagnostics.skippedReasons.push({ row, reason });
  };

  records.forEach((record, index) => {
    const row = index + 1;
    const coin = cleanString(readField(record, 'coin')).toUpperCase();
    const side = resolveSide(readField(record, 'side'), readField(record, 'direction'));
    const price = parseNumeric(readField(record, 'price'), NaN);
    const size = Math.abs(parseNumeric(readField(record, 'size'), NaN));
    const time = resolveTime(readField(record, 'time'));

    if (!coin || !side || !(price > 0) || !(size > 0) || !time) {
      const missing = [
        !coin && 'coin',
        !side && 'side',
        !(price > 0) && 'price',
        !(size > 0) && 'size',
        !time && 'time'
      ].filter(Boolean);
      return reject(row, `Could not import this Hyperliquid fill: missing or invalid ${missing.join(', ')}.`);
    }

    // Perp fees are paid in USDC. Spot fees can be taken in the received
    // token, so convert those to quote currency at the fill price.
    const feeToken = cleanString(readField(record, 'feeToken')).toUpperCase();
    const rawFee = Math.abs(parseNumeric(readField(record, 'fee'), 0));
    const fee = STABLE_FEE_TOKENS.has(feeToken) ? rawFee : rawFee * price;
    const builderFee = Math.abs(parseNumeric(readField(record, 'builderFee'), 0));

    normalized.push({
      Symbol: coin,
      Side: side,
      Quantity: size,
      Price: price,
      'Trade Date': time,
      Fees: fee + builderFee,
      'Order ID': cleanString(readField(record, 'orderId')) || cleanString(readField(record, 'hash')),
      Broker: 'hyperliquid'
    });
  });

  const trades = await parseGenericTransactions(normalized, context.existingPositions || {}, null, { ...context, brokerTag: 'hyperliquid' });
  for (const trade of trades) {
    trade.instrumentType = 'crypto';
  }
  return trades;
}

module.exports = { hasHyperliquidFillHeaders, parseHyperliquidFills };
