// Market feeds can omit day changes or send decimal strings. A missing
// previous close cannot establish a move from zero.
function finite(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

module.exports = function quoteChanges(quote) {
  const current_price = finite(quote?.c);
  const previous_close = finite(quote?.pc) ?? 0;
  const can_compare = current_price != null && previous_close > 0;
  const price_change = finite(quote?.d) ?? (can_compare ? current_price - previous_close : 0);
  const percent_change = finite(quote?.dp) ?? (can_compare ? price_change / previous_close * 100 : 0);
  return { current_price, previous_close, price_change, percent_change };
};
