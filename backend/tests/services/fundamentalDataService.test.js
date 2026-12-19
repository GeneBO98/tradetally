const FundamentalDataService = require('../../src/services/fundamentalDataService');

describe('FundamentalDataService aggregates', () => {
  let originalGetFinancials;

  beforeEach(() => {
    originalGetFinancials = FundamentalDataService.getFinancials;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    FundamentalDataService.getFinancials = originalGetFinancials;
    console.log.mockRestore();
    console.warn.mockRestore();
  });

  test('annualData keeps revenue and freeCashFlow for downstream 8 Pillars calculations', async () => {
    FundamentalDataService.getFinancials = jest.fn().mockResolvedValue([
      {
        fiscalYear: 2025,
        revenue: 200,
        netIncome: 50,
        freeCashFlow: 40,
        operatingIncome: 60,
        totalEquity: 100,
        totalDebt: 20,
        cashAndEquivalents: 10,
        sharesOutstanding: 10
      },
      {
        fiscalYear: 2024,
        revenue: 100,
        netIncome: 25,
        freeCashFlow: 20,
        operatingIncome: 30,
        totalEquity: 90,
        totalDebt: 20,
        cashAndEquivalents: 10,
        sharesOutstanding: 10
      }
    ]);

    const aggregates = await FundamentalDataService.getFiveYearAggregates('AAPL');

    expect(aggregates.annualData[0]).toMatchObject({
      fiscalYear: 2025,
      revenue: 200,
      netIncome: 50,
      freeCashFlow: 40
    });
    expect(aggregates.annualData[1]).toMatchObject({
      fiscalYear: 2024,
      revenue: 100,
      netIncome: 25,
      freeCashFlow: 20
    });
  });
});

describe('financial statement arithmetic', () => {
  afterEach(() => jest.restoreAllMocks());

  test('cache distinguishes zero earnings, taxes and debt from missing values', () => {
    const period = FundamentalDataService.rowToFinancialData({
      net_income: '0', total_debt: 0, dividends_paid: '0.00', revenue: null,
      raw_data: { incomeTaxExpense: 0, accountsPayable: 0, eps: 0 }
    });
    expect(period).toMatchObject({ netIncome: 0, totalDebt: 0, dividendsPaid: 0, revenue: null,
      incomeTaxExpense: 0, accountsPayable: 0, eps: 0 });
  });

  test.each([['-20', 80], ['20', 80], ['0', 100], [null, null]])('reported capex %s', (value, expected) => {
    const [period] = FundamentalDataService.convertReportedToStandard([{ year: 2025, form: '10-K',
      report: { cf: [{ concept: 'OperatingCashFlow', value: '100' }, { concept: 'CapitalExpenditures', value }],
        bs: [{ concept: 'LongTermDebtNoncurrent', value: '0' }, { concept: 'ShortTermDebt', value: 0 }] }
    }]);
    expect(period.freeCashFlow).toBe(expected);
    expect(period.totalDebt).toBe(0);
    expect(period.capitalExpenditures).toBe(value === null ? null : Math.abs(value));
  });

  test('latest five periods add numerically, retaining both explicit and computed zero EPS', async () => {
    jest.spyOn(FundamentalDataService, 'getFinancials').mockResolvedValue(
      [1, 2, 3, 4, 5, 6].map(n => ({ year: 2020 + n, revenue: String(n * 10), totalDebt: '2',
        netIncome: n === 5 ? 0 : '10', eps: n === 6 ? 0 : null, sharesOutstanding: 10 })));
    const result = await FundamentalDataService.getFiveYearAggregates('TEST');
    expect(result.fiveYearTotals).toMatchObject({ netIncome: 40, revenue: 200 });
    expect(result.yearsSpan).toBe(5);
    expect(result.prior.fiscalYear).toBe(2021);
    expect(result.averages.freeCashFlow).toBeNull();
    expect(result.averages).toMatchObject({ debt: 2, revenue: 40 });
    expect(result.annualData.map(p => p.eps)).toEqual([0, 0, 1, 1, 1, 1]);
  });
});

test.each(['NetIncomeLossAvailableToCommonStockholdersBasic', 'NetIncomeLoss'])('infer shares from %s and negative EPS', concept => {
  const [period] = FundamentalDataService.convertReportedToStandard([{ year: 2025, form: '10-K', report: {
    ic: [{ concept, value: -4000000 }, { concept: 'EarningsPerShareBasic', value: -2 }]
  } }]);
  expect(period.sharesOutstanding).toBe(2000000);
});

test('year-end quotes ignore closer prices after December 31 and stale caches refresh', async () => {
  const feed = require('../../src/utils/finnhub');
  const db = require('../../src/config/database');
  jest.spyOn(feed, 'getStockCandles').mockResolvedValue([
    { time: Date.UTC(2025, 11, 28) / 1000, close: '100' }, { time: Date.UTC(2026, 0, 1) / 1000, close: 200 }
  ]);
  jest.spyOn(db, 'query').mockResolvedValue({ rows: [{ last_fetch: new Date(Date.now() - 25 * 3600000) }] });
  try {
    expect(await FundamentalDataService.getYearEndPrices('ABC', [2024, 2025])).toEqual({ 2025: 100 });
    expect(await FundamentalDataService.needsRefresh('ABC')).toBe(true);
  } finally {
    jest.restoreAllMocks();
  }
});
