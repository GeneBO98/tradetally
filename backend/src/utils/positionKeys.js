const { parseInstrumentData } = require('./csv/shared');
const { tradingViewMarket } = require('./csv/tradingviewMarkets');

/**
 * Keys that decide which stored position an imported fill belongs to.
 *
 * An option on AAPL and 100 shares of AAPL share the symbol "AAPL", so a
 * symbol alone never identifies an option. Every importer must use these
 * helpers instead of falling back to the underlying's own symbol.
 */

function dateOnly(value) {
  return value instanceof Date ? value.toISOString().split('T')[0] : String(value).split('T')[0];
}

function optionPositionKey(symbol, { strike_price, expiration_date, option_type }) {
  // parseFloat drops the trailing zeros Postgres DECIMALs carry (66.0000 -> 66)
  return `${symbol}_${parseFloat(strike_price)}_${dateOnly(expiration_date)}_${option_type}`;
}

// Key a stored trades row. IBKR sync and the CSV worker share this.
function buildPositionKey(row) {
  // CFDs share tickers with stocks; key them apart unless the name says it all.
  if (row.instrument_type === 'cfd' && !tradingViewMarket(row.symbol)) return `${row.symbol}__cfd`;
  if (row.instrument_type === 'option' && row.strike_price && row.expiration_date && row.option_type) {
    return optionPositionKey(row.symbol, row);
  }
  return row.symbol;
}

/**
 * Every key a stored trade for this instrument could be filed under. Options
 * are saved under the underlying ticker or, by older imports, under the broker's
 * full contract symbol (sometimes still typed as a stock).
 */
function positionLookupKeys(symbol, instrument = {}) {
  if (instrument?.instrumentType !== 'option') return [symbol];
  const { underlyingSymbol, strikePrice, expirationDate, optionType } = instrument;
  const names = [...new Set([underlyingSymbol, symbol].filter(Boolean))];
  const keys = strikePrice && expirationDate && optionType
    ? names.map(name => optionPositionKey(name, {
      strike_price: strikePrice, expiration_date: expirationDate, option_type: optionType
    }))
    : [];
  // The raw symbol is only safe when it spells out the contract itself.
  if (symbol && parseInstrumentData(symbol).instrumentType === 'option') keys.push(symbol);
  return keys;
}

function findExistingPosition(existingPositions, symbol, instrument = {}) {
  const is_option = instrument?.instrumentType === 'option';
  for (const key of positionLookupKeys(symbol, instrument)) {
    const position = existingPositions?.[key];
    // An option saved without contract details is filed under its bare ticker.
    if (position && (is_option || position.instrumentType !== 'option')) return position;
  }
  return null;
}

/**
 * Contract identity of an option trade, from its columns or from a symbol that
 * spells the contract. Null for anything else.
 */
function optionContractKey(trade) {
  const type = trade.instrumentType || trade.instrument_type || 'stock';
  const strike_price = trade.strikePrice ?? trade.strike_price;
  const expiration_date = trade.expirationDate ?? trade.expiration_date;
  const option_type = trade.optionType ?? trade.option_type;
  if (type === 'option' && strike_price && expiration_date && option_type) {
    const underlying = trade.underlyingSymbol || trade.underlying_symbol
      || parseInstrumentData(trade.symbol).underlyingSymbol || trade.symbol;
    return optionPositionKey(String(underlying).toUpperCase(), { strike_price, expiration_date, option_type });
  }
  if (type !== 'option' && type !== 'stock') return null;
  const parsed = parseInstrumentData(trade.symbol);
  return parsed.instrumentType === 'option'
    ? positionLookupKeys(parsed.underlyingSymbol, parsed)[0]
    : null;
}

module.exports = {
  optionPositionKey,
  buildPositionKey,
  positionLookupKeys,
  findExistingPosition,
  optionContractKey
};
