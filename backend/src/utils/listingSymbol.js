// TradingView names a US share by where it is listed (NASDAQ:AAPL). Price,
// company and news data only know the ticker. Other prefixes are kept because
// they decide what the symbol is: TVC:GOLD is the metal, GOLD is a company.
const US_LISTING = /^\s*(?:NASDAQ|NYSE|AMEX|ARCA|NYSEARCA|BATS|OTC)(?:_DLY)?:([A-Z]{1,5}(?:[./-][A-Z]{1,2})?)\s*$/i;

function stripUsListing(symbol) {
  return typeof symbol === 'string' ? symbol.replace(US_LISTING, '$1') : symbol;
}

/** The same for every cell of a CSV row, whatever the symbol column is called. */
function stripUsListings(record) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, stripUsListing(value)]));
}

module.exports = { stripUsListing, stripUsListings };
