/**
 * Portfolio diversification: how a user's holdings split across the 11 GICS
 * sectors, how that compares with the S&P 500, and which underweight sectors
 * are priced lowest.
 *
 * Suggestions are rules, not predictions. A sector qualifies when the user
 * holds meaningfully less of it than the index does. Qualifying sectors are ordered by
 * forward P/E against the S&P 500's own forward P/E, then by the size of the
 * gap. The Shiller P/E covers the whole market, so it is reported as context
 * and never ranks one sector against another.
 */

const db = require('../config/database');
const finnhub = require('../utils/finnhub');
const symbolCategories = require('../utils/symbolCategories');
const PortfolioService = require('./portfolioService');
const marketRiskService = require('./marketRiskService');
const sectorValuationService = require('./sectorValuationService');
const {
  SECTORS, SP500_FUNDS, BROAD_US_FUNDS, SECTOR_BY_FUND, NON_STOCK_FUNDS, toGicsSector, normalizeTicker
} = require('../utils/gicsSectors');

const LOG_PREFIX = '[DIVERSIFICATION]';
// Below this share of the portfolio, sector weights describe too little of it
// to base a suggestion on.
const MIN_COVERAGE_PERCENT = 60;
const MIN_GAP_PERCENT = 1;
// Holding 8% against an index weight of 9.6% is not worth acting on.
const MAX_SHARE_OF_BENCHMARK = 0.75;
const MAX_SUGGESTIONS = 3;
// Within 10% of the market multiple counts as "in line".
const VALUATION_BAND = 0.1;
// Property depreciation depresses REIT earnings, which inflates their P/E.
const PE_NOT_COMPARABLE = new Set(['Real Estate']);
const CAPE_LONG_RUN_AVERAGE = 17;
const CAPE_WAIT_MS = 3000;
const LOOKUP_RETRY_MS = 60 * 60 * 1000;
const MAX_LOOKUPS = 50;

// Left out of coverage as well as the weights: these were never stock holdings.
const NOT_STOCKS = new Set(['contract', 'crypto', 'currency', 'non_stock_fund']);
const CURRENCY_PAIR = /^(XAU|XAG|USD|EUR|GBP|JPY|CHF|AUD|NZD|CAD)[./]?(USD|EUR|GBP|JPY|CHF|AUD|NZD|CAD)$/;
const CRYPTO_QUOTE = /[-./]?(USDT|USDC|USD)$/;
const isCrypto = symbol => finnhub.isCryptoSymbol(symbol) || finnhub.isCryptoSymbol(symbol.replace(CRYPTO_QUOTE, ''));

const BAND_ORDER = { below: 0, in_line: 1, unknown: 2, not_comparable: 2, above: 3 };

const lookupsInFlight = new Set();
const lastLookupAt = new Map();

const round = (number, digits = 1) => Number(number.toFixed(digits));

class DiversificationService {
  static async getDiversification(userId, options = {}) {
    const [positions, { data: valuations, refreshing }, cape] = await Promise.all([
      PortfolioService.getPositions(userId, options),
      sectorValuationService.getValuations(),
      this._getCape()
    ]);
    const industries = await this._getIndustries(positions);
    const analysis = this.analyze(positions, { valuations, industries: industries.bySymbol, cape });
    return {
      ...analysis,
      // Work still running in the background; the page polls while any is truthy.
      updating: {
        valuations: refreshing,
        symbols: industries.pending,
        prices: positions.filter(position => position.priceStale && position.currentPrice === null).length
      }
    };
  }

  static async _getCape() {
    let timer;
    try {
      const { indicators } = await Promise.race([
        marketRiskService.getIndicators(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), CAPE_WAIT_MS);
        })
      ]);
      const cape = indicators.find(indicator => indicator.key === 'shiller_cape');
      return cape?.value ? { ratio: cape.value, as_of: cape.as_of, long_run_average: CAPE_LONG_RUN_AVERAGE } : null;
    } catch (error) {
      console.warn(`${LOG_PREFIX} Shiller P/E unavailable: ${error.message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Stored industries. Symbols never looked up are fetched in the background:
   * the category scheduler only covers traded symbols, not manual or synced
   * holdings.
   */
  static async _getIndustries(positions) {
    const symbols = [...new Set(positions
      .filter(position => position.hasOwnQuote !== false && !isCrypto(position.symbol) && !CURRENCY_PAIR.test(position.symbol))
      .map(position => position.symbol.toUpperCase()))];
    if (!symbols.length) return { bySymbol: new Map(), pending: 0 };

    const { rows } = await db.query(
      'SELECT symbol, finnhub_industry FROM symbol_categories WHERE symbol = ANY($1::text[])', [symbols]
    );
    const bySymbol = new Map(rows.map(row => [row.symbol.toUpperCase(), row.finnhub_industry]));

    const missing = symbols.filter(symbol => !bySymbol.has(symbol));
    this._lookUpInBackground(missing);
    return { bySymbol, pending: missing.filter(symbol => lookupsInFlight.has(symbol)).length };
  }

  static _lookUpInBackground(symbols) {
    const due = symbols.filter(symbol =>
      !lookupsInFlight.has(symbol) && Date.now() - (lastLookupAt.get(symbol) || 0) > LOOKUP_RETRY_MS
    ).slice(0, MAX_LOOKUPS);
    if (!due.length) return;
    for (const symbol of due) {
      lookupsInFlight.add(symbol);
      lastLookupAt.set(symbol, Date.now());
    }
    symbolCategories.getSymbolCategories(due)
      .catch(error => console.warn(`${LOG_PREFIX} Symbol lookup failed: ${error.message}`))
      .finally(() => due.forEach(symbol => lookupsInFlight.delete(symbol)));
  }

  /**
   * How one position splits across sectors.
   * @returns {{ split?: Object<string, number>, basis?: string, reason?: string }}
   *   `split` maps sectors to fractions; `reason` says why there is none.
   */
  static classify(position, { sectorByMember, industries, weights }) {
    if (position.instrumentType === 'crypto') return { reason: 'crypto' };
    if (position.instrumentType === 'forex') return { reason: 'currency' };
    if (position.hasOwnQuote === false || !['stock', undefined, null].includes(position.instrumentType)) {
      return { reason: 'contract' };
    }
    const ticker = normalizeTicker(position.symbol);

    const chosen = toGicsSector(position.sector);
    if (chosen) return { split: { [chosen]: 1 }, basis: 'user' };

    if (SP500_FUNDS.has(ticker) || BROAD_US_FUNDS.has(ticker)) {
      const entries = Object.entries(weights);
      if (!entries.length) return { reason: 'awaiting_data' };
      const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
      return {
        split: Object.fromEntries(entries.map(([sector, weight]) => [sector, weight / total])),
        basis: SP500_FUNDS.has(ticker) ? 'index_fund' : 'index_fund_estimate'
      };
    }

    // Exact S&P membership beats the provider's industry, which files Walmart
    // under plain "Retail".
    const sector = SECTOR_BY_FUND.get(ticker) || sectorByMember.get(ticker);
    if (sector) return { split: { [sector]: 1 }, basis: 'sector_data' };
    if (NON_STOCK_FUNDS.has(ticker)) return { reason: 'non_stock_fund' };
    if (isCrypto(position.symbol)) return { reason: 'crypto' };
    if (CURRENCY_PAIR.test(position.symbol)) return { reason: 'currency' };

    const mapped = toGicsSector(industries.get(position.symbol.toUpperCase()));
    return mapped ? { split: { [mapped]: 1 }, basis: 'industry' } : { reason: 'no_sector' };
  }

  static analyze(positions, { valuations, industries, cape }) {
    const weights = valuations?.weights || {};
    const market = valuations?.market || null;
    const sectorByMember = new Map(Object.entries(valuations?.members || {})
      .flatMap(([sector, tickers]) => tickers.map(ticker => [ticker, sector])));

    const totals = new Map(SECTORS.map(sector => [sector, { amount: 0, holdings: [] }]));
    const excluded = [];
    const overrides = [];
    let stockAmount = 0;
    let classifiedAmount = 0;
    let portfolioAmount = 0;

    for (const position of positions) {
      const priced = Number.isFinite(position.currentValue);
      // An unpriced holding still counts toward how much of the portfolio is
      // covered, at cost, so a missing quote cannot make coverage look complete.
      const amount = Math.max(0, priced ? position.currentValue : position.totalCostBasis || 0);
      portfolioAmount += amount;
      const result = this.classify(position, { sectorByMember, industries, weights });
      if (result.basis === 'user' && position.holdingId) {
        overrides.push({ symbol: position.symbol, holding_id: position.holdingId, sector: Object.keys(result.split)[0] });
      }
      if (!NOT_STOCKS.has(result.reason)) stockAmount += amount;
      const reason = result.reason || (priced ? null : 'unpriced');
      if (reason) {
        excluded.push({ symbol: position.symbol, holding_id: position.holdingId || null, reason, amount });
        continue;
      }
      classifiedAmount += amount;
      for (const [sector, fraction] of Object.entries(result.split)) {
        const entry = totals.get(sector);
        entry.amount += amount * fraction;
        entry.holdings.push({ symbol: position.symbol, basis: result.basis, amount: amount * fraction });
      }
    }

    const share = (amount, total) => (total > 0 ? (amount / total) * 100 : 0);
    const sectors = SECTORS.map(sector => {
      const { amount, holdings } = totals.get(sector);
      const weight = share(amount, classifiedAmount);
      const benchmark = weights[sector] ?? null;
      const valuation = valuations?.sectors?.[sector] || {};
      return {
        sector,
        weight_percent: round(weight),
        benchmark_percent: benchmark,
        difference_percent: benchmark === null ? null : round(weight - benchmark),
        forward_pe: valuation.forward_pe ?? null,
        trailing_pe: valuation.trailing_pe ?? null,
        ...this._compareToMarket(sector, valuation.forward_pe, market?.forward_pe),
        holdings: holdings.sort((a, b) => b.amount - a.amount).map(holding => ({
          symbol: holding.symbol,
          basis: holding.basis,
          weight_percent: round(share(holding.amount, classifiedAmount))
        }))
      };
    }).sort((a, b) => b.weight_percent - a.weight_percent || (b.benchmark_percent || 0) - (a.benchmark_percent || 0));

    const coverage = share(classifiedAmount, stockAmount);
    const status = this._status(positions.length, stockAmount, coverage, Object.keys(weights).length > 0);

    return {
      status,
      position_count: positions.length,
      coverage_percent: round(coverage),
      concentration: status === 'ready' ? this._concentration(sectors) : null,
      suggestions: status === 'ready' ? this._suggest(sectors) : [],
      sectors,
      excluded: excluded.sort((a, b) => b.amount - a.amount).map(({ amount, ...item }) => ({
        ...item, portfolio_percent: round(share(amount, portfolioAmount))
      })),
      overrides,
      market: { forward_pe: market?.forward_pe ?? null, trailing_pe: market?.trailing_pe ?? null, as_of: market?.as_of ?? null },
      shiller_pe: cape
    };
  }

  static _status(positionCount, stockAmount, coverage, hasBenchmark) {
    if (!positionCount) return 'empty';
    if (!stockAmount) return 'no_stocks';
    if (!hasBenchmark) return 'no_benchmark';
    if (coverage < MIN_COVERAGE_PERCENT) return 'low_coverage';
    return 'ready';
  }

  static _compareToMarket(sector, sectorPe, marketPe) {
    if (!sectorPe || !marketPe) return { pe_vs_market_percent: null, valuation: 'unknown' };
    const difference = sectorPe / marketPe - 1;
    let valuation = 'in_line';
    if (PE_NOT_COMPARABLE.has(sector)) valuation = 'not_comparable';
    else if (difference < -VALUATION_BAND) valuation = 'below';
    else if (difference > VALUATION_BAND) valuation = 'above';
    return { pe_vs_market_percent: round(difference * 100, 0), valuation };
  }

  static _concentration(sectors) {
    const [top] = sectors;
    const over = top.weight_percent - top.benchmark_percent;
    const meaningful = sectors.filter(item => item.weight_percent >= MIN_GAP_PERCENT).length;
    let level = 'diversified';
    if (meaningful <= 2 || top.weight_percent >= 60 || over >= 25) level = 'concentrated';
    else if (meaningful <= 5 || over >= 10) level = 'moderate';
    return {
      level,
      top_sector: top.sector,
      top_sector_percent: top.weight_percent,
      top_sector_benchmark_percent: top.benchmark_percent,
      sectors_held: meaningful
    };
  }

  static _suggest(sectors) {
    return sectors
      .filter(item => item.benchmark_percent - item.weight_percent >= MIN_GAP_PERCENT
        && item.weight_percent < item.benchmark_percent * MAX_SHARE_OF_BENCHMARK)
      .sort((a, b) => BAND_ORDER[a.valuation] - BAND_ORDER[b.valuation]
        || a.difference_percent - b.difference_percent)
      .slice(0, MAX_SUGGESTIONS)
      .map(({ sector, weight_percent, benchmark_percent, forward_pe, pe_vs_market_percent, valuation }) => ({
        sector, weight_percent, benchmark_percent, forward_pe, pe_vs_market_percent, valuation
      }));
  }
}

module.exports = DiversificationService;
