/**
 * Investments Controller
 * Handles 8 Pillars analysis, holdings management, and investment screener
 */

const PositionThesisService = require('../services/positionThesisService');
const EightPillarsService = require('../services/eightPillarsService');
const FundamentalDataService = require('../services/fundamentalDataService');
const HoldingsService = require('../services/holdingsService');
const PortfolioService = require('../services/portfolioService');
const DiversificationService = require('../services/diversificationService');
const DcaReminderService = require('../services/dcaReminderService');
const { parseReportDateRange } = require('../utils/reportDateRange');
const RetirementService = require('../services/retirementService');
const RetirementAffordabilityService = require('../services/retirementAffordabilityService');
const DCFValuationService = require('../services/dcfValuationService');
const ScreenerDiscoverService = require('../services/screenerDiscoverService');
const plaidIncomeService = require('../services/plaid/plaidIncomeService');
const db = require('../config/database');
const { resolveDisplayCurrency, getRatesToDisplay, getDisplayRate, scaleMoneyFields, convertForDisplay, FINANCIAL_MONEY_KEYS } = require('../utils/displayCurrency');
const { getEnvKey } = require('../utils/envKeys');

// Monetary fields (in a company's REPORTING currency) per statement shape.
// Share counts, years, dates and ratios must never appear here - scaling
// them would corrupt derived per-share math in the UI.
const STATEMENT_MONEY_KEYS = {
  'balance-sheet': [
    'totalAssets', 'cashAndEquivalents', 'currentAssets',
    'totalLiabilities', 'currentLiabilities', 'longTermDebt', 'shortTermDebt',
    'totalDebt', 'totalEquity', 'retainedEarnings'
  ],
  'income-statement': [
    'revenue', 'costOfRevenue', 'grossProfit', 'operatingExpenses', 'operatingIncome',
    'ebit', 'ebitda', 'interestExpense', 'netIncome', 'eps', 'epsBasic', 'epsDiluted'
  ],
  'cash-flow': [
    'operatingCashFlow', 'depreciationAmortization', 'capitalExpenditures',
    'investingCashFlow', 'financingCashFlow', 'dividendsPaid', 'stockRepurchases', 'freeCashFlow'
  ]
};

// Holdings and portfolio amounts are stored and calculated in USD. These are
// the keys that hold money in those payloads; percentages, share counts, index
// levels and contract multipliers are left out on purpose.
const PORTFOLIO_MONEY_KEYS = new Set([
  'totalValue', 'totalCostBasis', 'averageCostBasis', 'currentPrice', 'currentValue',
  'unrealizedPnL', 'unrealizedPnl', 'totalDividends', 'totalDividendsReceived', 'totalReturn',
  'value', // allocation slices
  'targetValue', 'valueDelta', // rebalance plan
  'portfolioValue', 'benchmarkValue', // performance series
  'costPerShare', 'totalCost', // lots
  'dividendPerShare', 'totalAmount', 'dripPrice' // dividends
]);

// Send a USD payload in the user's display currency. The services stay in USD
// because the retirement planner, snapshots and AI context build on them.
async function sendPortfolioJson(req, res, payload) {
  res.json(await convertForDisplay(req, payload, { moneyKeys: PORTFOLIO_MONEY_KEYS }));
}

// Amounts typed in the display currency go back to USD before they are stored.
async function displayUnitsPerUsd(req) {
  const { currency, rate } = await getDisplayRate(req.user.id);
  if (!rate) {
    const error = new Error(`The ${currency} exchange rate is not available right now. Please try again later.`);
    error.status = 503;
    throw error;
  }
  return rate;
}

// Finnhub /stock/metric values are quoted in the profile's TRADING currency
const TRADING_METRIC_MONEY_KEYS = [
  'marketCapitalization', 'eps', 'epsTTM', '10AverageEPS_', 'totalCashPerShare',
  'totalDebtPerShare', 'revenuePerShare', 'revenuePerShareTTM', 'bookValuePerShare',
  'dividendPerShare', '52WeekHigh', '52WeekLow'
];
const METRIC_SERIES_MONEY_NAMES = [
  'eps', 'revenue', 'netIncome', 'freeCashFlow', 'operatingCashFlow', 'grossProfit',
  'totalCash', 'totalDebt', 'totalAssets', 'totalLiabilities', 'totalEquity',
  'dividendPerShare', 'bookValuePerShare'
];

function scaleMetricSeries(series, rate) {
  if (!series || typeof series !== 'object') return;
  for (const [name, block] of Object.entries(series)) {
    if (!METRIC_SERIES_MONEY_NAMES.includes(name)) continue;
    const points = Array.isArray(block) ? block : (Array.isArray(block?.series) ? block.series : null);
    if (!points) continue;
    for (const point of points) {
      if (point && typeof point.v === 'number' && Number.isFinite(point.v)) {
        point.v *= rate;
      }
    }
  }
}

/**
 * Convert statement/financial rows from their reporting currency to the
 * user's display currency using the daily FX store. Best-effort: rows whose
 * currency has no rate stay unconverted and are listed in
 * unconverted_currencies so the UI can label them honestly.
 */
async function convertForDisplayCurrency(req, rows, sourceCurrencies, moneyKeys) {
  const displayCurrency = await resolveDisplayCurrency(req.user.id);
  const currencies = sourceCurrencies.map(c => String(c || 'USD').toUpperCase());
  const rateMap = await getRatesToDisplay(currencies, displayCurrency);

  const converted = rows.map((row, i) => {
    const rate = rateMap[currencies[i]];
    if (rate === null || rate === undefined) return row;
    return scaleMoneyFields(row, rate, moneyKeys, { copy: true });
  });

  const effective = [...new Set(currencies.map(c => (rateMap[c] === null ? c : displayCurrency)))];
  const unconverted = [...new Set(currencies.filter(c => rateMap[c] === null))];

  return {
    converted,
    currency: effective.length === 1 ? effective[0] : null,
    reportingCurrencies: [...new Set(currencies)],
    rates: rateMap,
    unconverted
  };
}

// Pillar `data` money keys by currency basis: pillar amounts other than
// pillar1 price rows and pillar8 are REPORTING-currency; marketCap /
// currentPrice / pillar1 prices / pillar8 (normalized at compute time) are
// TRADING-currency. Ratios (pe, roic, growth %) and share counts are never
// scaled.
const PILLAR_REPORTING_KEYS = {
  pillar2: ['investedCapital', 'priorInvestedCapital', 'avgInvestedCapital', 'equity', 'debt', 'accountsPayable', 'cash', 'operatingIncome', 'incomeBeforeTax', 'netIncome'],
  pillar4: ['currentFCF', 'priorFCF'],
  pillar5: ['currentIncome', 'priorIncome'],
  pillar6: ['currentRevenue', 'priorRevenue'],
  pillar7: ['longTermDebt', 'avgFCF']
};
const PILLAR8_TRADING_KEYS = ['marketCap', 'fiveYearFCF', 'avgAnnualFCF'];

async function convertAnalysisForDisplay(req, analysis) {
  if (!analysis || typeof analysis !== 'object') return analysis;

  const displayCurrency = await resolveDisplayCurrency(req.user.id);
  const reporting = String(analysis.reportingCurrency || analysis.reporting_currency || 'USD').toUpperCase();
  const trading = String(analysis.tradingCurrency || analysis.trading_currency || reporting).toUpperCase();
  const rates = await getRatesToDisplay([reporting, trading], displayCurrency);
  const out = JSON.parse(JSON.stringify(analysis));

  const apply = (obj, keys, rate) => {
    if (obj && rate) scaleMoneyFields(obj, rate, keys);
  };
  const tradingRate = rates[trading];
  const reportingRate = rates[reporting];

  apply(out, ['marketCap', 'currentPrice', 'current_price', 'priceChange24h', 'ath', 'atl', 'market_cap'], tradingRate);

  const annualPEs = out.pillars?.pillar1?.data?.annualPEs;
  if (Array.isArray(annualPEs)) {
    for (const row of annualPEs) {
      if (row && typeof row.price === 'number') row.price *= (tradingRate || 1);
      if (row && typeof row.eps === 'number') row.eps *= (reportingRate || 1);
    }
  }
  for (const [pillarName, keys] of Object.entries(PILLAR_REPORTING_KEYS)) {
    apply(out.pillars?.[pillarName]?.data, keys, reportingRate);
    apply(out.pillars?.[pillarName]?.displayData, keys, reportingRate);
  }
  apply(out.pillars?.pillar8?.data, PILLAR8_TRADING_KEYS, tradingRate);

  const reportingOk = displayCurrency === reporting || !!reportingRate;
  const tradingOk = displayCurrency === trading || !!tradingRate;
  out.currency = reportingOk && tradingOk ? displayCurrency : null;
  out.reporting_currency = reporting;
  out.trading_currency = trading;
  return out;
}

// Map service-layer errors to accurate HTTP responses. Without this every
// thrown Error from a service becomes a generic 500 with no client-actionable
// detail, which hides the real cause (e.g. an expired upstream API key vs a
// symbol that genuinely lacks data).
function sendServiceError(res, error, fallbackMessage) {
  const message = error?.message || fallbackMessage;
  const lower = message.toLowerCase();

  // Upstream auth failure — admin must rotate the key. Surface as 503 so the
  // client can show "service temporarily unavailable" rather than "your data
  // is bad."
  if (/(finnhub|alpha vantage|openfigi|gemini|databento).*(401|invalid api key|unauthorized)/i.test(message)) {
    return res.status(503).json({
      error: 'Upstream market data provider rejected credentials',
      code: 'UPSTREAM_AUTH_FAILED',
      detail: message
    });
  }

  if (lower.includes('rate limit') || lower.includes('429')) {
    return res.status(429).json({
      error: 'Upstream market data provider rate limit hit',
      code: 'UPSTREAM_RATE_LIMITED',
      detail: message
    });
  }

  // Insufficient financial data from any provider — request is well-formed,
  // but the symbol doesn't have enough history to compute. 422 fits per RFC.
  if (lower.includes('insufficient financial data') || lower.includes('need at least')) {
    return res.status(422).json({
      error: message,
      code: 'DATA_INSUFFICIENT',
      detail: 'Upstream returned no usable periods. This may mean the symbol is new, delisted, or the data provider returned an empty payload.'
    });
  }

  return res.status(500).json({
    error: message || fallbackMessage,
    code: 'INTERNAL_ERROR'
  });
}

// ========================================
// 8 PILLARS ANALYSIS
// ========================================

/**
 * Analyze a stock or crypto using appropriate methodology
 * GET /api/investments/analyze/:symbol
 * For stocks: Returns 8 Pillars analysis
 * For crypto: Returns crypto profile data
 */
const analyzeStock = async (req, res) => {
  try {
    const { symbol } = req.params;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    console.log(`[INVESTMENTS] Analyzing ${symbol} for user ${req.user.id}`);

    // Check if this is a crypto symbol
    const isCrypto = await FundamentalDataService.isCryptoSymbol(symbol);

    if (isCrypto) {
      // Get crypto data from CoinGecko instead of Finnhub (which requires premium)
      console.log(`[INVESTMENTS] ${symbol} detected as crypto, fetching from CoinGecko`);

      const finnhub = require('../utils/finnhub');
      const coinGeckoId = finnhub.constructor.CRYPTO_TO_COINGECKO[symbol.toUpperCase()];

      if (!coinGeckoId) {
        return res.status(404).json({ error: `Unknown crypto symbol: ${symbol}` });
      }

      try {
        // Get detailed crypto data from CoinGecko
        const axios = require('axios');
        const cgHeaders = { 'Accept': 'application/json' };
        if (getEnvKey('COINGECKO_API_KEY')) {
          cgHeaders['x-cg-demo-api-key'] = getEnvKey('COINGECKO_API_KEY');
        }
        const response = await axios.get(
          `https://api.coingecko.com/api/v3/coins/${coinGeckoId}?localization=false&tickers=false&community_data=false&developer_data=false`,
          { timeout: 10000, headers: cgHeaders }
        );

        const coin = response.data;

        const analysis = {
          symbol: symbol.toUpperCase(),
          type: 'crypto',
          analysisDate: new Date().toISOString(),
          companyName: coin.name,
          logo: coin.image?.large || coin.image?.small,
          description: coin.description?.en?.substring(0, 500) || null,
          marketCap: coin.market_data?.market_cap?.usd,
          currentPrice: coin.market_data?.current_price?.usd,
          totalSupply: coin.market_data?.total_supply,
          maxSupply: coin.market_data?.max_supply,
          circulatingSupply: coin.market_data?.circulating_supply,
          priceChange24h: coin.market_data?.price_change_24h,
          priceChangePercent24h: coin.market_data?.price_change_percentage_24h,
          ath: coin.market_data?.ath?.usd,
          athDate: coin.market_data?.ath_date?.usd,
          atl: coin.market_data?.atl?.usd,
          atlDate: coin.market_data?.atl_date?.usd,
          launchDate: coin.genesis_date,
          website: coin.links?.homepage?.[0] || null
        };

        // Record search history
        await recordSearch(req.user.id, symbol, coin.name);

        // CoinGecko crypto payloads are USD-based
        res.json(await convertAnalysisForDisplay(req, { ...analysis, type: 'crypto', reportingCurrency: 'USD' }));
        return;
      } catch (error) {
        console.error(`[INVESTMENTS] CoinGecko error for ${symbol}:`, error.message);
        return res.status(500).json({ error: `Failed to fetch crypto data for ${symbol}` });
      }
    }

    // Stock analysis - use 8 Pillars
    const analysis = await EightPillarsService.analyzeStock(symbol);

    // Record search history
    await recordSearch(req.user.id, symbol, analysis.companyName);

    res.json(await convertAnalysisForDisplay(req, { ...analysis, type: 'stock' }));
  } catch (error) {
    console.error('[INVESTMENTS] Analysis error:', error);
    sendServiceError(res, error, 'Failed to analyze stock');
  }
};

/**
 * Force refresh analysis for a stock
 * POST /api/investments/analyze/:symbol/refresh
 */
const refreshAnalysis = async (req, res) => {
  try {
    const { symbol } = req.params;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    console.log(`[INVESTMENTS] Force refreshing analysis for ${symbol}`);

    const analysis = await EightPillarsService.analyzeStock(symbol, true);

    res.json(await convertAnalysisForDisplay(req, { ...analysis, type: 'stock' }));
  } catch (error) {
    console.error('[INVESTMENTS] Refresh error:', error);
    sendServiceError(res, error, 'Failed to refresh analysis');
  }
};

// ========================================
// FUNDAMENTAL DATA
// ========================================

/**
 * Get financial statements for a stock
 * GET /api/investments/financials/:symbol
 */
const getFinancials = async (req, res) => {
  try {
    const { symbol } = req.params;
    const years = parseInt(req.query.years) || 5;

    const financials = await FundamentalDataService.getFinancials(symbol, years);

    const {
      converted, currency, reportingCurrencies, rates, unconverted
    } = await convertForDisplayCurrency(
      req,
      financials,
      financials.map(f => f.currency),
      FINANCIAL_MONEY_KEYS
    );

    res.json({
      symbol: symbol.toUpperCase(),
      currency,
      reporting_currencies: reportingCurrencies,
      fx_rates: rates,
      unconverted_currencies: unconverted,
      periods: converted.length,
      data: converted
    });
  } catch (error) {
    console.error('[INVESTMENTS] Financials error:', error);
    sendServiceError(res, error, 'Failed to get financials');
  }
};

/**
 * Get a specific financial statement (balance sheet, income statement, or cash flow)
 * GET /api/investments/statements/:symbol/:type
 * :type = 'balance-sheet' | 'income-statement' | 'cash-flow'
 */
function incomePerShare(income, shares) {
  return income != null && Number.isFinite(Number(income)) && Number.isFinite(Number(shares)) && shares > 0
    ? Number(income) / Number(shares) : null;
}

const getStatement = async (req, res) => {
  try {
    const { symbol, type } = req.params;
    const frequency = req.query.frequency || 'annual';
    const years = parseInt(req.query.years) || 20;

    if (!['balance-sheet', 'income-statement', 'cash-flow'].includes(type)) {
      return res.status(400).json({ error: 'Invalid statement type. Use: balance-sheet, income-statement, or cash-flow' });
    }

    console.log(`[INVESTMENTS] Getting ${type} for ${symbol} (${frequency}, ${years} periods)`);

    const financials = await FundamentalDataService.getFinancials(symbol, years, false, frequency);

    if (!financials || financials.length === 0) {
      return res.status(404).json({ error: `No financial data available for ${symbol}` });
    }

    // Helper to format period label (year for annual, year + quarter for quarterly)
    const formatPeriodLabel = (period) => {
      const year = period.year || period.fiscalYear;
      if (frequency === 'quarterly') {
        // Try to get quarter from period data (already calculated)
        const quarter = period.quarter || period.fiscalQuarter;
        if (quarter) {
          return `${year} Q${quarter}`;
        }
        // Try to determine quarter from filing date
        // 10-Q filings are made AFTER the quarter ends
        const dateStr = period.filingDate || period.period || period.endDate;
        if (dateStr) {
          const filedMonth = new Date(dateStr).getMonth() + 1;
          let q;
          if (filedMonth >= 4 && filedMonth <= 6) {
            q = 1; // Q1 results filed in Apr-Jun
          } else if (filedMonth >= 7 && filedMonth <= 9) {
            q = 2; // Q2 results filed in Jul-Sep
          } else if (filedMonth >= 10 && filedMonth <= 12) {
            q = 3; // Q3 results filed in Oct-Dec
          } else {
            q = 4; // Q4 results filed in Jan-Mar
          }
          return `${year} Q${q}`;
        }
      }
      return String(year);
    };

    // Map statement type to data fields
    let statementData;
    switch (type) {
      case 'balance-sheet':
        statementData = financials.map(period => ({
          year: formatPeriodLabel(period),
          filingDate: period.filingDate,
          // Assets
          totalAssets: period.totalAssets,
          cashAndEquivalents: period.cashAndEquivalents,
          currentAssets: period.currentAssets || null,
          // Liabilities
          totalLiabilities: period.totalLiabilities,
          currentLiabilities: period.currentLiabilities || null,
          longTermDebt: period.longTermDebt,
          shortTermDebt: period.shortTermDebt,
          totalDebt: period.totalDebt,
          // Equity
          totalEquity: period.totalEquity,
          retainedEarnings: period.retainedEarnings || null,
          // Shares
          sharesOutstanding: period.sharesOutstanding
        }));
        break;

      case 'income-statement':
        statementData = financials.map(period => ({
          year: formatPeriodLabel(period),
          filingDate: period.filingDate,
          // Revenue
          revenue: period.revenue,
          costOfRevenue: period.costOfRevenue ?? null,
          grossProfit: period.grossProfit,
          // Operating
          operatingExpenses: period.operatingExpenses ?? null,
          operatingIncome: period.operatingIncome,
          // Net Income
          ebit: period.ebit,
          ebitda: period.ebitda,
          interestExpense: period.interestExpense ?? null,
          netIncome: period.netIncome,
          // Per Share
          eps: period.eps ?? incomePerShare(period.netIncome, period.sharesOutstanding),
          epsBasic: incomePerShare(period.netIncome, period.sharesBasic),
          epsDiluted: incomePerShare(period.netIncome, period.sharesDiluted)
        }));
        break;

      case 'cash-flow':
        statementData = financials.map(period => ({
          year: formatPeriodLabel(period),
          filingDate: period.filingDate,
          // Operating Activities
          operatingCashFlow: period.operatingCashFlow,
          depreciationAmortization: period.depreciationAmortization || null,
          // Investing Activities
          capitalExpenditures: period.capitalExpenditures,
          investingCashFlow: period.investingCashFlow || null,
          // Financing Activities
          financingCashFlow: period.financingCashFlow || null,
          dividendsPaid: period.dividendsPaid,
          stockRepurchases: period.stockRepurchases || null,
          // Free Cash Flow
          freeCashFlow: period.freeCashFlow
        }));
        break;
    }

    const {
      converted, currency, reportingCurrencies, rates, unconverted
    } = await convertForDisplayCurrency(
      req,
      statementData,
      financials.map(f => f.currency),
      STATEMENT_MONEY_KEYS[type]
    );

    res.json({
      symbol: symbol.toUpperCase(),
      statementType: type,
      frequency,
      currency,
      reporting_currencies: reportingCurrencies,
      fx_rates: rates,
      unconverted_currencies: unconverted,
      periods: converted.length,
      data: converted
    });
  } catch (error) {
    console.error('[INVESTMENTS] Statement error:', error);
    sendServiceError(res, error, 'Failed to get statement');
  }
};

/**
 * Get SEC filings (10-K, 10-Q) for a stock
 * GET /api/investments/filings/:symbol
 */
const getFilings = async (req, res) => {
  try {
    const { symbol } = req.params;
    const limit = parseInt(req.query.limit) || 40;
    const symbolUpper = symbol.toUpperCase();

    console.log(`[INVESTMENTS] Getting SEC filings for ${symbolUpper}`);

    const finnhub = require('../utils/finnhub');

    // Get both annual (10-K) and quarterly (10-Q) filings
    const [annualData, quarterlyData] = await Promise.all([
      finnhub.getFinancialsReported(symbolUpper, 'annual').catch(() => null),
      finnhub.getFinancialsReported(symbolUpper, 'quarterly').catch(() => null)
    ]);

    // SEC EDGAR accepts ticker symbols directly - no need for CIK lookup
    const secEdgar10KUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${symbolUpper}&type=10-K&dateb=&owner=include&count=40`;
    const secEdgar10QUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${symbolUpper}&type=10-Q&dateb=&owner=include&count=40`;
    const secEdgarCompanyUrl = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${symbolUpper}&owner=include&count=40`;

    const filings = [];

    // Process annual filings (10-K)
    if (annualData?.data) {
      annualData.data.forEach(filing => {
        filings.push({
          formType: '10-K',
          fiscalYear: filing.year,
          fiscalPeriod: 'FY',
          filedDate: filing.filedDate,
          acceptedDate: filing.acceptedDate,
          // Key financial highlights
          highlights: {
            revenue: FundamentalDataService.extractReportedValue(filing.report?.ic, 'revenue'),
            netIncome: FundamentalDataService.extractReportedValue(filing.report?.ic, 'netincome'),
            totalAssets: FundamentalDataService.extractReportedValue(filing.report?.bs, 'assets'),
            totalEquity: FundamentalDataService.extractReportedValue(filing.report?.bs, 'equity'),
            operatingCashFlow: FundamentalDataService.extractReportedValue(filing.report?.cf, 'operatingcashflow')
          },
          // SEC EDGAR link - use ticker symbol directly
          secEdgarUrl: secEdgar10KUrl
        });
      });
    }

    // Process quarterly filings (10-Q)
    if (quarterlyData?.data) {
      quarterlyData.data.forEach(filing => {
        filings.push({
          formType: '10-Q',
          fiscalYear: filing.year,
          fiscalPeriod: filing.quarter || 'Q',
          filedDate: filing.filedDate,
          acceptedDate: filing.acceptedDate,
          highlights: {
            revenue: FundamentalDataService.extractReportedValue(filing.report?.ic, 'revenue'),
            netIncome: FundamentalDataService.extractReportedValue(filing.report?.ic, 'netincome'),
            totalAssets: FundamentalDataService.extractReportedValue(filing.report?.bs, 'assets'),
            totalEquity: FundamentalDataService.extractReportedValue(filing.report?.bs, 'equity'),
            operatingCashFlow: FundamentalDataService.extractReportedValue(filing.report?.cf, 'operatingcashflow')
          },
          secEdgarUrl: secEdgar10QUrl
        });
      });
    }

    // Sort by filing date (most recent first)
    filings.sort((a, b) => {
      const dateA = new Date(a.filedDate || 0);
      const dateB = new Date(b.filedDate || 0);
      return dateB - dateA;
    });

    res.json({
      symbol: symbolUpper,
      secEdgarCompanyUrl,
      secEdgar10KUrl,
      secEdgar10QUrl,
      filings: filings.slice(0, limit)
    });
  } catch (error) {
    console.error('[INVESTMENTS] Filings error:', error);
    res.status(500).json({ error: error.message || 'Failed to get filings' });
  }
};

/**
 * Get key metrics for a stock
 * GET /api/investments/metrics/:symbol
 */
const getMetrics = async (req, res) => {
  try {
    const { symbol } = req.params;

    const metrics = await FundamentalDataService.getMetrics(symbol);
    let metricMap = metrics?.metric || null;
    let series = metrics?.series || null;

    // Finnhub metrics/series are quoted in the listing's trading currency
    let tradingCurrency = String(metricMap?.currencySymbol || '').toUpperCase() || null;
    if (!tradingCurrency) {
      const profile = await FundamentalDataService.getProfile(symbol).catch(() => null);
      tradingCurrency = String(profile?.currency || 'USD').toUpperCase();
    }

    const displayCurrency = await resolveDisplayCurrency(req.user.id);
    let rate = 1;
    let currency = tradingCurrency;
    if (tradingCurrency !== displayCurrency) {
      const rateMap = await getRatesToDisplay([tradingCurrency], displayCurrency);
      rate = rateMap[tradingCurrency];
      if (rate === null) {
        rate = 1; // no rate: keep values in trading currency and say so
      } else {
        currency = displayCurrency;
      }
    }

    if (rate !== 1) {
      // The provider caches the metrics object across requests/users -
      // deep-copy before scaling or every request would compound the rate.
      const clonePlain = (obj) => {
        try { return structuredClone(obj); } catch { return JSON.parse(JSON.stringify(obj)); }
      };
      const metricCopy = metricMap ? clonePlain(metricMap) : null;
      const seriesCopy = series ? clonePlain(series) : null;
      if (metricCopy) {
        scaleMoneyFields(metricCopy, rate, TRADING_METRIC_MONEY_KEYS);
        delete metricCopy.currencySymbol; // no longer the original basis
      }
      if (seriesCopy) {
        scaleMetricSeries(seriesCopy.annual, rate);
        scaleMetricSeries(seriesCopy.quarterly, rate);
      }
      metricMap = metricCopy;
      series = seriesCopy;
    }

    res.json({
      symbol: symbol.toUpperCase(),
      currency,
      trading_currency: tradingCurrency,
      metrics: metricMap,
      series
    });
  } catch (error) {
    console.error('[INVESTMENTS] Metrics error:', error);
    sendServiceError(res, error, 'Failed to get metrics');
  }
};

/**
 * Get company profile
 * GET /api/investments/profile/:symbol
 */
const getProfile = async (req, res) => {
  try {
    const { symbol } = req.params;

    const profile = await FundamentalDataService.getProfile(symbol);

    res.json({
      symbol: symbol.toUpperCase(),
      profile
    });
  } catch (error) {
    console.error('[INVESTMENTS] Profile error:', error);
    sendServiceError(res, error, 'Failed to get profile');
  }
};

// ========================================
// HOLDINGS
// ========================================

/**
 * Get all holdings for user
 * GET /api/investments/holdings
 * Automatically refreshes prices to show current values
 */
const getHoldings = async (req, res) => {
  try {
    // Automatically refresh prices to show current values
    const holdings = await HoldingsService.refreshPrices(req.user.id);

    await sendPortfolioJson(req, res, holdings);
  } catch (error) {
    console.error('[INVESTMENTS] Get holdings error:', error);
    res.status(500).json({ error: error.message || 'Failed to get holdings' });
  }
};

/**
 * Get a single holding
 * GET /api/investments/holdings/:id
 * Automatically refreshes the price to show current value
 */
const getHolding = async (req, res) => {
  try {
    // Refresh price first to get current value
    await HoldingsService.refreshHoldingPrice(req.user.id, req.params.id);

    const holding = await HoldingsService.getHolding(req.user.id, req.params.id);

    if (!holding) {
      return res.status(404).json({ error: 'Holding not found' });
    }

    await sendPortfolioJson(req, res, holding);
  } catch (error) {
    console.error('[INVESTMENTS] Get holding error:', error);
    res.status(500).json({ error: error.message || 'Failed to get holding' });
  }
};

/**
 * Create a new holding
 * POST /api/investments/holdings
 */
const createHolding = async (req, res) => {
  try {
    const { symbol, shares, costPerShare, purchaseDate, notes, broker, accountIdentifier } = req.body;

    if (!symbol || !shares || !costPerShare) {
      return res.status(400).json({ error: 'Symbol, shares, and cost per share are required' });
    }

    const rate = await displayUnitsPerUsd(req);
    const holding = await HoldingsService.createHolding(req.user.id, {
      symbol,
      shares: parseFloat(shares),
      costPerShare: parseFloat(costPerShare) / rate,
      purchaseDate,
      notes,
      broker,
      accountIdentifier
    });

    res.status(201);
    await sendPortfolioJson(req, res, holding);
  } catch (error) {
    console.error('[INVESTMENTS] Create holding error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to create holding' });
  }
};

/**
 * Update a holding
 * PUT /api/investments/holdings/:id
 */
const updateHolding = async (req, res) => {
  try {
    const { notes, targetAllocationPercent, sector } = req.body;

    const holding = await HoldingsService.updateHolding(req.user.id, req.params.id, {
      notes,
      targetAllocationPercent: targetAllocationPercent ? parseFloat(targetAllocationPercent) : null,
      sector
    });

    await sendPortfolioJson(req, res, holding);
  } catch (error) {
    console.error('[INVESTMENTS] Update holding error:', error);
    res.status(500).json({ error: error.message || 'Failed to update holding' });
  }
};

/**
 * Delete a holding
 * DELETE /api/investments/holdings/:id
 */
const deleteHolding = async (req, res) => {
  try {
    const deleted = await HoldingsService.deleteHolding(req.user.id, req.params.id);

    if (!deleted) {
      return res.status(404).json({ error: 'Holding not found' });
    }

    res.json({ success: true, message: 'Holding deleted' });
  } catch (error) {
    console.error('[INVESTMENTS] Delete holding error:', error);
    res.status(500).json({ error: error.message || 'Failed to delete holding' });
  }
};

// ========================================
// LOTS
// ========================================

/**
 * Get lots for a holding
 * GET /api/investments/holdings/:id/lots
 */
const getLots = async (req, res) => {
  try {
    const lots = await HoldingsService.getLots(req.user.id, req.params.id);

    await sendPortfolioJson(req, res, lots);
  } catch (error) {
    console.error('[INVESTMENTS] Get lots error:', error);
    res.status(500).json({ error: error.message || 'Failed to get lots' });
  }
};

/**
 * Add a lot to a holding
 * POST /api/investments/holdings/:id/lots
 */
const addLot = async (req, res) => {
  try {
    const { shares, costPerShare, purchaseDate, broker, accountIdentifier, notes } = req.body;

    if (!shares || !costPerShare) {
      return res.status(400).json({ error: 'Shares and cost per share are required' });
    }

    const rate = await displayUnitsPerUsd(req);
    const lot = await HoldingsService.addLot(req.user.id, req.params.id, {
      shares: parseFloat(shares),
      costPerShare: parseFloat(costPerShare) / rate,
      purchaseDate,
      broker,
      accountIdentifier,
      notes
    });

    res.status(201);
    await sendPortfolioJson(req, res, lot);
  } catch (error) {
    console.error('[INVESTMENTS] Add lot error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to add lot' });
  }
};

/**
 * Delete a lot
 * DELETE /api/investments/lots/:lotId
 */
const deleteLot = async (req, res) => {
  try {
    const deleted = await HoldingsService.deleteLot(req.user.id, req.params.lotId);

    if (!deleted) {
      return res.status(404).json({ error: 'Lot not found' });
    }

    res.json({ success: true, message: 'Lot deleted' });
  } catch (error) {
    console.error('[INVESTMENTS] Delete lot error:', error);
    const status = /plaid-synced/i.test(error.message || '') ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to delete lot' });
  }
};

// ========================================
// INCOME ANALYTICS
// ========================================

/**
 * Get dividend/interest/fee income aggregated from Plaid investment activity
 * GET /api/investments/income
 */
const getInvestmentIncome = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const data = await plaidIncomeService.getIncomeSummary(req.user.id, {
      startDate: startDate || null,
      endDate: endDate || null
    });

    res.json({ success: true, data });
  } catch (error) {
    console.error('[INVESTMENTS] Get income error:', error);
    res.status(500).json({ error: error.message || 'Failed to get income analytics' });
  }
};

// ========================================
// DIVIDENDS
// ========================================

/**
 * Get dividend history for a holding
 * GET /api/investments/holdings/:id/dividends
 */
const getDividends = async (req, res) => {
  try {
    const dividends = await HoldingsService.getDividendHistory(req.user.id, req.params.id);

    await sendPortfolioJson(req, res, dividends);
  } catch (error) {
    console.error('[INVESTMENTS] Get dividends error:', error);
    res.status(500).json({ error: error.message || 'Failed to get dividends' });
  }
};

/**
 * Record a dividend
 * POST /api/investments/holdings/:id/dividends
 */
const recordDividend = async (req, res) => {
  try {
    const {
      dividendPerShare,
      sharesHeld,
      paymentDate,
      exDividendDate,
      isDrip,
      dripShares,
      dripPrice,
      notes
    } = req.body;

    if (!dividendPerShare || !sharesHeld || !paymentDate) {
      return res.status(400).json({
        error: 'Dividend per share, shares held, and payment date are required'
      });
    }

    const rate = await displayUnitsPerUsd(req);
    const dividend = await HoldingsService.recordDividend(req.user.id, req.params.id, {
      dividendPerShare: parseFloat(dividendPerShare) / rate,
      sharesHeld: parseFloat(sharesHeld),
      paymentDate,
      exDividendDate,
      isDrip,
      dripShares: dripShares ? parseFloat(dripShares) : null,
      dripPrice: dripPrice ? parseFloat(dripPrice) / rate : null,
      notes
    });

    res.status(201);
    await sendPortfolioJson(req, res, dividend);
  } catch (error) {
    console.error('[INVESTMENTS] Record dividend error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to record dividend' });
  }
};

// The thesis endpoints share one error shape: a message for the user and a code
// for the page. Unexpected errors keep their details in the log.
function sendThesisError(res, error, action) {
  if (!error.code || !error.status) console.error(`[INVESTMENTS] ${action} error:`, error);
  const known = Boolean(error.code && error.status);
  res.status(known ? error.status : 500).json({
    error: known ? error.message : `Failed to ${action}`,
    code: known ? error.code : 'THESIS_ERROR'
  });
}

/**
 * Why the user bought each position, with the latest AI check
 * GET /api/investments/portfolio/theses
 */
const getPositionTheses = async (req, res) => {
  try {
    res.json(await PositionThesisService.list(req.user.id));
  } catch (error) {
    sendThesisError(res, error, 'load position reasons');
  }
};

/**
 * Save, change or clear why an open position was bought
 * PUT /api/investments/portfolio/theses
 */
const savePositionThesis = async (req, res) => {
  try {
    res.json({ thesis: await PositionThesisService.save(req.user.id, req.body) });
  } catch (error) {
    sendThesisError(res, error, 'save position reason');
  }
};

/**
 * Check a saved reason against recent news and fundamentals
 * POST /api/investments/portfolio/theses/check
 */
const checkPositionThesis = async (req, res) => {
  try {
    res.json({ thesis: await PositionThesisService.check(req.user.id, req.body) });
  } catch (error) {
    sendThesisError(res, error, 'check position reason');
  }
};

// ========================================
// PORTFOLIO
// ========================================

function buildPortfolioOptions(query = {}) {
  return {
    ...parseReportDateRange(query),
    accounts: query.accounts,
    benchmark: query.benchmark,
    period: query.period
  };
}

/**
 * Get portfolio overview
 * GET /api/investments/portfolio/overview
 */
const getPortfolioOverview = async (req, res) => {
  try {
    const options = buildPortfolioOptions(req.query);
    const overview = await PortfolioService.getOverview(req.user.id, options);
    await sendPortfolioJson(req, res, overview);

    // Alert persistence is ancillary to the overview payload. Running it after
    // the response removes an otherwise invisible rebalance/performance wait
    // from the first paint; the dedicated alerts endpoint still returns the
    // current summary when the user opens that panel.
    PortfolioService.evaluateAlerts(req.user.id, options).catch(error => {
      console.warn('[INVESTMENTS] Background portfolio alert evaluation failed:', error.message);
    });
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio overview error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio overview' });
  }
};

/**
 * Get portfolio positions
 * GET /api/investments/portfolio/positions
 */
const getPortfolioPositions = async (req, res) => {
  try {
    const positions = await PortfolioService.getPositions(req.user.id, buildPortfolioOptions(req.query));
    await sendPortfolioJson(req, res, positions);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio positions error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio positions' });
  }
};

/**
 * Get sector weights, sector P/E ratios and diversification ideas
 * GET /api/investments/portfolio/diversification
 * Percentages and ratios only, so there is nothing to convert for display.
 */
const getPortfolioDiversification = async (req, res) => {
  try {
    res.json(await DiversificationService.getDiversification(req.user.id, { accounts: req.query.accounts }));
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio diversification error:', error);
    res.status(error.status || 500).json({ error: 'Failed to get portfolio diversification' });
  }
};

/**
 * Get portfolio performance versus benchmark
 * GET /api/investments/portfolio/performance
 */
const getPortfolioPerformance = async (req, res) => {
  try {
    const performance = await PortfolioService.getPerformance(req.user.id, buildPortfolioOptions(req.query));
    await sendPortfolioJson(req, res, performance);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio performance error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio performance' });
  }
};

/**
 * Get advisory rebalance plan
 * GET /api/investments/portfolio/rebalance
 */
const getPortfolioRebalance = async (req, res) => {
  try {
    const rebalance = await PortfolioService.getRebalancePlan(req.user.id, buildPortfolioOptions(req.query));
    await sendPortfolioJson(req, res, rebalance);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio rebalance error:', error);
    res.status(500).json({ error: error.message || 'Failed to get rebalance plan' });
  }
};

/**
 * Get portfolio alert summary
 * GET /api/investments/portfolio/alerts
 */
const getPortfolioAlerts = async (req, res) => {
  try {
    const alerts = await PortfolioService.getAlertSummary(req.user.id, buildPortfolioOptions(req.query));
    res.json(alerts);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio alerts error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio alerts' });
  }
};

/**
 * Backfill portfolio snapshots for current user
 * POST /api/investments/portfolio/snapshots/backfill
 */
const backfillPortfolioSnapshots = async (req, res) => {
  try {
    const result = await PortfolioService.backfillSnapshotsForUser(req.user.id, req.body || {});
    res.json(result);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio snapshot backfill error:', error);
    res.status(500).json({ error: error.message || 'Failed to backfill portfolio snapshots' });
  }
};

/**
 * Get portfolio preferences
 * GET /api/investments/portfolio/preferences
 */
const getPortfolioPreferences = async (req, res) => {
  try {
    const preferences = await PortfolioService.getPreferences(req.user.id);
    res.json(preferences);
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio preferences error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio preferences' });
  }
};

/**
 * Update portfolio preferences
 * PUT /api/investments/portfolio/preferences
 */
const updatePortfolioPreferences = async (req, res) => {
  try {
    const preferences = await PortfolioService.updatePreferences(req.user.id, req.body || {});
    res.json(preferences);
  } catch (error) {
    console.error('[INVESTMENTS] Update portfolio preferences error:', error);
    res.status(500).json({ error: error.message || 'Failed to update portfolio preferences' });
  }
};

/**
 * Get DCA reminder settings
 * GET /api/investments/portfolio/dca-reminder
 */
const getDcaReminder = async (req, res) => {
  try {
    const reminder = await DcaReminderService.getReminder(req.user.id);
    res.json({ reminder });

    if (reminder && reminder.is_due && reminder.notify_in_app) {
      DcaReminderService.evaluateDueReminder(req.user.id).catch(error => {
        console.warn('[INVESTMENTS] Background DCA reminder evaluation failed:', error.message);
      });
    }
  } catch (error) {
    console.error('[INVESTMENTS] Get DCA reminder error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get DCA reminder' });
  }
};

/**
 * Create or update DCA reminder settings
 * PUT /api/investments/portfolio/dca-reminder
 */
const updateDcaReminder = async (req, res) => {
  try {
    const reminder = await DcaReminderService.upsertReminder(req.user.id, req.body || {});
    res.json({ reminder });

    if (reminder && reminder.is_due && reminder.notify_in_app) {
      DcaReminderService.evaluateDueReminder(req.user.id).catch(error => {
        console.warn('[INVESTMENTS] Background DCA reminder evaluation failed:', error.message);
      });
    }
  } catch (error) {
    console.error('[INVESTMENTS] Update DCA reminder error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to update DCA reminder' });
  }
};

/**
 * Mark current DCA contribution as completed and advance next_due_date
 * POST /api/investments/portfolio/dca-reminder/complete
 */
const completeDcaReminder = async (req, res) => {
  try {
    const reminder = await DcaReminderService.completeReminder(req.user.id);
    res.json({ reminder });
  } catch (error) {
    console.error('[INVESTMENTS] Complete DCA reminder error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to complete DCA reminder' });
  }
};

/**
 * Delete DCA reminder settings
 * DELETE /api/investments/portfolio/dca-reminder
 */
const deleteDcaReminder = async (req, res) => {
  try {
    const result = await DcaReminderService.deleteReminder(req.user.id);
    res.json(result);
  } catch (error) {
    console.error('[INVESTMENTS] Delete DCA reminder error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to delete DCA reminder' });
  }
};

/**
 * Set (or clear) the target allocation for a symbol. Works for any position,
 * including positions derived purely from open trades (no holding required).
 * PUT /api/investments/portfolio/targets
 */
const setPortfolioTarget = async (req, res) => {
  try {
    const { symbol, targetAllocationPercent } = req.body || {};
    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }
    const result = await PortfolioService.setTarget(req.user.id, symbol, targetAllocationPercent);
    res.json(result);
  } catch (error) {
    console.error('[INVESTMENTS] Set portfolio target error:', error);
    const status = /must be between|required/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to set portfolio target' });
  }
};

/**
 * Get portfolio summary
 * GET /api/investments/portfolio/summary
 */
const getPortfolioSummary = async (req, res) => {
  try {
    const overview = await PortfolioService.getOverview(req.user.id, buildPortfolioOptions(req.query));
    await sendPortfolioJson(req, res, {
      holdingCount: overview.positionCount,
      totalValue: overview.totalValue,
      totalCostBasis: overview.totalCostBasis,
      unrealizedPnL: overview.unrealizedPnL,
      unrealizedPnLPercent: overview.unrealizedPnLPercent,
      totalDividends: overview.totalDividends,
      totalReturn: overview.totalReturn,
      allocation: overview.allocation
    });
  } catch (error) {
    console.error('[INVESTMENTS] Portfolio summary error:', error);
    res.status(error.status || 500).json({ error: error.message || 'Failed to get portfolio summary' });
  }
};

/**
 * Refresh all holding prices
 * POST /api/investments/portfolio/refresh
 */
const refreshPrices = async (req, res) => {
  try {
    const updated = await HoldingsService.refreshPrices(req.user.id);
    await PortfolioService.evaluateAlerts(req.user.id);

    res.json({
      success: true,
      message: `Refreshed ${updated.length} holdings`,
      updated: updated.length
    });
  } catch (error) {
    console.error('[INVESTMENTS] Refresh prices error:', error);
    res.status(500).json({ error: error.message || 'Failed to refresh prices' });
  }
};

// ========================================
// RETIREMENT PLANNER
// ========================================

/**
 * Get the saved plan and a projection against the current portfolio.
 * GET /api/investments/retirement
 */
const getRetirementPlan = async (req, res) => {
  try {
    const result = await RetirementService.get(req.user.id, {
      accounts: req.query.accounts
    });
    res.json(await RetirementAffordabilityService.attach(result, req.user.id, {
      months: req.query.affordability_months
    }));
  } catch (error) {
    console.error('[INVESTMENTS] Retirement plan error:', error);
    res.status(500).json({ error: error.message || 'Failed to get retirement plan' });
  }
};

/**
 * Calculate an unsaved retirement plan preview.
 * POST /api/investments/retirement/calculate
 */
const calculateRetirementPlan = async (req, res) => {
  try {
    const result = await RetirementService.calculate(req.user.id, req.body, {
      accounts: req.query.accounts
    });
    res.json(await RetirementAffordabilityService.attach(result, req.user.id, {
      months: req.query.affordability_months
    }));
  } catch (error) {
    console.error('[INVESTMENTS] Retirement calculation error:', error);
    const status = /age|return|rate|contribution|spending|target/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to calculate retirement plan' });
  }
};

/**
 * Save the user's single plan and return its canonical all-account result.
 * PUT /api/investments/retirement
 */
const saveRetirementPlan = async (req, res) => {
  try {
    const plan = await RetirementService.savePlan(req.user.id, req.body);
    const result = await RetirementService.calculate(req.user.id, plan);
    res.json(await RetirementAffordabilityService.attach({
      ...result,
      plan,
      draft_plan: plan,
      has_saved_plan: true
    }, req.user.id));
  } catch (error) {
    console.error('[INVESTMENTS] Save retirement plan error:', error);
    const status = /age|return|rate|contribution|spending|target/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to save retirement plan' });
  }
};

/**
 * Delete the saved retirement plan. Portfolio data is unaffected.
 * DELETE /api/investments/retirement
 */
const deleteRetirementPlan = async (req, res) => {
  try {
    const deleted = await RetirementService.deletePlan(req.user.id);
    res.json({ deleted });
  } catch (error) {
    console.error('[INVESTMENTS] Delete retirement plan error:', error);
    res.status(500).json({ error: error.message || 'Failed to reset retirement plan' });
  }
};

/**
 * Largest bank transactions in the affordability window with their category.
 * GET /api/investments/retirement/affordability/transactions
 */
const getAffordabilityTransactions = async (req, res) => {
  try {
    const transactions = await RetirementAffordabilityService.listTransactions(req.user.id, {
      months: req.query.months,
      limit: req.query.limit,
      category: req.query.category || null
    });
    res.json({
      transactions,
      categories: RetirementAffordabilityService.CATEGORIES
    });
  } catch (error) {
    console.error('[INVESTMENTS] Affordability transactions error:', error);
    res.status(500).json({ error: error.message || 'Failed to load transactions' });
  }
};

/**
 * Override the cash-flow category of one transaction.
 * PUT /api/investments/retirement/affordability/transactions/:transactionId
 */
const setAffordabilityTransactionCategory = async (req, res) => {
  try {
    const row = await RetirementAffordabilityService.setTransactionCategory(
      req.user.id,
      req.params.transactionId,
      req.body.category
    );
    if (!row) return res.status(404).json({ error: 'Transaction not found' });
    res.json({ transaction: row, updated_ids: row.updated_ids || [row.id] });
  } catch (error) {
    console.error('[INVESTMENTS] Affordability category error:', error);
    const status = /unknown cash-flow category/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message || 'Failed to update category' });
  }
};

/**
 * Count or stop counting a linked savings or CD account as retirement savings.
 * PUT /api/investments/retirement/affordability/accounts/:plaidAccountId
 */
const setAffordabilityAccount = async (req, res) => {
  try {
    const row = await RetirementAffordabilityService.setAccountRetirementSavings(
      req.user.id,
      req.params.plaidAccountId,
      req.body.include_in_retirement_savings
    );
    if (!row) return res.status(404).json({ error: 'Linked account not found' });
    res.json({ account: row });
  } catch (error) {
    console.error('[INVESTMENTS] Affordability account error:', error);
    res.status(500).json({ error: error.message || 'Failed to update account' });
  }
};

/**
 * Rebuild the affordability summary now, running classification again.
 * POST /api/investments/retirement/affordability/refresh
 */
const refreshAffordability = async (req, res) => {
  try {
    RetirementAffordabilityService.invalidate(req.user.id);
    const summary = await RetirementAffordabilityService.getSummary(req.user.id, {
      months: req.body?.months,
      force: true
    });
    res.json({ affordability: summary || { available: false, reason: 'no_bank_connection' } });
  } catch (error) {
    console.error('[INVESTMENTS] Affordability refresh error:', error);
    res.status(500).json({ error: error.message || 'Failed to refresh affordability' });
  }
};

// ========================================
// SCREENER
// ========================================

/**
 * Get search history
 * GET /api/investments/screener/history
 */
/**
 * Starter lists for the screener landing state: strong-pillar stocks with the
 * lowest 5-year P/E, stocks passing the most pillars, and quality stocks with
 * earnings in the next two weeks. All derived from cached data.
 * GET /api/investments/screener/discover?limit=8
 */
const getScreenerDiscover = async (req, res) => {
  try {
    const data = await ScreenerDiscoverService.getDiscoverLists({ limit: req.query.limit });
    res.json(data);
  } catch (error) {
    console.error('[INVESTMENTS] Screener discover error:', error);
    res.status(500).json({ error: error.message || 'Failed to load screener starter lists' });
  }
};

const getSearchHistory = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const favoritesOnly = req.query.favorites === 'true';

    // One row per symbol, most recently searched first. Searches recorded
    // without a company name (DCF lookups) take the name from an earlier
    // search, and a symbol counts as a favorite if any of its rows is.
    const query = `
      SELECT symbol,
             (array_agg(id ORDER BY searched_at DESC))[1] AS id,
             (array_agg(company_name ORDER BY searched_at DESC) FILTER (WHERE company_name IS NOT NULL))[1] AS company_name,
             MAX(searched_at) AS searched_at,
             bool_or(COALESCE(is_favorite, false)) AS is_favorite
      FROM screener_searches
      WHERE user_id = $1
      GROUP BY symbol
      ${favoritesOnly ? 'HAVING bool_or(COALESCE(is_favorite, false))' : ''}
      ORDER BY MAX(searched_at) DESC
      LIMIT $2
    `;

    const result = await db.query(query, [req.user.id, limit]);

    res.json(result.rows.map(row => ({
      id: row.id,
      symbol: row.symbol,
      companyName: row.company_name,
      searchedAt: row.searched_at,
      isFavorite: row.is_favorite
    })));
  } catch (error) {
    console.error('[INVESTMENTS] Search history error:', error);
    res.status(500).json({ error: error.message || 'Failed to get search history' });
  }
};

/**
 * Toggle favorite status
 * POST /api/investments/screener/favorite
 */
const toggleFavorite = async (req, res) => {
  try {
    const { symbol } = req.body;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    // A symbol is a favorite if any of its search rows is
    const findQuery = `
      SELECT bool_or(COALESCE(is_favorite, false)) AS is_favorite
      FROM screener_searches
      WHERE user_id = $1 AND symbol = $2
      HAVING COUNT(*) > 0
    `;

    const findResult = await db.query(findQuery, [req.user.id, symbol.toUpperCase()]);

    if (findResult.rows.length === 0) {
      return res.status(404).json({ error: 'Symbol not found in search history' });
    }

    const newFavorite = !findResult.rows[0].is_favorite;

    // Update favorite status
    const updateQuery = `
      UPDATE screener_searches
      SET is_favorite = $3
      WHERE user_id = $1 AND symbol = $2
    `;

    await db.query(updateQuery, [req.user.id, symbol.toUpperCase(), newFavorite]);

    res.json({ symbol: symbol.toUpperCase(), isFavorite: newFavorite });
  } catch (error) {
    console.error('[INVESTMENTS] Toggle favorite error:', error);
    res.status(500).json({ error: error.message || 'Failed to toggle favorite' });
  }
};

/**
 * Compare multiple stocks
 * POST /api/investments/compare
 */
const compareStocks = async (req, res) => {
  try {
    const { symbols } = req.body;

    if (!symbols || !Array.isArray(symbols) || symbols.length < 2 || symbols.length > 3) {
      return res.status(400).json({ error: 'Provide 2-3 symbols to compare' });
    }

    const analyses = await EightPillarsService.analyzeMultiple(symbols);

    res.json(analyses);
  } catch (error) {
    console.error('[INVESTMENTS] Compare error:', error);
    res.status(500).json({ error: error.message || 'Failed to compare stocks' });
  }
};

// ========================================
// CHART DATA
// ========================================

/**
 * Get stock or crypto chart data
 * GET /api/investments/chart/:symbol
 */
const getChartData = async (req, res) => {
  try {
    const { symbol } = req.params;
    const { period = '1Y', exchange = 'binance' } = req.query; // 1D, 1W, 1M, 3M, 6M, 1Y, 5Y

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    const finnhub = require('../utils/finnhub');

    // Check if this is a crypto symbol
    const isCrypto = await FundamentalDataService.isCryptoSymbol(symbol);

    // Calculate date range based on period
    const now = Math.floor(Date.now() / 1000);
    let from;
    let resolution;

    switch (period.toUpperCase()) {
      case '1D':
        from = now - (24 * 60 * 60);
        resolution = '5'; // 5 minute candles
        break;
      case '1W':
        from = now - (7 * 24 * 60 * 60);
        resolution = '15'; // 15 minute candles
        break;
      case '1M':
        from = now - (30 * 24 * 60 * 60);
        resolution = '60'; // 1 hour candles
        break;
      case '3M':
        from = now - (90 * 24 * 60 * 60);
        resolution = 'D'; // Daily candles
        break;
      case '6M':
        from = now - (180 * 24 * 60 * 60);
        resolution = 'D';
        break;
      case '1Y':
        from = now - (365 * 24 * 60 * 60);
        resolution = 'D';
        break;
      case '5Y':
        from = now - (5 * 365 * 24 * 60 * 60);
        resolution = 'W'; // Weekly candles
        break;
      default:
        from = now - (365 * 24 * 60 * 60);
        resolution = 'D';
    }

    let candles;

    if (isCrypto) {
      // Use CoinGecko for crypto charts (Finnhub crypto requires premium)
      const coinGeckoId = finnhub.constructor.CRYPTO_TO_COINGECKO[symbol.toUpperCase()];

      if (!coinGeckoId) {
        return res.status(404).json({ error: `Unknown crypto symbol: ${symbol}` });
      }

      try {
        const axios = require('axios');
        // CoinGecko market_chart endpoint - days parameter
        let days;
        switch (period.toUpperCase()) {
          case '1D': days = 1; break;
          case '1W': days = 7; break;
          case '1M': days = 30; break;
          case '3M': days = 90; break;
          case '6M': days = 180; break;
          case '1Y': days = 365; break;
          case '5Y': days = 1825; break;
          default: days = 365;
        }

        console.log(`[INVESTMENTS] Fetching crypto chart from CoinGecko for ${symbol} (${days} days)`);

        const cgChartHeaders = { 'Accept': 'application/json' };
        if (getEnvKey('COINGECKO_API_KEY')) {
          cgChartHeaders['x-cg-demo-api-key'] = getEnvKey('COINGECKO_API_KEY');
        }
        const response = await axios.get(
          `https://api.coingecko.com/api/v3/coins/${coinGeckoId}/market_chart?vs_currency=usd&days=${days}`,
          { timeout: 15000, headers: cgChartHeaders }
        );

        // Convert CoinGecko format to candle format
        // CoinGecko returns [timestamp, price] arrays
        const prices = response.data.prices || [];

        candles = prices.map(([timestamp, price]) => ({
          time: Math.floor(timestamp / 1000), // Convert ms to seconds
          open: price,
          high: price,
          low: price,
          close: price
        }));

        console.log(`[INVESTMENTS] Got ${candles.length} crypto data points for ${symbol}`);
      } catch (error) {
        console.error('[INVESTMENTS] CoinGecko chart error for %s:', symbol, error.message);
        return res.status(500).json({ error: `Failed to fetch crypto chart for ${symbol}` });
      }
    } else {
      // Use stock candles endpoint
      candles = await finnhub.getStockCandles(
        symbol.toUpperCase(),
        resolution,
        from,
        now,
        req.user.id
      );
    }

    res.json({
      symbol: symbol.toUpperCase(),
      type: isCrypto ? 'crypto' : 'stock',
      period,
      resolution,
      candles
    });
  } catch (error) {
    console.error('[INVESTMENTS] Chart data error:', error);
    res.status(500).json({ error: error.message || 'Failed to get chart data' });
  }
};

// ========================================
// DCF VALUATION
// ========================================

/**
 * Get historical metrics for DCF valuation
 * GET /api/investments/dcf/:symbol
 */
const DCF_METRICS_MONEY_KEYS = [
  'current_price', 'market_cap', 'current_fcf', 'current_revenue', 'current_net_income',
  'forward_eps', 'avg_net_income_5yr', 'avg_fcf_5yr', 'dividends_paid_ttm',
  'enterprise_value', 'total_debt', 'cash_and_equivalents', 'current_dividend_per_share',
  'week_52_high', 'week_52_low'
];
const DCF_RESULT_MONEY_KEYS = [
  'fair_value_low', 'fair_value_medium', 'fair_value_high',
  'future_price_low', 'future_price_medium', 'future_price_high'
];
const DCF_INPUT_MONEY_KEYS = ['current_fcf', 'current_revenue', 'current_net_income', 'current_price'];

async function convertTradingToDisplay(req, payload, moneyKeys) {
  const displayCurrency = await resolveDisplayCurrency(req.user.id);
  const tradingCurrency = String(payload.trading_currency || 'USD').toUpperCase();
  if (tradingCurrency === displayCurrency) {
    return { converted: payload, currency: displayCurrency };
  }
  const rateMap = await getRatesToDisplay([tradingCurrency], displayCurrency);
  const rate = rateMap[tradingCurrency];
  if (!rate) {
    return { converted: payload, currency: tradingCurrency };
  }
  return { converted: scaleMoneyFields(payload, rate, moneyKeys, { copy: true }), currency: displayCurrency };
}

const getDCFMetrics = async (req, res) => {
  try {
    const { symbol } = req.params;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    console.log(`[INVESTMENTS] Getting DCF metrics for ${symbol}`);

    const metrics = await DCFValuationService.getHistoricalMetrics(symbol);

    // The iOS analyzer only calls this endpoint, so record the search here
    // too or iOS lookups never reach the shared recent-searches list.
    await recordSearch(req.user.id, symbol, null);

    const { converted, currency } = await convertTradingToDisplay(req, metrics, DCF_METRICS_MONEY_KEYS);

    res.json({ ...converted, currency });
  } catch (error) {
    console.error('[INVESTMENTS] DCF metrics error:', error);
    res.status(500).json({ error: error.message || 'Failed to get DCF metrics' });
  }
};

/**
 * Calculate DCF fair values
 * POST /api/investments/dcf/:symbol/calculate
 */
const calculateDCF = async (req, res) => {
  try {
    const { symbol } = req.params;
    const userInputs = req.body;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    console.log(`[INVESTMENTS] Calculating DCF for ${symbol}`);

    // Fetch fresh metrics to get current financial data
    const metrics = await DCFValuationService.getHistoricalMetrics(symbol);

    // Combine fetched metrics with user inputs
    // Use calculated discount rate as base, adjust for scenarios
    const baseDiscountRate = metrics.calculated_discount_rate || 0.10; // Fallback to 10% if not calculated
    
    // For Bear/Bull scenarios, adjust the base discount rate
    // Bear = more conservative = higher discount (base + 3%)
    // Bull = less conservative = lower discount (base - 2%)
    // IMPORTANT: userInputs.desired_return_* are already in decimal form (e.g., 0.15 for 15%)
    // because the frontend divides by 100 before sending
    let bearDiscountRate = userInputs.desired_return_low !== null && userInputs.desired_return_low !== undefined 
      ? userInputs.desired_return_low 
      : (baseDiscountRate + 0.03);
    let baseDiscountRateAdjusted = userInputs.desired_return_medium !== null && userInputs.desired_return_medium !== undefined
      ? userInputs.desired_return_medium
      : baseDiscountRate;
    let bullDiscountRate = userInputs.desired_return_high !== null && userInputs.desired_return_high !== undefined
      ? userInputs.desired_return_high
      : (baseDiscountRate - 0.02);
    
    // Log the raw values to debug
    console.log(`[DCF] Raw user inputs - desired_return_low: ${userInputs.desired_return_low}, desired_return_medium: ${userInputs.desired_return_medium}, desired_return_high: ${userInputs.desired_return_high}`);
    console.log(`[DCF] Discount rates - Calculated base: ${(baseDiscountRate*100).toFixed(2)}%, Bear: ${(bearDiscountRate*100).toFixed(2)}%, Base: ${(baseDiscountRateAdjusted*100).toFixed(2)}%, Bull: ${(bullDiscountRate*100).toFixed(2)}%`);
    console.log(`[DCF] Bear discount rate raw value: ${bearDiscountRate}, as percentage: ${(bearDiscountRate*100).toFixed(2)}%`);
    
    const results = DCFValuationService.calculateDCF({
      // From fetched metrics (source of truth for financial data)
      current_fcf: metrics.current_fcf,
      current_revenue: metrics.current_revenue,
      current_net_income: metrics.current_net_income,
      shares_outstanding: metrics.shares_outstanding,
      current_price: metrics.current_price,
      calculated_discount_rate: baseDiscountRate, // Pass calculated rate for reference
      beta: metrics.beta, // Pass beta for reference
      current_dividend_per_share: metrics.current_dividend_per_share,
      buyback_rate: metrics.buyback_rate,
      // User inputs - growth rates
      revenue_growth_low: userInputs.revenue_growth_low,
      revenue_growth_medium: userInputs.revenue_growth_medium,
      revenue_growth_high: userInputs.revenue_growth_high,
      // User inputs - margins (optional)
      profit_margin_low: userInputs.profit_margin_low,
      profit_margin_medium: userInputs.profit_margin_medium,
      profit_margin_high: userInputs.profit_margin_high,
      fcf_margin_low: userInputs.fcf_margin_low,
      fcf_margin_medium: userInputs.fcf_margin_medium,
      fcf_margin_high: userInputs.fcf_margin_high,
      // User inputs - multiples
      pe_low: userInputs.pe_low,
      pe_medium: userInputs.pe_medium,
      pe_high: userInputs.pe_high,
      pfcf_low: userInputs.pfcf_low,
      pfcf_medium: userInputs.pfcf_medium,
      pfcf_high: userInputs.pfcf_high,
      // Discount rates - use calculated defaults if user doesn't provide
      desired_return_low: bearDiscountRate,
      desired_return_medium: baseDiscountRateAdjusted,
      desired_return_high: bullDiscountRate,
      // Projection period
      projection_years: userInputs.projection_years || 10
    });

    // Engine runs in the symbol's trading currency; convert per-share/
    // dollar outputs to the user's display currency for presentation.
    const displayCurrency = await resolveDisplayCurrency(req.user.id);
    const tradingCurrency = String(metrics.trading_currency || 'USD').toUpperCase();
    let outRate = 1;
    if (tradingCurrency !== displayCurrency) {
      const rateMap = await getRatesToDisplay([tradingCurrency], displayCurrency);
      if (rateMap[tradingCurrency]) {
        outRate = rateMap[tradingCurrency];
        scaleMoneyFields(results, outRate, DCF_RESULT_MONEY_KEYS);
        for (const key of ['projection_low', 'projection_medium', 'projection_high']) {
          DCFValuationService.scaleProjection(results[key], outRate);
        }
        if (results.inputs) {
          scaleMoneyFields(results.inputs, outRate, DCF_INPUT_MONEY_KEYS);
        }
      }
    }

    res.json({
      symbol: symbol.toUpperCase(),
      currency: outRate !== 1 ? displayCurrency : tradingCurrency,
      trading_currency: tradingCurrency,
      reporting_currency: metrics.reporting_currency || null,
      ...results
    });
  } catch (error) {
    console.error('[INVESTMENTS] DCF calculation error:', error);
    res.status(500).json({ error: error.message || 'Failed to calculate DCF' });
  }
};

/**
 * Save a valuation
 * POST /api/investments/valuations
 */
const saveValuation = async (req, res) => {
  try {
    const valuation = await DCFValuationService.saveValuation(req.user.id, req.body);

    res.status(201).json(valuation);
  } catch (error) {
    console.error('[INVESTMENTS] Save valuation error:', error);
    res.status(500).json({ error: error.message || 'Failed to save valuation' });
  }
};

/**
 * Get valuations for user
 * GET /api/investments/valuations
 * GET /api/investments/valuations?symbol=AAPL
 */
const getValuations = async (req, res) => {
  try {
    const { symbol } = req.query;

    const valuations = await DCFValuationService.getValuations(req.user.id, symbol);

    res.json(valuations);
  } catch (error) {
    console.error('[INVESTMENTS] Get valuations error:', error);
    res.status(500).json({ error: error.message || 'Failed to get valuations' });
  }
};

/**
 * Get a specific valuation
 * GET /api/investments/valuations/:id
 */
const getValuation = async (req, res) => {
  try {
    const valuation = await DCFValuationService.getValuation(req.user.id, req.params.id);

    if (!valuation) {
      return res.status(404).json({ error: 'Valuation not found' });
    }

    res.json(valuation);
  } catch (error) {
    console.error('[INVESTMENTS] Get valuation error:', error);
    res.status(500).json({ error: error.message || 'Failed to get valuation' });
  }
};

/**
 * Delete a valuation
 * DELETE /api/investments/valuations/:id
 */
const deleteValuation = async (req, res) => {
  try {
    const deleted = await DCFValuationService.deleteValuation(req.user.id, req.params.id);

    if (!deleted) {
      return res.status(404).json({ error: 'Valuation not found' });
    }

    res.json({ success: true, message: 'Valuation deleted' });
  } catch (error) {
    console.error('[INVESTMENTS] Delete valuation error:', error);
    res.status(500).json({ error: error.message || 'Failed to delete valuation' });
  }
};

// ========================================
// HELPERS
// ========================================

/**
 * Record a search in history
 */
const recordSearch = async (userId, symbol, companyName) => {
  try {
    // The web analyzer loads both the analysis and the DCF metrics for one
    // search, so a repeat within a few minutes refreshes the latest row
    // instead of adding another. New rows keep the symbol's favorite flag.
    const query = `
      WITH refreshed AS (
        UPDATE screener_searches
        SET searched_at = CURRENT_TIMESTAMP,
            company_name = COALESCE($3, company_name)
        WHERE id = (
          SELECT id FROM screener_searches
          WHERE user_id = $1 AND symbol = $2
            AND searched_at > CURRENT_TIMESTAMP - INTERVAL '5 minutes'
          ORDER BY searched_at DESC
          LIMIT 1
        )
        RETURNING id
      )
      INSERT INTO screener_searches (user_id, symbol, company_name, is_favorite)
      SELECT $1, $2, $3, COALESCE(
        (SELECT bool_or(is_favorite) FROM screener_searches WHERE user_id = $1 AND symbol = $2),
        false
      )
      WHERE NOT EXISTS (SELECT 1 FROM refreshed)
    `;

    await db.query(query, [userId, symbol.toUpperCase(), companyName || null]);
  } catch (error) {
    // Non-critical, just log
    console.warn('[INVESTMENTS] Failed to record search:', error.message);
  }
};

module.exports = {
  // Analysis
  analyzeStock,
  refreshAnalysis,

  // Fundamental data
  getFinancials,
  getStatement,
  getFilings,
  getMetrics,
  getProfile,

  // Holdings
  getHoldings,
  getHolding,
  createHolding,
  updateHolding,
  deleteHolding,

  // Lots
  getLots,
  addLot,
  deleteLot,

  // Dividends
  getDividends,
  recordDividend,
  getPositionTheses,
  savePositionThesis,
  checkPositionThesis,

  // Income analytics
  getInvestmentIncome,

  // Portfolio
  getPortfolioOverview,
  getPortfolioPositions,
  getPortfolioDiversification,
  getPortfolioPerformance,
  getPortfolioRebalance,
  getPortfolioAlerts,
  backfillPortfolioSnapshots,
  getPortfolioPreferences,
  updatePortfolioPreferences,
  getDcaReminder,
  updateDcaReminder,
  completeDcaReminder,
  deleteDcaReminder,
  setPortfolioTarget,
  getPortfolioSummary,
  refreshPrices,

  // Retirement planner
  getRetirementPlan,
  calculateRetirementPlan,
  saveRetirementPlan,
  deleteRetirementPlan,

  // Screener
  getScreenerDiscover,
  getAffordabilityTransactions,
  setAffordabilityTransactionCategory,
  setAffordabilityAccount,
  refreshAffordability,
  getSearchHistory,
  toggleFavorite,
  compareStocks,

  // Chart
  getChartData,

  // DCF Valuation
  getDCFMetrics,
  calculateDCF,
  saveValuation,
  getValuations,
  getValuation,
  deleteValuation
};
