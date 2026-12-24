/**
 * Dollars per quoted price point and minimum outright tick, per contract.
 * Exchange quote units matter: grains/livestock quoted in cents use dollars
 * per cent here, not bushels/pounds per contract. Broker multipliers remain
 * authoritative for exports using other units.
 * Sources: documentation/reviews/futures-contract-specifications.md
 */
const FUTURES_CONTRACTS = Object.freeze({
  ES: [50, 0.25], NQ: [20, 0.25], YM: [5, 1], RTY: [50, 0.1],
  MES: [5, 0.25], MNQ: [2, 0.25], MYM: [0.5, 1], M2K: [5, 0.1],
  NES: [0.5, 0.5], NNQ: [0.2, 0.5], NDOW: [0.05, 2], N2K: [0.5, 0.2],
  CL: [1000, 0.01], MCL: [100, 0.01], NG: [10000, 0.001],
  MNG: [1000, 0.001], QG: [2500, 0.005], RB: [42000, 0.0001], HO: [42000, 0.0001],
  GC: [100, 0.1], MGC: [10, 0.1], SI: [5000, 0.005], SIL: [1000, 0.01],
  HG: [25000, 0.0005], MHG: [2500, 0.0005], PL: [50, 0.1], PA: [100, 0.5], PAM: [10, 0.5],
  '1OZ': [1, 0.25],
  BTC: [5, 5], MBT: [0.1, 5], ETH: [50, 0.5], MET: [0.1, 0.5],
  VX: [1000, 0.05], VXM: [100, 0.05],
  ZB: [1000, 1 / 32], UB: [1000, 1 / 32], ZN: [1000, 1 / 64],
  TN: [1000, 1 / 64], ZF: [1000, 1 / 128], ZT: [2000, 1 / 256],
  ZC: [50, 0.25], ZW: [50, 0.25], ZS: [50, 0.25], KE: [50, 0.25],
  MZC: [5, 0.5], MZW: [5, 0.5], MZS: [5, 0.5], MZM: [10, 0.2], MZL: [60, 0.02],
  ZM: [100, 0.1], ZL: [600, 0.01], HE: [400, 0.025], LE: [400, 0.025], GF: [500, 0.025],
  '6E': [125000, 0.00005], '6B': [62500, 0.0001], '6A': [100000, 0.00005],
  '6C': [100000, 0.00005], '6J': [12500000, 0.0000005], '6S': [125000, 0.00005],
  '6N': [100000, 0.00005], '6M': [500000, 0.00001],
  M6E: [12500, 0.0001], M6B: [6250, 0.0001], M6A: [10000, 0.0001],
  MCD: [10000, 0.0001], MJY: [1250000, 0.000001], MSF: [12500, 0.0001]
});

// Documented CQG product codes for the same CME contracts.
const ROOT_ALIASES = Object.freeze({ ENQ: 'NQ', EP: 'ES' });

function normalizeRoot(root) {
  const normalized = typeof root === 'string' ? root.trim().toUpperCase() : '';
  return ROOT_ALIASES[normalized] || normalized;
}

/** Unknown contracts have no guessed dollar multiplier. */
function getFuturesPointValue(underlying) {
  return FUTURES_CONTRACTS[normalizeRoot(underlying)]?.[0] ?? null;
}

function getFuturesTickSize(underlying) {
  return FUTURES_CONTRACTS[normalizeRoot(underlying)]?.[1] ?? null;
}

function isKnownFuturesRoot(root) {
  return Object.prototype.hasOwnProperty.call(FUTURES_CONTRACTS, normalizeRoot(root));
}

function resolveFuturesRoot(input) {
  const normalized = normalizeRoot(input);
  if (isKnownFuturesRoot(normalized)) return normalized;
  const extracted = extractUnderlyingFromFuturesSymbol(normalized);
  return extracted && isKnownFuturesRoot(extracted) ? normalizeRoot(extracted) : null;
}

// Listed shares whose ticker also reads as a contract (Porsche, Henkel, Sixt).
// Trading these shares is far likelier than an expired palladium, hog or silver
// month, and the contract multiplier would inflate the P&L up to 5,000 times.
const LISTED_TICKERS = new Set(['PAH3', 'HEN3', 'SIX2', 'SIX3']);

// How far a two-digit year may sit from today before the "contract" is really a
// ticker: UN01 (Uniper) or KLBN11 (Klabin) would have expired long ago.
const MAX_YEARS_AHEAD = 12;
const MAX_YEARS_EXPIRED = 10;

// Roots that are not US stock or ETF tickers (checked against the exchange symbol
// directories, December 2026). ES, CL, ZM, MET, MCD and others are, so an option on those needs a contract
// month or the broker's own label before it is read as an option on a future.
const FUTURES_ONLY_ROOTS = new Set([
  'MES', 'MNQ', 'MYM', 'M2K', 'RTY', 'NNQ', 'N2K', 'MCL', 'MZC', 'MZW', 'MZS', 'MZM', 'MZL',
  '6E', '6B', '6A', '6C', '6J', '6S', '6N', '6M', 'M6E', 'M6B', 'M6A', 'MJY'
]);

/**
 * Dollars per point of an option on a future, or null when the underlying is
 * not clearly a futures contract ("MNQ", "ESM6"). Pass is_future when the
 * broker says it is one.
 */
function getFuturesOptionMultiplier(underlying, { is_future = false, expiration_date = null } = {}) {
  const normalized = String(underlying || '').trim().toUpperCase();
  const root = resolveFuturesRoot(normalized);
  if (!root) return null;
  if (is_future || FUTURES_ONLY_ROOTS.has(root)) return getFuturesPointValue(root);

  // An adjusted stock option also ends in a digit: "CLF1" is Cleveland-Cliffs,
  // not January 2021 crude. The contract an option settles into expires in the
  // same year or the next.
  const contract = normalized.match(/[FGHJKMNQUVXZ](\d{1,2})$/);
  const expiration_year = Number(String(expiration_date || '').slice(0, 4));
  if (!contract || !expiration_year) return null;
  const modulus = 10 ** contract[1].length;
  const matches_expiration = [expiration_year, expiration_year + 1].some(year => year % modulus === Number(contract[1]));
  return matches_expiration ? getFuturesPointValue(root) : null;
}

/**
 * Whether a bare symbol such as "ESZ5" can be a contract rather than a share.
 * Prefixed and slash symbols name their exchange, so they are always plausible,
 * and so is every shape other than root + month code + year.
 */
function isPlausibleFuturesSymbol(symbol) {
  const normalized = String(symbol || '').trim().toUpperCase();
  const contract = normalized.match(/^([A-Z0-9]{1,4})[FGHJKMNQUVXZ](\d{1,2})$/);
  if (!contract) return true;
  if (LISTED_TICKERS.has(normalized)) return false;
  const [, root, year] = contract;
  if (!/[A-Z]/.test(root)) return false;
  if (year.length === 1) return true;
  const this_year = new Date().getFullYear();
  if (2000 + Number(year) <= this_year + MAX_YEARS_AHEAD) {
    return isKnownFuturesRoot(root) || 2000 + Number(year) >= this_year - MAX_YEARS_EXPIRED;
  }
  // 80-99 are last-century contracts; anything between cannot be listed yet.
  return isKnownFuturesRoot(root) && Number(year) >= 80;
}

// Index futures that some platforms export by name: "E-MINI NASDAQ-100 JUN 26".
const NAMED_CONTRACTS = [[/^S&P 500\b/, 'ES', 'MES'], [/^NASDAQ[- ]?100\b/, 'NQ', 'MNQ'],
  [/^RUSSELL 2000\b/, 'RTY', 'M2K'], [/^DOW\b/, 'YM', 'MYM']];

/** Rewrite a spelled-out contract as its code, "NQ JUN 26". Others are returned as given. */
function contractCode(symbol) {
  const named = String(symbol || '').trim().toUpperCase()
    .match(/^(MICRO )?E-?MINI (.+?)\s+((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s?\d{2})$/);
  const contract = named && NAMED_CONTRACTS.find(([name]) => name.test(named[2]));
  return contract ? `${contract[named[1] ? 2 : 1]} ${named[3]}` : symbol;
}

/** Accept broker contract, exchange-prefixed, continuous and display symbols. */
function extractUnderlyingFromFuturesSymbol(symbol) {
  if (!symbol || !isPlausibleFuturesSymbol(symbol)) return null;
  const normalized = String(contractCode(symbol)).trim().toUpperCase()
    .replace(/^F\.[A-Z]{2,}\./, '').replace(/^[A-Z_]+:/, '').replace(/^\//, '');
  const contract = normalized.match(/^([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{1,4})$/);
  if (contract && /[A-Z]/.test(contract[1])) return contract[1];
  const continuous = normalized.match(/^([A-Z0-9]{1,4})\d+!$/);
  if (continuous && /[A-Z]/.test(continuous[1])) return continuous[1];
  const display = normalized.match(/^([A-Z0-9]{1,4})\s+(?:[A-Z]{3}\s?\d{2}|(?:0[1-9]|1[0-2])-\d{2})$/);
  return display ? display[1] : null;
}

/**
 * The type to value a trade by. Shares can have the same letters as a futures
 * product (ZM, ES, MET, CL), so a trade saved as a stock only counts as a
 * future when its symbol is a dated or continuous contract of a known product,
 * or a root no share uses. Any other stated type is taken at its word: HK50
 * and UK100 are CFDs, not contracts.
 */
function valuationType(type, symbol) {
  const stated = String(type || 'stock').trim().toLowerCase() || 'stock';
  if (stated === 'futures') return 'future';
  if (stated !== 'stock') return stated;
  const extracted = extractUnderlyingFromFuturesSymbol(symbol);
  return (extracted && isKnownFuturesRoot(extracted)) || FUTURES_ONLY_ROOTS.has(normalizeRoot(symbol)) ? 'future' : 'stock';
}

// Keep reporting SQL on the same contract list as the execution engine.
function futuresPointValues() {
  return Object.fromEntries([...Object.keys(FUTURES_CONTRACTS), ...Object.keys(ROOT_ALIASES)]
    .map(root => [root, getFuturesPointValue(root)]));
}

module.exports = {
  contractCode,
  futuresPointValues,
  getFuturesPointValue,
  getFuturesOptionMultiplier,
  getFuturesTickSize,
  extractUnderlyingFromFuturesSymbol,
  isKnownFuturesRoot,
  isPlausibleFuturesSymbol,
  resolveFuturesRoot,
  valuationType
};
