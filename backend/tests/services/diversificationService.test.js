jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({ isCryptoSymbol: symbol => symbol === 'BTC' }));
jest.mock('../../src/utils/symbolCategories', () => ({ getSymbolCategories: jest.fn() }));
jest.mock('../../src/services/portfolioService', () => ({ getPositions: jest.fn() }));
jest.mock('../../src/services/marketRiskService', () => ({ getIndicators: jest.fn() }));
jest.mock('../../src/services/sectorValuationService', () => ({ getValuations: jest.fn() }));

const db = require('../../src/config/database');
const symbolCategories = require('../../src/utils/symbolCategories');
const PortfolioService = require('../../src/services/portfolioService');
const marketRisk = require('../../src/services/marketRiskService');
const sectorValuations = require('../../src/services/sectorValuationService');
const service = require('../../src/services/diversificationService');
const { toGicsSector } = require('../../src/utils/gicsSectors');

const pe = { 'Communication Services': 15.23, 'Consumer Discretionary': 23.76, 'Consumer Staples': 20.97, Energy: 10.92,
  Financials: 15.39, 'Health Care': 21.38, Industrials: 24.18, 'Information Technology': 18.87, Materials: 16.44,
  'Real Estate': 35.44, Utilities: 18.22 };
const valuations = {
  market: { forward_pe: 19.02, trailing_pe: 22.16, as_of: '2026-12-23' },
  weights: { 'Information Technology': 35.3, Financials: 12.27, 'Health Care': 10.25, 'Consumer Discretionary': 9.78,
    'Communication Services': 9.57, Industrials: 8.41, 'Consumer Staples': 5.1, Energy: 3.59, Utilities: 2.14,
    'Real Estate': 1.92, Materials: 1.68 },
  sectors: Object.fromEntries(Object.entries(pe).map(([sector, forward_pe]) => [sector, { forward_pe, trailing_pe: forward_pe + 3 }])),
  members: { 'Consumer Staples': ['WMT'], Financials: ['BRK.B'], 'Information Technology': ['MSFT'] }
};
const hold = (symbol, currentValue, extra = {}) =>
  ({ symbol, currentValue, totalCostBasis: currentValue, instrumentType: 'stock', holdingId: symbol, ...extra });
const analyze = (positions, { industries = {}, data = valuations, cape = null } = {}) =>
  service.analyze(positions, { valuations: data, industries: new Map(Object.entries(industries)), cape });
const weightOf = (result, sector) => result.sectors.find(item => item.sector === sector).weight_percent;

test('classifies by user choice, then S&P membership, then industry', () => {
  const result = analyze([
    hold('WMT', 100), hold('BRK-B', 100), hold('HIMS', 100), hold('UBER', 100, { sector: 'Technology' })
  ], { industries: { WMT: 'Retail', HIMS: 'Health Care', UBER: 'Road & Rail' } });
  expect(weightOf(result, 'Consumer Staples')).toBe(25);
  expect(weightOf(result, 'Financials')).toBe(25);
  expect(weightOf(result, 'Health Care')).toBe(25);
  expect(weightOf(result, 'Information Technology')).toBe(25);
  expect(weightOf(result, 'Consumer Discretionary')).toBe(0);
});

test('spreads an S&P 500 fund across sectors, so holding only the index is diversified', () => {
  const result = analyze([hold('VOO', 1000)]);
  expect(weightOf(result, 'Information Technology')).toBeCloseTo(35.3, 1);
  expect(result).toMatchObject({ status: 'ready', suggestions: [], concentration: { level: 'diversified', sectors_held: 11 } });
  expect(result.sectors[0].holdings[0].basis).toBe('index_fund');
  expect(analyze([hold('VTI', 1000)]).sectors[0].holdings[0].basis).toBe('index_fund_estimate');
});

test('suggests underweight sectors priced below the market first, largest gap first', () => {
  const result = analyze([hold('MSFT', 1000)]);
  expect(result.concentration).toMatchObject({ level: 'concentrated', top_sector: 'Information Technology', top_sector_percent: 100 });
  expect(result.suggestions.map(item => item.sector)).toEqual(['Financials', 'Communication Services', 'Energy']);
  expect(result.suggestions[0]).toMatchObject({ valuation: 'below', pe_vs_market_percent: -19, weight_percent: 0, benchmark_percent: 12.27 });
});

test('never suggests a sector already held at or above its index weight', () => {
  const result = analyze([hold('MSFT', 500), hold('BRK.B', 500)]);
  expect(result.suggestions.map(item => item.sector)).not.toContain('Financials');
});

test('skips a sector that is only slightly under its index weight', () => {
  const result = analyze([hold('MSFT', 920), hold('META', 80)], { industries: { META: 'Media' } });
  expect(result.suggestions.map(item => item.sector)).not.toContain('Communication Services');
});

test('crypto, currencies, contracts and bond funds do not hide suggestions for the stocks', () => {
  const result = analyze([hold('MSFT', 100), hold('BTCUSDT', 5000), hold('XAUUSD', 900), hold('SGOV', 900),
    hold('EURUSD', 50, { instrumentType: 'forex' }), hold('ES', 40, { instrumentType: 'future' })]);
  expect(result).toMatchObject({ status: 'ready', coverage_percent: 100 });
  expect(result.excluded.map(item => item.reason)).toEqual(['crypto', 'currency', 'non_stock_fund', 'currency', 'contract']);
  expect(analyze([hold('BTC', 10)]).status).toBe('no_stocks');
});

test('lists sectors chosen by the user so they can be changed', () => {
  expect(analyze([hold('UBER', 100, { sector: 'Technology' }), hold('MSFT', 100)]).overrides)
    .toEqual([{ symbol: 'UBER', holding_id: 'UBER', sector: 'Information Technology' }]);
});

test('real estate P/E is not treated as expensive', () => {
  expect(analyze([hold('MSFT', 1)]).sectors.find(item => item.sector === 'Real Estate').valuation).toBe('not_comparable');
});

test('withholds suggestions when most of the portfolio has no sector', () => {
  const result = analyze([hold('MSFT', 100), hold('QQQ', 900), hold('BTC', 50),
    hold('SPY', null, { hasOwnQuote: false, instrumentType: 'option', totalCostBasis: 10 })]);
  expect(result).toMatchObject({ status: 'low_coverage', suggestions: [], concentration: null });
  expect(result.excluded.map(item => [item.symbol, item.reason])).toEqual([['QQQ', 'no_sector'], ['BTC', 'crypto'], ['SPY', 'contract']]);
  expect(result.excluded[0]).not.toHaveProperty('amount');
});

test('a holding without a price lowers coverage instead of vanishing', () => {
  const result = analyze([hold('MSFT', 300), hold('WMT', null, { totalCostBasis: 100 })]);
  expect(result.coverage_percent).toBe(75);
  expect(result.excluded).toEqual([expect.objectContaining({ symbol: 'WMT', reason: 'unpriced', portfolio_percent: 25 })]);
});

test('still reports sector weights when valuation data is unavailable', () => {
  const result = analyze([hold('HIMS', 100), hold('VOO', 100)], { data: null, industries: { HIMS: 'Health Care' } });
  expect(result).toMatchObject({ status: 'no_benchmark', suggestions: [], market: { forward_pe: null } });
  expect(weightOf(result, 'Health Care')).toBe(100);
  expect(result.excluded).toEqual([expect.objectContaining({ symbol: 'VOO', reason: 'awaiting_data' })]);
  expect(analyze([]).status).toBe('empty');
});

test('passes the account filter on, reads the Shiller P/E and looks up unknown symbols once', async () => {
  PortfolioService.getPositions.mockResolvedValue([hold('NEWCO', 100)]);
  sectorValuations.getValuations.mockResolvedValue({ data: valuations, refreshing: false });
  marketRisk.getIndicators.mockResolvedValue({ indicators: [{ key: 'shiller_cape', value: 38.33, as_of: '2026-12-01' }] });
  db.query.mockResolvedValue({ rows: [] });
  let finish;
  symbolCategories.getSymbolCategories.mockReturnValue(new Promise(resolve => { finish = resolve; }));

  const first = await service.getDiversification('user-1', { accounts: 'IRA' });
  expect(PortfolioService.getPositions).toHaveBeenCalledWith('user-1', { accounts: 'IRA' });
  expect(first.shiller_pe).toEqual({ ratio: 38.33, as_of: '2026-12-01', long_run_average: 17 });
  expect(first.updating.symbols).toBe(1);

  finish(new Map());
  await new Promise(setImmediate);
  const second = await service.getDiversification('user-1');
  expect(second.updating.symbols).toBe(0);
  expect(symbolCategories.getSymbolCategories).toHaveBeenCalledTimes(1);
});

test('the page still loads when the market risk service fails', async () => {
  PortfolioService.getPositions.mockResolvedValue([]);
  sectorValuations.getValuations.mockResolvedValue({ data: null, refreshing: true });
  marketRisk.getIndicators.mockRejectedValue(new Error('down'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await service.getDiversification('user-1')).toMatchObject({ status: 'empty', shiller_pe: null });
});

test.each([
  ['Software - Infrastructure', 'Information Technology'], ['Software—Application', 'Information Technology'],
  ['Internet Content & Information', 'Communication Services'], ['Internet Retail', 'Consumer Discretionary'],
  ['Discount Stores', 'Consumer Staples'], ['Banks - Regional', 'Financials'], ['REIT - Industrial', 'Real Estate'],
  ['Oil & Gas Midstream', 'Energy'], ['Other Industrial Metals & Mining', 'Materials'], ['Drug Manufacturers - General', 'Health Care'],
  ['Medical Instruments & Supplies', 'Health Care'], ['Electronic Gaming & Multimedia', 'Communication Services'],
  ['Electrical Equipment & Parts', 'Industrials'], ['Building Materials', 'Materials'], ['Auto Manufacturers', 'Consumer Discretionary'],
  ['Railroads', 'Industrials'], ['Utilities - Regulated Electric', 'Utilities'], ['Insurance - Life', 'Financials'],
  ['Education & Training Services', 'Consumer Discretionary'], ['Household & Personal Products', 'Consumer Staples'],
  ['Farm & Heavy Construction Machinery', 'Industrials'], ['Residential Construction', 'Consumer Discretionary'],
  ['Integrated Freight & Logistics', 'Industrials'], ['Specialty Chemicals', 'Materials'], ['Real Estate Services', 'Real Estate'],
  ['N/A', null], ['', null], [null, null]
])('maps industry %s to %s', (industry, sector) => {
  expect(toGicsSector(industry)).toBe(sector);
});
