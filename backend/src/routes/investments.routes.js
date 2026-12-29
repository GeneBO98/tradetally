/**
 * Investment Planning Routes
 * 8 Pillars analysis, portfolio holdings, and investment screener
 * All routes require Pro tier
 */

const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { requiresTier } = require('../middleware/tierAuth');
const investmentsController = require('../controllers/investments.controller');
const { validate, schemas } = require('../middleware/validation');

// All investment routes require authentication and Pro tier
router.use(authenticate);
router.use(requiresTier('pro'));

// Saved holdings and valuations have UUID ids. Anything else, such as the
// "trade-SYMBOL" ids the holdings list gives open trades, cannot match a row and
// would otherwise reach Postgres and come back as a 500.
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
router.param('id', (req, res, next, id) => {
  if (UUID_PATTERN.test(id)) return next();
  const name = req.path.startsWith('/valuations/') ? 'Valuation' : 'Holding';
  return res.status(404).json({ error: `${name} not found` });
});

// ========================================
// 8 PILLARS ANALYSIS
// ========================================

/**
 * @route GET /api/investments/analyze/:symbol
 * @desc Analyze a stock using 8 Pillars methodology
 * @access Pro
 */
router.get('/analyze/:symbol', investmentsController.analyzeStock);

/**
 * @route POST /api/investments/analyze/:symbol/refresh
 * @desc Force refresh analysis for a stock
 * @access Pro
 */
router.post('/analyze/:symbol/refresh', investmentsController.refreshAnalysis);

// ========================================
// FUNDAMENTAL DATA
// ========================================

/**
 * @route GET /api/investments/financials/:symbol
 * @desc Get financial statements for a stock
 * @access Pro
 */
router.get('/financials/:symbol', investmentsController.getFinancials);

/**
 * @route GET /api/investments/statements/:symbol/:type
 * @desc Get a specific financial statement (balance-sheet, income-statement, cash-flow)
 * @query frequency - 'annual' or 'quarterly' (default: annual)
 * @query years - Number of years of data (default: 5)
 * @access Pro
 */
router.get('/statements/:symbol/:type', investmentsController.getStatement);

/**
 * @route GET /api/investments/filings/:symbol
 * @desc Get SEC filings (10-K, 10-Q) for a stock with links to SEC EDGAR
 * @query limit - Maximum number of filings to return (default: 20)
 * @access Pro
 */
router.get('/filings/:symbol', investmentsController.getFilings);

/**
 * @route GET /api/investments/metrics/:symbol
 * @desc Get key metrics for a stock
 * @access Pro
 */
router.get('/metrics/:symbol', investmentsController.getMetrics);

/**
 * @route GET /api/investments/profile/:symbol
 * @desc Get company profile
 * @access Pro
 */
router.get('/profile/:symbol', investmentsController.getProfile);

// ========================================
// HOLDINGS
// ========================================

/**
 * @route GET /api/investments/holdings
 * @desc Get all holdings for user
 * @access Pro
 */
router.get('/holdings', investmentsController.getHoldings);

/**
 * @route POST /api/investments/holdings
 * @desc Create a new holding
 * @access Pro
 */
router.post('/holdings', validate(schemas.investmentHoldingCreate), investmentsController.createHolding);

/**
 * @route GET /api/investments/holdings/:id
 * @desc Get a single holding
 * @access Pro
 */
router.get('/holdings/:id', investmentsController.getHolding);

/**
 * @route PUT /api/investments/holdings/:id
 * @desc Update a holding
 * @access Pro
 */
router.put('/holdings/:id', validate(schemas.investmentHoldingUpdate), investmentsController.updateHolding);

/**
 * @route DELETE /api/investments/holdings/:id
 * @desc Delete a holding
 * @access Pro
 */
router.delete('/holdings/:id', investmentsController.deleteHolding);

// ========================================
// LOTS
// ========================================

/**
 * @route GET /api/investments/holdings/:id/lots
 * @desc Get lots for a holding
 * @access Pro
 */
router.get('/holdings/:id/lots', investmentsController.getLots);

/**
 * @route POST /api/investments/holdings/:id/lots
 * @desc Add a lot to a holding
 * @access Pro
 */
router.post('/holdings/:id/lots', validate(schemas.investmentLotCreate), investmentsController.addLot);

/**
 * @route DELETE /api/investments/lots/:lotId
 * @desc Delete a lot
 * @access Pro
 */
router.delete('/lots/:lotId', investmentsController.deleteLot);

// ========================================
// DIVIDENDS
// ========================================

/**
 * @route GET /api/investments/holdings/:id/dividends
 * @desc Get dividend history for a holding
 * @access Pro
 */
router.get('/holdings/:id/dividends', investmentsController.getDividends);

/**
 * @route POST /api/investments/holdings/:id/dividends
 * @desc Record a dividend
 * @access Pro
 */
router.post('/holdings/:id/dividends', validate(schemas.investmentDividendCreate), investmentsController.recordDividend);

// ========================================
// INCOME ANALYTICS
// ========================================

/**
 * @route GET /api/investments/income
 * @desc Get dividend/interest/fee income aggregated from Plaid investment activity
 * @query startDate, endDate - Optional ISO date range
 * @access Pro
 */
router.get('/income', investmentsController.getInvestmentIncome);

// ========================================
// PORTFOLIO
// ========================================

/**
 * @route GET /api/investments/portfolio/overview
 * @desc Get portfolio overview
 * @access Pro
 */
router.get('/portfolio/overview', investmentsController.getPortfolioOverview);

/**
 * @route GET /api/investments/portfolio/positions
 * @desc Get account-aware portfolio positions
 * @access Pro
 */
router.get('/portfolio/positions', investmentsController.getPortfolioPositions);

/**
 * @route GET /api/investments/portfolio/diversification
 * @desc Get sector weights, sector P/E ratios and diversification ideas
 * @access Pro
 */
router.get('/portfolio/diversification', investmentsController.getPortfolioDiversification);

/**
 * @route GET /api/investments/portfolio/performance
 * @desc Get portfolio performance versus benchmark
 * @access Pro
 */
router.get('/portfolio/performance', investmentsController.getPortfolioPerformance);

/**
 * @route GET /api/investments/portfolio/rebalance
 * @desc Get advisory rebalance plan
 * @access Pro
 */
router.get('/portfolio/rebalance', investmentsController.getPortfolioRebalance);

/**
 * @route GET /api/investments/portfolio/alerts
 * @desc Get current portfolio alert state and recent portfolio alerts
 * @access Pro
 */
router.get('/portfolio/alerts', investmentsController.getPortfolioAlerts);

/**
 * @route POST /api/investments/portfolio/snapshots/backfill
 * @desc Backfill portfolio snapshots for current user
 * @access Pro
 */
router.post('/portfolio/snapshots/backfill', investmentsController.backfillPortfolioSnapshots);

/**
 * @route GET /api/investments/portfolio/preferences
 * @desc Get portfolio preferences
 * @access Pro
 */
router.get('/portfolio/preferences', investmentsController.getPortfolioPreferences);

/**
 * @route PUT /api/investments/portfolio/preferences
 * @desc Update portfolio preferences
 * @access Pro
 */
router.put('/portfolio/preferences', investmentsController.updatePortfolioPreferences);

/**
 * @route GET /api/investments/portfolio/dca-reminder
 * @desc Get recurring dollar-cost averaging reminder
 * @access Pro
 */
router.get('/portfolio/dca-reminder', investmentsController.getDcaReminder);

/**
 * @route PUT /api/investments/portfolio/dca-reminder
 * @desc Create or update recurring dollar-cost averaging reminder
 * @access Pro
 */
router.put('/portfolio/dca-reminder', investmentsController.updateDcaReminder);

/**
 * @route POST /api/investments/portfolio/dca-reminder/complete
 * @desc Mark current DCA reminder completed and advance next due date
 * @access Pro
 */
router.post('/portfolio/dca-reminder/complete', investmentsController.completeDcaReminder);

/**
 * @route DELETE /api/investments/portfolio/dca-reminder
 * @desc Delete recurring dollar-cost averaging reminder
 * @access Pro
 */
router.delete('/portfolio/dca-reminder', investmentsController.deleteDcaReminder);

/**
 * @route PUT /api/investments/portfolio/targets
 * @desc Set or clear the target allocation % for a symbol (any position)
 * @access Pro
 */
router.put('/portfolio/targets', investmentsController.setPortfolioTarget);

/**
 * @route GET /api/investments/portfolio/theses
 * @desc Why the user bought each position, with the latest AI check of it
 * @access Pro
 */
router.get('/portfolio/theses', investmentsController.getPositionTheses);

/**
 * @route PUT /api/investments/portfolio/theses
 * @desc Save, change or clear why an open position was bought
 * @access Pro
 */
router.put('/portfolio/theses', validate(schemas.positionThesisSave), investmentsController.savePositionThesis);

/**
 * @route POST /api/investments/portfolio/theses/check
 * @desc Check a saved reason against recent news and fundamentals with AI
 * @access Pro
 */
router.post('/portfolio/theses/check', validate(schemas.positionThesisCheck), investmentsController.checkPositionThesis);

/**
 * @route GET /api/investments/portfolio/summary
 * @desc Get portfolio summary
 * @access Pro
 */
router.get('/portfolio/summary', investmentsController.getPortfolioSummary);

/**
 * @route POST /api/investments/portfolio/refresh
 * @desc Refresh all holding prices
 * @access Pro
 */
router.post('/portfolio/refresh', investmentsController.refreshPrices);

// ========================================
// RETIREMENT PLANNER
// ========================================

/**
 * @route GET /api/investments/retirement
 * @desc Get the saved retirement plan and a current projection
 * @access Pro
 */
router.get('/retirement', investmentsController.getRetirementPlan);

/**
 * @route POST /api/investments/retirement/calculate
 * @desc Calculate an unsaved retirement plan preview
 * @access Pro
 */
router.post(
  '/retirement/calculate',
  validate(schemas.retirementPlan),
  investmentsController.calculateRetirementPlan
);

/**
 * @route PUT /api/investments/retirement
 * @desc Upsert the user's single saved retirement plan
 * @access Pro
 */
router.put(
  '/retirement',
  validate(schemas.retirementPlan),
  investmentsController.saveRetirementPlan
);

/**
 * @route DELETE /api/investments/retirement
 * @desc Reset the saved retirement plan
 * @access Pro
 */
router.delete('/retirement', investmentsController.deleteRetirementPlan);

/**
 * @route GET /api/investments/retirement/affordability/transactions
 * @desc Largest Plaid bank transactions in the affordability window with categories
 * @access Pro
 */
router.get(
  '/retirement/affordability/transactions',
  investmentsController.getAffordabilityTransactions
);

/**
 * @route PUT /api/investments/retirement/affordability/transactions/:transactionId
 * @desc Override a transaction's cash-flow category
 * @access Pro
 */
router.put(
  '/retirement/affordability/transactions/:transactionId',
  validate(schemas.retirementCashflowCategory),
  investmentsController.setAffordabilityTransactionCategory
);

/**
 * @route PUT /api/investments/retirement/affordability/accounts/:plaidAccountId
 * @desc Count a linked savings or CD account as retirement savings
 * @access Pro
 */
router.put(
  '/retirement/affordability/accounts/:plaidAccountId',
  validate(schemas.retirementAffordabilityAccount),
  investmentsController.setAffordabilityAccount
);

/**
 * @route POST /api/investments/retirement/affordability/refresh
 * @desc Rebuild the cash-flow summary and rerun classification
 * @access Pro
 */
router.post('/retirement/affordability/refresh', investmentsController.refreshAffordability);

// ========================================
// SCREENER
// ========================================

/**
 * @route GET /api/investments/screener/history
 * @desc Get search history
 * @access Pro
 */
/**
 * @route GET /api/investments/screener/discover
 * @desc Starter lists for the screener landing state (lowest P/E among
 *       strong-pillar stocks, most pillars passed, upcoming earnings)
 * @query limit - rows per list (default 8, max 25)
 * @access Pro
 */
router.get('/screener/discover', investmentsController.getScreenerDiscover);

router.get('/screener/history', investmentsController.getSearchHistory);

/**
 * @route POST /api/investments/screener/favorite
 * @desc Toggle favorite status
 * @access Pro
 */
router.post('/screener/favorite', validate(schemas.investmentFavoriteToggle), investmentsController.toggleFavorite);

/**
 * @route POST /api/investments/compare
 * @desc Compare multiple stocks (2-3)
 * @access Pro
 */
router.post('/compare', validate(schemas.investmentCompare), investmentsController.compareStocks);

// ========================================
// CHART DATA
// ========================================

/**
 * @route GET /api/investments/chart/:symbol
 * @desc Get stock chart data with period selection
 * @query period - 1D, 1W, 1M, 3M, 6M, 1Y, 5Y (default: 1Y)
 * @access Pro
 */
router.get('/chart/:symbol', investmentsController.getChartData);

// ========================================
// DCF VALUATION
// ========================================

/**
 * @route GET /api/investments/dcf/:symbol
 * @desc Get historical metrics for DCF valuation
 * @access Pro
 */
router.get('/dcf/:symbol', investmentsController.getDCFMetrics);

/**
 * @route POST /api/investments/dcf/:symbol/calculate
 * @desc Calculate DCF fair values with user estimates
 * @access Pro
 */
router.post('/dcf/:symbol/calculate', validate(schemas.investmentDcfCalculate), investmentsController.calculateDCF);

/**
 * @route POST /api/investments/valuations
 * @desc Save a valuation
 * @access Pro
 */
router.post('/valuations', investmentsController.saveValuation);

/**
 * @route GET /api/investments/valuations
 * @desc Get all valuations for user
 * @query symbol - Optional symbol filter
 * @access Pro
 */
router.get('/valuations', investmentsController.getValuations);

/**
 * @route GET /api/investments/valuations/:id
 * @desc Get a specific valuation
 * @access Pro
 */
router.get('/valuations/:id', investmentsController.getValuation);

/**
 * @route DELETE /api/investments/valuations/:id
 * @desc Delete a valuation
 * @access Pro
 */
router.delete('/valuations/:id', investmentsController.deleteValuation);

module.exports = router;
