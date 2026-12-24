/**
 * Trade-intake webhook payload normalization (pure, no I/O).
 *
 * Accepts loosely typed JSON from TradingView alert templates, scripts and
 * automation tools and turns it into canonical items:
 *   - { type: 'execution', symbol, action: 'buy'|'sell', quantity, price, time, ... }
 *   - { type: 'trade', symbol, side: 'long'|'short', quantity, entryPrice, entryTime,
 *       exitPrice, exitTime, ... }
 *
 * TradingView alert placeholders (verified against
 * https://www.tradingview.com/support/solutions/43000531021-how-to-use-a-variable-value-in-alert/
 * and https://www.tradingview.com/support/solutions/43000529348-about-webhooks/):
 *   {{ticker}}, {{exchange}}, {{strategy.order.action}} ("buy"/"sell"),
 *   {{strategy.order.contracts}}, {{strategy.order.price}}, {{strategy.order.id}},
 *   {{strategy.order.comment}}, {{strategy.market_position}},
 *   {{strategy.prev_market_position}} ("long"/"flat"/"short"),
 *   {{time}} / {{timenow}} (UTC, yyyy-MM-ddTHH:mm:ssZ).
 * Substituted values arrive as strings, so numbers and times are parsed from
 * strings here. A body that is valid JSON is sent as application/json,
 * anything else as text/plain; custom headers cannot be set, so the token
 * lives in the URL.
 *
 * The whole delivery is validated before anything is written: one bad item
 * rejects the request with every problem listed.
 */
const { parseExactQuantity } = require('../../utils/tradeQuantity');
const crypto = require('crypto');
const { parseForexPair } = require('../../utils/forexSymbols');
const { tradingViewMarket, isCryptoVenue, cfdQuoteCurrency } = require('../../utils/csv/tradingviewMarkets');

const TRADE_QUANTITY_FIELDS = ['quantity', 'qty', 'contracts', 'size', 'shares'];
const FILL_QUANTITY_FIELDS = [...TRADE_QUANTITY_FIELDS, 'volume'];
const MAX_ITEMS = 50;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TAGS = 20;
const MAX_NOTES = 5000;
const DEFAULT_BROKER = 'webhook';
// Executions further in the future than this are rejected (clock skew allowance).
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const MIN_TIME_MS = Date.UTC(1990, 0, 1);

// Null prototype: untrusted input such as "constructor" or "__proto__" must
// not resolve to an inherited Object member.
const INSTRUMENT_ALIASES = Object.assign(Object.create(null), {
  stock: 'stock', stocks: 'stock', equity: 'stock', equities: 'stock', etf: 'stock', share: 'stock', shares: 'stock',
  option: 'option', options: 'option', opt: 'option',
  future: 'future', futures: 'future', fut: 'future',
  crypto: 'crypto', cryptocurrency: 'crypto', coin: 'crypto',
  forex: 'forex', fx: 'forex', currency: 'forex', cfd: 'cfd'
});

// TradingView exchange prefixes used to guess the instrument type when the
// sender does not say. An explicit instrumentType always wins.
const FUTURES_EXCHANGES = /^(CME|CME_MINI|CBOT|CBOT_MINI|NYMEX|COMEX|ICE|ICEUS|ICEEUR|EUREX|SGX|OSE|HKEX_FUT|CFE)(_DL|_DLY)?$/;

const SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9 .\-_/!=^&]*$/;

class IntakeValidationError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'IntakeValidationError';
    this.status = 400;
    this.details = details;
  }
}

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function pick(raw, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(raw, name) && !isBlank(raw[name])) {
      return { name, value: raw[name] };
    }
  }
  return { name: names[0], value: undefined };
}

function hasPlaceholder(value) {
  return typeof value === 'string' && /\{\{|\}\}/.test(value);
}

function placeholderMessage(field) {
  return `${field} still contains a {{placeholder}}. TradingView only fills strategy.* placeholders in strategy alerts; check the alert uses your strategy's order fills.`;
}

/** Collects field errors for one item so every problem is reported together. */
class ItemReader {
  constructor(raw, index) {
    this.raw = raw;
    this.index = index;
    this.errors = [];
  }

  fail(field, message) {
    this.errors.push({ index: this.index, field, message });
    return undefined;
  }

  string(names, { required = false, max = 255, label } = {}) {
    const { name, value } = pick(this.raw, names);
    const field = label || name;
    if (value === undefined) {
      return required ? this.fail(field, `${field} is required`) : undefined;
    }
    if (typeof value === 'object') return this.fail(field, `${field} must be a string`);
    const text = String(value).trim();
    if (hasPlaceholder(text)) return this.fail(field, placeholderMessage(field));
    if (text.length > max) return this.fail(field, `${field} must be at most ${max} characters`);
    return text;
  }

  number(names, { required = false, min, positive = false, label } = {}) {
    const { name, value } = pick(this.raw, names);
    const field = label || name;
    if (value === undefined) {
      return required ? this.fail(field, `${field} is required`) : undefined;
    }
    if (hasPlaceholder(value)) return this.fail(field, placeholderMessage(field));
    let parsed;
    let token = value;
    if (typeof value === 'number') {
      parsed = value;
    } else if (typeof value === 'string') {
      token = value.trim().replace(/,/g, '');
      parsed = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(token) ? Number(token) : NaN;
    } else {
      parsed = NaN;
    }
    if (!Number.isFinite(parsed)) return this.fail(field, `${field} must be a number (received ${JSON.stringify(String(value)).slice(0, 40)})`);
    if (positive && !(parsed > 0)) return this.fail(field, `${field} must be greater than 0`);
    if (min !== undefined && parsed < min) return this.fail(field, `${field} must be at least ${min}`);
    if (field === 'quantity') {
      try {
        const quantity = parseExactQuantity(token);
        if (!quantity) return this.fail(field, 'Quantity must be at least 0.00000001 after rounding.');
        return quantity;
      } catch (error) {
        if (error instanceof RangeError) return this.fail(field, error.message);
        throw error;
      }
    }
    return parsed;
  }

  time(names, { required = false, label, fallback } = {}) {
    const { name, value } = pick(this.raw, names);
    const field = label || name;
    if (value === undefined) {
      if (fallback !== undefined) return fallback;
      return required ? this.fail(field, `${field} is required`) : undefined;
    }
    if (hasPlaceholder(value)) return this.fail(field, placeholderMessage(field));
    const ms = parseTimeMs(value);
    if (ms === null) {
      return this.fail(field, `${field} must be an ISO 8601 time (e.g. 2026-03-02T14:30:00Z) or epoch seconds/milliseconds`);
    }
    if (ms < MIN_TIME_MS) return this.fail(field, `${field} is before 1990`);
    if (ms > Date.now() + MAX_FUTURE_MS) return this.fail(field, `${field} is more than a day in the future`);
    return new Date(ms).toISOString();
  }
}

/**
 * Parse ISO strings, epoch seconds or epoch milliseconds (number or numeric
 * string). Times without a zone designator are read as UTC, never as the
 * server's local zone.
 */
function parseTimeMs(value) {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{9,13}(\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n < 1e11 ? n * 1000 : n);
  }
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null;
  if (/^\d{4}-\d{2}-\d{2} \d/.test(text)) text = text.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += 'Z';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) text += 'T00:00:00Z';
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

function splitSymbol(rawSymbol) {
  // "NASDAQ:AAPL" -> exchange NASDAQ, symbol AAPL
  const text = String(rawSymbol).trim().toUpperCase();
  const match = text.match(/^([A-Z0-9_]+):(.+)$/);
  if (match) return { exchange: match[1], symbol: match[2].trim() };
  return { exchange: null, symbol: text };
}

function inferInstrumentType({ symbol, exchange, hasOptionFields }) {
  if (hasOptionFields) return 'option';
  if (/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol.replace(/\s+/g, ''))) return 'option';
  if (/\d!$/.test(symbol)) return 'future';
  if (exchange) {
    if (FUTURES_EXCHANGES.test(exchange)) return 'future';
  }
  const name = venueSymbol(symbol, exchange);
  if (pairCurrency(symbol)) return 'forex';
  return tradingViewMarket(name) || (isCryptoVenue(name) ? 'crypto' : 'stock');
}

const venueSymbol = (symbol, exchange) => (exchange ? `${exchange}:${symbol}` : symbol);

function pairCurrency(symbol) {
  try {
    return parseForexPair(symbol).quote;
  } catch {
    return null;
  }
}

/** The currency the price is in, or null for dollars and for anything that is not a pair or an index CFD. */
function quoteCurrency({ symbol, exchange, instrumentType }) {
  const currency = instrumentType === 'forex' ? pairCurrency(symbol)
    : instrumentType === 'cfd' ? cfdQuoteCurrency(venueSymbol(symbol, exchange)) : null;
  return currency && !['USD', 'XAU', 'XAG'].includes(currency) ? currency : null;
}

function readTags(reader) {
  const { name, value } = pick(reader.raw, ['tags', 'tag']);
  if (value === undefined) return [];
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(',');
  else return reader.fail(name, `${name} must be an array of strings or a comma-separated string`) || [];
  const tags = [];
  for (const entry of list) {
    if (typeof entry !== 'string' && typeof entry !== 'number') {
      reader.fail(name, `${name} must contain only strings`);
      return [];
    }
    const tag = String(entry).trim();
    if (!tag) continue;
    if (hasPlaceholder(tag)) {
      reader.fail(name, placeholderMessage(name));
      return [];
    }
    if (tag.length > 50) {
      reader.fail(name, 'each tag must be at most 50 characters');
      return [];
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > MAX_TAGS) {
    reader.fail(name, `at most ${MAX_TAGS} tags are allowed`);
    return [];
  }
  return tags;
}

function readAction(reader) {
  const { name, value } = pick(reader.raw, ['action', 'side', 'orderAction', 'order_action']);
  if (value === undefined) return reader.fail('action', 'action is required ("buy" or "sell")');
  if (hasPlaceholder(value)) return reader.fail(name, placeholderMessage(name));
  const text = String(value).trim().toLowerCase();
  if (['buy', 'b', 'bot', 'bought', 'buy_to_open', 'buy_to_close', 'buytoopen', 'buytoclose'].includes(text)) return 'buy';
  if (['sell', 's', 'sld', 'sold', 'sell_to_open', 'sell_to_close', 'selltoopen', 'selltoclose', 'sell_short', 'short_sell'].includes(text)) return 'sell';
  if (['long', 'short'].includes(text)) {
    return reader.fail(name, `${name} for an execution must be "buy" or "sell"; "${text}" describes a position. Send {"type":"trade"} for a whole trade.`);
  }
  return reader.fail(name, `${name} must be "buy" or "sell" (received "${String(value).slice(0, 20)}")`);
}

function readSide(reader) {
  const { name, value } = pick(reader.raw, ['side', 'direction', 'position']);
  if (value === undefined) return reader.fail('side', 'side is required ("long" or "short")');
  if (hasPlaceholder(value)) return reader.fail(name, placeholderMessage(name));
  const text = String(value).trim().toLowerCase();
  if (['long', 'buy', 'l'].includes(text)) return 'long';
  if (['short', 'sell', 's'].includes(text)) return 'short';
  return reader.fail(name, `${name} must be "long" or "short" (received "${String(value).slice(0, 20)}")`);
}

function readMarketPosition(reader, names) {
  const { name, value } = pick(reader.raw, names);
  if (value === undefined) return undefined;
  if (hasPlaceholder(value)) return reader.fail(name, placeholderMessage(name));
  const text = String(value).trim().toLowerCase();
  if (['long', 'short', 'flat'].includes(text)) return text;
  return reader.fail(name, `${name} must be "long", "short" or "flat"`);
}

function readType(reader) {
  const { name, value } = pick(reader.raw, ['type', 'kind']);
  if (value === undefined) {
    // A payload with entry/exit prices is a whole trade; everything else
    // (TradingView fills, script fills) is an execution.
    const tradeShaped = ['entryPrice', 'entry_price', 'exitPrice', 'exit_price', 'entryTime', 'entry_time']
      .some(key => !isBlank(reader.raw[key]));
    return tradeShaped ? 'trade' : 'execution';
  }
  const text = String(value).trim().toLowerCase();
  if (['execution', 'fill', 'order'].includes(text)) return 'execution';
  if (['trade', 'round_trip', 'roundtrip', 'position'].includes(text)) return 'trade';
  return reader.fail(name, `${name} must be "execution" or "trade"`);
}

function readCommon(reader, { isTrade = false } = {}) {
  const rawSymbol = reader.string(['symbol', 'ticker', 'instrument'], { required: true, max: 40, label: 'symbol' });
  let symbol;
  let exchange = reader.string(['exchange'], { max: 40 });
  if (rawSymbol !== undefined) {
    const split = splitSymbol(rawSymbol);
    symbol = split.symbol;
    if (!exchange && split.exchange) exchange = split.exchange;
    if (symbol.length > 20) reader.fail('symbol', 'symbol must be at most 20 characters');
    else if (!SYMBOL_PATTERN.test(symbol)) reader.fail('symbol', 'symbol contains unsupported characters');
  }
  if (exchange) exchange = exchange.toUpperCase().replace(/_(DL|DLY)$/, '');

  const strikePrice = reader.number(['strikePrice', 'strike_price', 'strike'], { positive: true });
  const expirationRaw = reader.string(['expirationDate', 'expiration_date', 'expiration', 'expiry'], { max: 30 });
  let expirationDate;
  if (expirationRaw !== undefined) {
    const ms = parseTimeMs(expirationRaw);
    if (ms === null) reader.fail('expirationDate', 'expirationDate must be a date (YYYY-MM-DD)');
    else expirationDate = new Date(ms).toISOString().slice(0, 10);
  }
  let optionType = reader.string(['optionType', 'option_type', 'putCall', 'put_call', 'right'], { max: 10 });
  if (optionType !== undefined) {
    const lower = optionType.toLowerCase();
    if (['call', 'c'].includes(lower)) optionType = 'call';
    else if (['put', 'p'].includes(lower)) optionType = 'put';
    else optionType = reader.fail('optionType', 'optionType must be "call" or "put"');
  }

  const instrumentRaw = reader.string(['instrumentType', 'instrument_type', 'assetClass', 'asset_class', 'assetType'], { max: 20, label: 'instrumentType' });
  let instrumentType;
  if (instrumentRaw !== undefined) {
    instrumentType = INSTRUMENT_ALIASES[instrumentRaw.toLowerCase()];
    if (!instrumentType) {
      reader.fail('instrumentType', 'instrumentType must be one of stock, option, future, crypto, forex, cfd');
    }
  } else if (symbol) {
    instrumentType = inferInstrumentType({
      symbol,
      exchange,
      hasOptionFields: strikePrice !== undefined || optionType !== undefined
    });
  }

  const notes = reader.string(['notes', 'note', 'comment'], { max: MAX_NOTES, label: 'notes' });

  return {
    symbol,
    exchange: exchange || null,
    instrumentType: instrumentType || 'stock',
    currency: symbol ? quoteCurrency({ symbol, exchange, instrumentType }) : null,
    account: reader.string(['account', 'accountId', 'account_id', 'accountIdentifier', 'account_identifier'], { max: 50, label: 'account' }) || null,
    broker: reader.string(['broker', 'source'], { max: 50, label: 'broker' }) || DEFAULT_BROKER,
    // tradeId is only an idempotency key for whole trades: scripts often
    // stamp every fill of a position with the same trade id.
    externalId: reader.string(isTrade
      ? ['id', 'externalId', 'external_id', 'tradeId', 'trade_id']
      : ['id', 'externalId', 'external_id', 'executionId', 'execution_id', 'execId', 'fillId', 'fill_id'], { max: 200, label: 'id' }) || null,
    orderId: reader.string(['orderId', 'order_id'], { max: 200 }) || null,
    tags: readTags(reader),
    notes: notes || null,
    strategy: reader.string(['strategy', 'playbook'], { max: 100, label: 'strategy' }) || null,
    setup: reader.string(['setup'], { max: 100 }) || null,
    strikePrice: strikePrice ?? null,
    expirationDate: expirationDate || null,
    optionType: optionType || null,
    underlyingSymbol: reader.string(['underlyingSymbol', 'underlying_symbol', 'underlying'], { max: 10, label: 'underlyingSymbol' }) || null,
    contractSize: reader.number(['contractSize', 'contract_size', 'multiplier'], { positive: true }) ?? null,
    pointValue: reader.number(['pointValue', 'point_value'], { positive: true }) ?? null,
    tickSize: reader.number(['tickSize', 'tick_size'], { positive: true }) ?? null,
    stopLoss: reader.number(['stopLoss', 'stop_loss'], { positive: true }) ?? null,
    takeProfit: reader.number(['takeProfit', 'take_profit'], { positive: true }) ?? null
  };
}

function readExecution(reader, receivedAt) {
  const common = readCommon(reader);
  return {
    type: 'execution',
    ...common,
    action: readAction(reader),
    quantity: reader.number(FILL_QUANTITY_FIELDS, { required: true, positive: true, label: 'quantity' }),
    price: reader.number(['price', 'fillPrice', 'fill_price', 'avgPrice', 'avg_price'], { required: true, positive: true, label: 'price' }),
    time: reader.time(['time', 'timestamp', 'datetime', 'executedAt', 'executed_at', 'timenow'], { label: 'time', fallback: receivedAt }),
    commission: reader.number(['commission', 'commissions'], {}) ?? 0,
    fees: reader.number(['fees', 'fee'], {}) ?? 0,
    marketPosition: readMarketPosition(reader, ['marketPosition', 'market_position']),
    prevMarketPosition: readMarketPosition(reader, ['prevMarketPosition', 'prev_market_position'])
  };
}

function readTrade(reader) {
  const common = readCommon(reader, { isTrade: true });
  const item = {
    type: 'trade',
    ...common,
    side: readSide(reader),
    quantity: reader.number(TRADE_QUANTITY_FIELDS, { required: true, positive: true, label: 'quantity' }),
    entryPrice: reader.number(['entryPrice', 'entry_price'], { required: true, positive: true, label: 'entryPrice' }),
    exitPrice: reader.number(['exitPrice', 'exit_price'], { min: 0, label: 'exitPrice' }) ?? null,
    entryTime: reader.time(['entryTime', 'entry_time'], { required: true, label: 'entryTime' }),
    exitTime: reader.time(['exitTime', 'exit_time'], { label: 'exitTime' }) ?? null,
    commission: reader.number(['commission', 'commissions'], {}) ?? 0,
    fees: reader.number(['fees', 'fee'], {}) ?? 0
  };
  if ((item.exitPrice === null) !== (item.exitTime === null)) {
    reader.fail(item.exitPrice === null ? 'exitPrice' : 'exitTime', 'exitPrice and exitTime must be sent together (omit both for an open trade)');
  }
  if (item.entryTime && item.exitTime && Date.parse(item.exitTime) < Date.parse(item.entryTime)) {
    reader.fail('exitTime', 'exitTime is before entryTime');
  }
  return item;
}

/** Fingerprint fields: the economics of the item, never its notes or tags. */
function idempotencyKey(item) {
  let basis;
  if (item.externalId) {
    basis = ['ext', item.externalId];
  } else if (item.type === 'execution') {
    basis = ['exec', item.symbol, item.instrumentType, item.account, item.action, item.quantity, item.price,
      item.time, item.orderId, item.strikePrice, item.expirationDate, item.optionType];
  } else {
    basis = ['trade', item.symbol, item.instrumentType, item.account, item.side, item.quantity, item.entryPrice,
      item.entryTime, item.exitPrice, item.exitTime, item.strikePrice, item.expirationDate, item.optionType];
  }
  return crypto.createHash('sha256').update(JSON.stringify(basis)).digest('hex');
}

/**
 * Turn a parsed JSON body into validated items.
 * Accepts a single object, an array, or { items: [...] }.
 * @throws {IntakeValidationError}
 */
function normalizeDelivery(body, { receivedAt = new Date().toISOString() } = {}) {
  let rawItems;
  if (Array.isArray(body)) rawItems = body;
  else if (body && typeof body === 'object' && Array.isArray(body.items)) rawItems = body.items;
  else if (body && typeof body === 'object') rawItems = [body];
  else throw new IntakeValidationError('Body must be a JSON object or an array of objects');

  if (rawItems.length === 0) throw new IntakeValidationError('No items to process: the array is empty');
  if (rawItems.length > MAX_ITEMS) {
    throw new IntakeValidationError(`A delivery can contain at most ${MAX_ITEMS} items (received ${rawItems.length})`);
  }

  const items = [];
  const errors = [];
  rawItems.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push({ index, field: null, message: 'each item must be a JSON object' });
      return;
    }
    const reader = new ItemReader(raw, index);
    const type = readType(reader);
    const item = type === 'trade' ? readTrade(reader) : readExecution(reader, receivedAt);
    if (reader.errors.length) {
      errors.push(...reader.errors);
      return;
    }
    item.index = index;
    item.key = idempotencyKey(item);
    items.push(item);
  });

  if (errors.length) {
    const summary = errors.length === 1
      ? `Item ${errors[0].index}: ${errors[0].message}`
      : `${errors.length} validation errors; nothing was saved`;
    throw new IntakeValidationError(summary, errors);
  }
  return items;
}

/** Parse the raw request body text as JSON with a clear error. */
function parseBody(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new IntakeValidationError('Request body is empty. Send a JSON object or array.');
  }
  try {
    // Node 24 exposes the original numeric literal even when JSON.parse
    // has already rounded its value. Quoted quantities take the same path.
    return JSON.parse(text, (key, value, context) =>
      typeof value === 'number' && FILL_QUANTITY_FIELDS.includes(key) ? context.source : value);
  } catch (error) {
    const hint = /\{\{/.test(text) ? ' The body still contains {{placeholders}}; TradingView sends text/plain when the message is not valid JSON, so check quotes around placeholders.' : '';
    throw new IntakeValidationError(`Request body is not valid JSON.${hint}`, [{ index: null, field: null, message: error.message }]);
  }
}

module.exports = {
  MAX_ITEMS,
  MAX_BODY_BYTES,
  DEFAULT_BROKER,
  IntakeValidationError,
  normalizeDelivery,
  parseBody,
  parseTimeMs,
  inferInstrumentType,
  idempotencyKey
};
