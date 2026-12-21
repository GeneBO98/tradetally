/**
 * Section 1256 contracts: marked 60% long-term / 40% short-term whatever the
 * holding period, reported on Form 6781, and outside the wash sale rules.
 *
 * Futures qualify. So do listed options on broad-based stock indexes, which
 * the tax code calls nonequity options (IRC 1256(g)(3); IRS Publication 550).
 * Options on ETFs that track the same index (SPY, QQQ, IWM, DIA) are equity
 * options and stay on Form 8949.
 *
 * The list is explicit on purpose: "broad-based" is a legal status of each
 * product, not something a ticker pattern can tell. Add a root only when the
 * exchange states that it is a section 1256 contract.
 */

const BROAD_BASED_INDEX_OPTION_ROOTS = new Set([
  'SPX', 'SPXW', 'SPXPM', 'XSP', 'NANOS', // S&P 500
  'OEX', 'XEO', // S&P 100
  'NDX', 'NDXP', 'XND', // Nasdaq-100
  'RUT', 'RUTW', 'MRUT', // Russell 2000
  'DJX', // Dow Jones Industrial Average
  'VIX', 'VIXW' // Cboe Volatility Index
]);

// "SPXW250321C05000000", ".SPXW250321C5000", "$SPX", "^SPX" and "SPX.X" all
// name the root first. Letters that run on ("SPXL") are a different ticker.
function optionRoot(symbol) {
  const match = String(symbol || '').trim().toUpperCase().match(/^[^A-Z0-9]*([A-Z]+)(?![A-Z])/);
  return match ? match[1] : '';
}

function isSection1256(trade) {
  if (trade.instrument_type === 'future') return true;
  if (trade.instrument_type !== 'option') return false;
  return [trade.underlying_symbol, trade.symbol]
    .some((symbol) => BROAD_BASED_INDEX_OPTION_ROOTS.has(optionRoot(symbol)));
}

module.exports = { isSection1256, optionRoot, BROAD_BASED_INDEX_OPTION_ROOTS };
