// Quote and candle feeds are looked up by ticker. An option row carries its
// underlying's ticker, and a futures root can be an unrelated stock (ES, CL,
// GC), so a price found that way belongs to a different instrument. A dated or
// continuous contract (ESZ26, ES=F) cannot be mistaken for a US stock.
const type = trade => String(trade?.instrument_type ?? trade?.instrumentType ?? 'stock').toLowerCase();

function hasOwnQuote(trade) {
  const kind = type(trade);
  if (kind === 'option') return false;
  if (kind === 'future' || kind === 'futures') return /[\d=]/.test(String(trade.symbol || ''));
  return true;
}

const hasOwnQuoteSql = alias => `(COALESCE(LOWER(${alias}.instrument_type), 'stock') NOT IN ('option', 'future', 'futures')
  OR (LOWER(${alias}.instrument_type) IN ('future', 'futures') AND ${alias}.symbol ~ '[0-9=]'))`;

// The ticker to look a price up by. A future's underlying is a bare root.
function quoteSymbol(trade) {
  const own = /^futures?$/.test(type(trade)) || !trade.underlying_symbol ? trade.symbol : trade.underlying_symbol;
  return own ? String(own).toUpperCase() : '';
}

// Daily and intraday stock candles exist for shares only.
const hasStockCandles = trade => type(trade) === 'stock';

module.exports = { quoteSymbol, hasOwnQuote, hasOwnQuoteSql, hasStockCandles };
