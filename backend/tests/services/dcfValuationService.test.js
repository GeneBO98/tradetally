const DCFValuationService = require('../../src/services/dcfValuationService');
const FundamentalDataService = require('../../src/services/fundamentalDataService');

describe('DCFValuationService calculation rules', () => {
  let logSpy;
  let warnSpy;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  const baseParams = {
    current_revenue: 1_000,
    current_net_income: 100,
    current_fcf: 120,
    shares_outstanding: 100,
    current_price: 10,
    calculated_discount_rate: 0.10,
    revenue_growth_low: 0.05,
    revenue_growth_medium: 0.05,
    revenue_growth_high: 0.05,
    profit_margin_low: null,
    profit_margin_medium: null,
    profit_margin_high: null,
    fcf_margin_low: null,
    fcf_margin_medium: null,
    fcf_margin_high: null,
    pe_low: 15,
    pe_medium: 15,
    pe_high: 15,
    pfcf_low: 15,
    pfcf_medium: 15,
    pfcf_high: 15,
    desired_return_low: 0.15,
    desired_return_medium: 0.12,
    desired_return_high: 0.10,
    projection_years: 5
  };

  test('higher discount rates lower fair value when other assumptions match', () => {
    const result = DCFValuationService.calculateDCF(baseParams);

    expect(result.fair_value_low).toBeLessThan(result.fair_value_medium);
    expect(result.fair_value_medium).toBeLessThan(result.fair_value_high);
  });

  test('current price return uses only the cash flows of the methods behind the fair value', () => {
    // P/FCF is left blank, so the fair value rests on earnings alone and the
    // return must not average in free cash flow.
    const pfcfBlank = { ...baseParams, pfcf_low: null, pfcf_medium: null, pfcf_high: null };
    const modest = DCFValuationService.calculateDCF({ ...pfcfBlank, current_fcf: 120 });
    const rich = DCFValuationService.calculateDCF({ ...pfcfBlank, current_fcf: 600 });

    expect(rich.fair_value_medium).toBeCloseTo(modest.fair_value_medium, 10);
    expect(rich.current_price_return_medium).toBeCloseTo(modest.current_price_return_medium, 10);
    // Discounting at the implied return gives back the current price.
    const atReturn = DCFValuationService.calculateDCF({
      ...pfcfBlank, current_price: modest.fair_value_medium
    });
    expect(atReturn.current_price_return_medium).toBeCloseTo(0.12, 6);
  });

  test('a method that is missing in one scenario is left out of every return', () => {
    const params = { ...baseParams, pfcf_low: null };
    const modest = DCFValuationService.calculateDCF({ ...params, current_fcf: 120 });
    const rich = DCFValuationService.calculateDCF({ ...params, current_fcf: 600 });

    for (const key of ['low', 'medium', 'high']) {
      expect(rich[`current_price_return_${key}`]).toBeCloseTo(modest[`current_price_return_${key}`], 10);
    }
  });

  test.each([
    ['both methods', {}],
    ['P/FCF left blank', { pfcf_low: null, pfcf_medium: null, pfcf_high: null }],
    ['a method missing in one scenario', { pfcf_low: null }],
    ['no method shared by every scenario', { pfcf_low: null, pe_medium: null }],
    ['margins entered and shrinking revenue', {
      profit_margin_low: 0.08, profit_margin_medium: 0.12, profit_margin_high: 0.2,
      fcf_margin_low: 0.05, fcf_margin_medium: 0.1, fcf_margin_high: 0.15,
      revenue_growth_low: -0.05
    }],
    ['growth equal to the discount rate', { revenue_growth_medium: 0.12 }],
    ['growth left blank', { revenue_growth_medium: null }],
    ['a zero and a negative return', { desired_return_medium: 0, desired_return_high: -0.05 }],
    ['a single year', { projection_years: 1 }]
  ])('yearly projection adds up to the fair value: %s', (_name, overrides) => {
    const params = { ...baseParams, ...overrides };
    const result = DCFValuationService.calculateDCF(params);

    for (const key of ['low', 'medium', 'high']) {
      const projection = result[`projection_${key}`];
      const streamValue = projection.years.reduce((sum, item) => sum + item.present_value, 0);

      expect(projection.years).toHaveLength(params.projection_years);
      expect(projection.growth_rate).toBe(params[`revenue_growth_${key}`] ?? 0);
      expect(projection.cash_flow_present_value).toBeCloseTo(streamValue, 10);
      expect(streamValue + projection.terminal_present_value).toBeCloseTo(result[`fair_value_${key}`], 8);
      expect(projection.terminal_price).toBeCloseTo(result[`future_price_${key}`], 8);
    }
  });

  test('a scenario without a valid method has no projection', () => {
    const result = DCFValuationService.calculateDCF({ ...baseParams, pe_low: null, pfcf_low: null });

    expect(result.fair_value_low).toBeNull();
    expect(result.projection_low).toBeNull();
    expect(result.projection_medium).not.toBeNull();
  });

  test('converting a projection scales every amount but not the rate', () => {
    const result = DCFValuationService.calculateDCF(baseParams);
    const original = JSON.parse(JSON.stringify(result.projection_medium));
    const scaled = DCFValuationService.scaleProjection(result.projection_medium, 0.9);

    expect(scaled.discount_rate).toBe(original.discount_rate);
    expect(scaled.base_cash_flow).toBeCloseTo(original.base_cash_flow * 0.9, 10);
    expect(scaled.years[4].cash_flow).toBeCloseTo(original.years[4].cash_flow * 0.9, 10);
    expect(scaled.cash_flow_present_value + scaled.terminal_present_value)
      .toBeCloseTo(result.fair_value_medium * 0.9, 8);
    expect(DCFValuationService.scaleProjection(null, 0.9)).toBeNull();
  });

  test('current price return is an output based on projected future price', () => {
    const result = DCFValuationService.calculateDCF({
      ...baseParams,
      revenue_growth_low: 0.02,
      revenue_growth_medium: 0.05,
      revenue_growth_high: 0.10,
      pe_low: 12,
      pe_medium: 15,
      pe_high: 20,
      pfcf_low: 12,
      pfcf_medium: 15,
      pfcf_high: 20,
      desired_return_low: 0.12,
      desired_return_medium: 0.12,
      desired_return_high: 0.12
    });

    expect(result.future_price_low).toBeGreaterThan(0);
    expect(result.current_price_return_low).toBeGreaterThan(0);
    expect(result.current_price_return_medium).toBeGreaterThan(result.current_price_return_low);
    expect(result.current_price_return_high).toBeGreaterThan(result.current_price_return_medium);
  });

  test('historical ROIC uses average invested capital with accounts payable and reported tax rate', () => {
    const roic = DCFValuationService.calculateROIC([
      {
        fiscalYear: 2025,
        operatingIncome: 100,
        incomeBeforeTax: 80,
        incomeTaxExpense: 16,
        totalEquity: 50,
        totalDebt: 50,
        accountsPayable: 25
      },
      {
        fiscalYear: 2024,
        operatingIncome: 90,
        incomeBeforeTax: 70,
        incomeTaxExpense: 14,
        totalEquity: 70,
        totalDebt: 50,
        accountsPayable: 30
      }
    ], 1);

    expect(roic).toBeCloseTo(80 / 137.5, 5);
  });

  test('resolves shares outstanding from latest financials when profile shares are missing', () => {
    expect(DCFValuationService.resolveSharesOutstanding(null, {
      sharesOutstanding: 210_000_000,
      sharesBasic: 205_000_000,
      sharesDiluted: 215_000_000
    })).toBe(210_000_000);

    expect(DCFValuationService.resolveSharesOutstanding(null, {
      sharesBasic: 205_000_000,
      sharesDiluted: 215_000_000
    })).toBe(205_000_000);

    expect(DCFValuationService.resolveSharesOutstanding(220_000_000, {
      sharesOutstanding: 210_000_000
    })).toBe(220_000_000);
  });

  test('profit margin assumptions affect earnings-based fair value', () => {
    const lowMargin = DCFValuationService.calculateDCFTraditional({
      revenue: 1_000,
      netIncome: 100,
      fcf: null,
      revenueGrowth: 0.05,
      profitMargin: 0.10,
      fcfMargin: null,
      peMultiple: 15,
      pfcfMultiple: null,
      discountRate: 0.10,
      years: 5,
      shares: 100
    });

    const highMargin = DCFValuationService.calculateDCFTraditional({
      revenue: 1_000,
      netIncome: 100,
      fcf: null,
      revenueGrowth: 0.05,
      profitMargin: 0.20,
      fcfMargin: null,
      peMultiple: 15,
      pfcfMultiple: null,
      discountRate: 0.10,
      years: 5,
      shares: 100
    });

    expect(highMargin).toBeGreaterThan(lowMargin);
  });

  test('FCF margin assumptions affect FCF-based fair value', () => {
    const lowMargin = DCFValuationService.calculateDCFTraditional({
      revenue: 1_000,
      netIncome: null,
      fcf: 100,
      revenueGrowth: 0.05,
      profitMargin: null,
      fcfMargin: 0.10,
      peMultiple: null,
      pfcfMultiple: 15,
      discountRate: 0.10,
      years: 5,
      shares: 100
    });

    const highMargin = DCFValuationService.calculateDCFTraditional({
      revenue: 1_000,
      netIncome: null,
      fcf: 100,
      revenueGrowth: 0.05,
      profitMargin: null,
      fcfMargin: 0.20,
      peMultiple: null,
      pfcfMultiple: 15,
      discountRate: 0.10,
      years: 5,
      shares: 100
    });

    expect(highMargin).toBeGreaterThan(lowMargin);
  });

  test('reversed Bear and Bull operating assumptions are preserved and warned, not swapped', () => {
    const result = DCFValuationService.calculateDCF({
      ...baseParams,
      revenue_growth_low: 0.12,
      revenue_growth_high: 0.04,
      pe_low: 25,
      pe_high: 15,
      pfcf_low: 25,
      pfcf_high: 15,
      desired_return_low: 0.08,
      desired_return_high: 0.14
    });

    expect(result.inputs.revenue_growth_low).toBe(0.12);
    expect(result.inputs.revenue_growth_high).toBe(0.04);
    expect(result.inputs.pe_low).toBe(25);
    expect(result.inputs.pe_high).toBe(15);
    expect(result.inputs.pfcf_low).toBe(25);
    expect(result.inputs.pfcf_high).toBe(15);
    expect(result.inputs.desired_return_low).toBe(0.08);
    expect(result.inputs.desired_return_high).toBe(0.14);
    expect(result.inputs.inputs_were_corrected).toBe(false);
    expect(result.inputs.input_warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Growth rates appear reversed/),
        expect.stringMatching(/P\/E multiples appear reversed/),
        expect.stringMatching(/P\/FCF multiples appear reversed/)
      ])
    );
  });

  test('uses the same valid valuation method across scenarios when one scenario has negative earnings', () => {
    const result = DCFValuationService.calculateDCF({
      ...baseParams,
      revenue_growth_low: 0.20,
      revenue_growth_medium: 0.225,
      revenue_growth_high: 0.25,
      profit_margin_low: -0.05,
      profit_margin_medium: 0.05,
      profit_margin_high: 0.10,
      fcf_margin_low: 0.20,
      fcf_margin_medium: 0.30,
      fcf_margin_high: 0.40,
      pe_low: 20,
      pe_medium: 21,
      pe_high: 22,
      pfcf_low: 20,
      pfcf_medium: 21,
      pfcf_high: 22,
      desired_return_low: 0.10,
      desired_return_medium: 0.12,
      desired_return_high: 0.14
    });

    expect(result.fair_value_medium).toBeGreaterThan(result.fair_value_low);
    expect(result.fair_value_high).toBeGreaterThan(result.fair_value_medium);
    expect(result.inputs.input_warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Bear: P\/E method excluded/),
        expect.stringMatching(/same valid valuation methods/)
      ])
    );
  });

  test('one-method-only valuation works when earnings are unavailable', () => {
    const result = DCFValuationService.calculateDCFTraditional({
      revenue: 1_000,
      netIncome: null,
      fcf: 120,
      revenueGrowth: 0.05,
      profitMargin: null,
      fcfMargin: null,
      peMultiple: 15,
      pfcfMultiple: 15,
      discountRate: 0.10,
      years: 5,
      shares: 100
    });

    expect(result).toBeGreaterThan(0);
  });

  test('saved valuation mapping preserves zero and negative numeric inputs', () => {
    const valuation = DCFValuationService.rowToValuation({
      id: 'valuation-1',
      user_id: 'user-1',
      symbol: 'NOW',
      valuation_date: new Date('2026-05-13T00:00:00Z'),
      current_price: '87.0500',
      shares_outstanding: '1000000',
      profit_margin_low: '-0.0500',
      profit_margin_medium: '0.0000',
      profit_margin_high: '0.1000',
      fcf_margin_low: '0.0000',
      revenue_growth_low: '0.0000',
      desired_return_low: '0.0000',
      desired_return_medium: '0.1200',
      desired_return_high: '0.1000',
      fair_value_low: '0.0000',
      fair_value_medium: '153.3200',
      fair_value_high: '232.1100'
    });

    expect(valuation.profit_margin_low).toBe(-0.05);
    expect(valuation.profit_margin_medium).toBe(0);
    expect(valuation.fcf_margin_low).toBe(0);
    expect(valuation.revenue_growth_low).toBe(0);
    expect(valuation.desired_return_low).toBe(0);
    expect(valuation.fair_value_low).toBe(0);
  });

  test('forward EPS uses the first estimated year after the latest reported actuals', () => {
    const estimates = [
      { date: '2024-12-31', epsAvg: 6.00 }, // already reported (== latest fiscal year)
      { date: '2025-12-31', epsAvg: 7.20 }, // first forward year
      { date: '2026-12-31', epsAvg: 8.50 }
    ];

    expect(DCFValuationService.resolveForwardEps(estimates, 2024)).toBe(7.20);
  });

  test('forward EPS ignores past/zero estimates and returns null when none are forward', () => {
    const estimates = [
      { date: '2023-12-31', epsAvg: 5.00 },
      { date: '2024-12-31', epsAvg: 0 } // non-positive estimate is skipped
    ];

    expect(DCFValuationService.resolveForwardEps(estimates, 2024)).toBeNull();
    expect(DCFValuationService.resolveForwardEps(null, 2024)).toBeNull();
    expect(DCFValuationService.resolveForwardEps([], 2024)).toBeNull();
  });

  test('forward EPS growth is the CAGR from latest actual EPS to the 3-year-out estimate', () => {
    const latestFinancial = { netIncome: 1000, sharesOutstanding: 100 }; // base EPS = 10
    const estimates = [
      { date: '2024-12-31', epsAvg: 10.0 }, // reported year, ignored
      { date: '2025-12-31', epsAvg: 11.5 },
      { date: '2026-12-31', epsAvg: 12.7 },
      { date: '2027-12-31', epsAvg: 14.0 } // 3 years out: CAGR = (14/10)^(1/3)-1
    ];

    const growth = DCFValuationService.resolveForwardEpsGrowth(estimates, 2024, latestFinancial);
    expect(growth).toBeCloseTo(Math.pow(14 / 10, 1 / 3) - 1, 6);
  });

  test('forward EPS growth returns null without estimates or a positive base EPS', () => {
    const estimates = [{ date: '2027-12-31', epsAvg: 14.0 }];
    expect(DCFValuationService.resolveForwardEpsGrowth(estimates, 2024, { netIncome: -50, sharesOutstanding: 100 })).toBeNull();
    expect(DCFValuationService.resolveForwardEpsGrowth(null, 2024, { netIncome: 1000, sharesOutstanding: 100 })).toBeNull();
    expect(DCFValuationService.resolveForwardEpsGrowth(estimates, 2024, null)).toBeNull();
  });

  test('getHistoricalMetrics preserves populated key metrics from raw Finnhub metric fields', async () => {
    const profileSpy = jest.spyOn(FundamentalDataService, 'getProfile').mockResolvedValue({
      shareOutstanding: 100
    });
    const quoteSpy = jest.spyOn(FundamentalDataService, 'getQuote').mockResolvedValue({
      c: 250
    });
    const metricsSpy = jest.spyOn(FundamentalDataService, 'getMetrics').mockResolvedValue({
      metric: {
        marketCapitalization: 25_000,
        psTTM: 6.5,
        priceToEarningsRatioTTM: 30,
        pegRatio: 1.8,
        currentDividendYieldTTM: 0.8,
        dividendYieldIndicatedAnnual: 1.0,
        '52WeekHigh': 270,
        '52WeekLow': 180,
        '52WeekHighDate': '2026-03-15',
        '52WeekLowDate': '2025-08-22',
        beta: 1.25
      }
    });
    const estimatesSpy = jest.spyOn(FundamentalDataService, 'getAnalystEstimates').mockResolvedValue(null);
    const pricesSpy = jest.spyOn(FundamentalDataService, 'getYearEndPrices').mockResolvedValue({
      2025: 240,
      2024: 220
    });
    const financialsSpy = jest.spyOn(FundamentalDataService, 'getFinancials').mockResolvedValue([
      {
        fiscalYear: 2025,
        revenue: 1_000_000_000,
        netIncome: 100_000_000,
        grossProfit: 400_000_000,
        freeCashFlow: 120_000_000,
        dividendsPaid: -20_000_000,
        totalDebt: 300_000_000,
        cashAndEquivalents: 150_000_000,
        totalEquity: 500_000_000,
        sharesOutstanding: 100_000_000,
        sharesBasic: 100_000_000,
        sharesDiluted: 101_000_000,
        operatingIncome: 150_000_000,
        incomeBeforeTax: 125_000_000,
        incomeTaxExpense: 25_000_000,
        accountsPayable: 50_000_000
      },
      {
        fiscalYear: 2024,
        revenue: 900_000_000,
        netIncome: 90_000_000,
        grossProfit: 360_000_000,
        freeCashFlow: 100_000_000,
        dividendsPaid: -18_000_000,
        totalDebt: 280_000_000,
        cashAndEquivalents: 140_000_000,
        totalEquity: 470_000_000,
        sharesOutstanding: 100_000_000,
        sharesBasic: 100_000_000,
        sharesDiluted: 101_000_000,
        operatingIncome: 135_000_000,
        incomeBeforeTax: 112_500_000,
        incomeTaxExpense: 22_500_000,
        accountsPayable: 48_000_000
      }
    ]);

    try {
      const metrics = await DCFValuationService.getHistoricalMetrics('AAPL');

      expect(metrics.market_cap).toBe(25_000_000_000);
      expect(metrics.ps_ratio).toBe(6.5);
      expect(metrics.peg_ratio).toBe(1.8);
      expect(metrics.dividend_yield).toBe(0.008);
      expect(metrics.forward_dividend_yield).toBe(0.01);
      expect(metrics.week_52_high).toBe(270);
      expect(metrics.week_52_low).toBe(180);
      expect(metrics.week_52_high_date).toBe('2026-03-15');
      expect(metrics.week_52_low_date).toBe('2025-08-22');
      expect(metrics.beta).toBe(1.25);
      expect(metrics.enterprise_value).toBe(25_150_000_000);
    } finally {
      profileSpy.mockRestore();
      quoteSpy.mockRestore();
      metricsSpy.mockRestore();
      estimatesSpy.mockRestore();
      pricesSpy.mockRestore();
      financialsSpy.mockRestore();
    }
  });

  test('getHistoricalMetrics preserves populated key metrics from FMP-normalized Finnhub-style fields', async () => {
    const profileSpy = jest.spyOn(FundamentalDataService, 'getProfile').mockResolvedValue({
      shareOutstanding: 100
    });
    const quoteSpy = jest.spyOn(FundamentalDataService, 'getQuote').mockResolvedValue({
      c: 250
    });
    const metricsSpy = jest.spyOn(FundamentalDataService, 'getMetrics').mockResolvedValue({
      metric: {
        psTTM: 5.2,
        currentDividendYieldTTM: 0.65,
        dividendYieldIndicatedAnnual: 0.9,
        '52WeekHigh': 275,
        '52WeekLow': 175,
        beta: 1.1
      }
    });
    const estimatesSpy = jest.spyOn(FundamentalDataService, 'getAnalystEstimates').mockResolvedValue(null);
    const pricesSpy = jest.spyOn(FundamentalDataService, 'getYearEndPrices').mockResolvedValue({
      2025: 240,
      2024: 220
    });
    const financialsSpy = jest.spyOn(FundamentalDataService, 'getFinancials').mockResolvedValue([
      {
        fiscalYear: 2025,
        revenue: 1_000_000_000,
        netIncome: 100_000_000,
        grossProfit: 400_000_000,
        freeCashFlow: 120_000_000,
        dividendsPaid: -20_000_000,
        totalDebt: 300_000_000,
        cashAndEquivalents: 150_000_000,
        totalEquity: 500_000_000,
        sharesOutstanding: 100_000_000,
        sharesBasic: 100_000_000,
        sharesDiluted: 101_000_000,
        operatingIncome: 150_000_000,
        incomeBeforeTax: 125_000_000,
        incomeTaxExpense: 25_000_000,
        accountsPayable: 50_000_000
      },
      {
        fiscalYear: 2024,
        revenue: 900_000_000,
        netIncome: 90_000_000,
        grossProfit: 360_000_000,
        freeCashFlow: 100_000_000,
        dividendsPaid: -18_000_000,
        totalDebt: 280_000_000,
        cashAndEquivalents: 140_000_000,
        totalEquity: 470_000_000,
        sharesOutstanding: 100_000_000,
        sharesBasic: 100_000_000,
        sharesDiluted: 101_000_000,
        operatingIncome: 135_000_000,
        incomeBeforeTax: 112_500_000,
        incomeTaxExpense: 22_500_000,
        accountsPayable: 48_000_000
      }
    ]);

    try {
      const metrics = await DCFValuationService.getHistoricalMetrics('MSFT');

      expect(metrics.market_cap).toBe(25_000_000_000);
      expect(metrics.ps_ratio).toBe(5.2);
      expect(metrics.dividend_yield).toBeCloseTo(0.0065, 8);
      expect(metrics.forward_dividend_yield).toBeCloseTo(0.009, 8);
      expect(metrics.week_52_high).toBe(275);
      expect(metrics.week_52_low).toBe(175);
      expect(metrics.beta).toBe(1.1);
      expect(metrics.enterprise_value).toBe(25_150_000_000);
    } finally {
      profileSpy.mockRestore();
      quoteSpy.mockRestore();
      metricsSpy.mockRestore();
      estimatesSpy.mockRestore();
      pricesSpy.mockRestore();
      financialsSpy.mockRestore();
    }
  });

  test('keeps genuine hypergrowth history when gross profit corroborates the revenue jump', () => {
    // NVDA annual revenue / gross profit ($B), FY2026 back to FY2021
    const nvda = [
      [2026, 215.9, 154.0], [2025, 130.5, 97.9], [2024, 60.9, 44.3],
      [2023, 27.0, 15.4], [2022, 26.9, 17.5], [2021, 16.7, 10.4]
    ].map(([fiscalYear, revenue, grossProfit]) => ({ fiscalYear, revenue: revenue * 1e9, grossProfit: grossProfit * 1e9 }));

    const kept = DCFValuationService.filterAnomalousRevenue(nvda);

    expect(kept.map(p => p.fiscalYear)).toEqual([2026, 2025, 2024, 2023, 2022, 2021]);
    expect(DCFValuationService.calculateCAGR(kept, 'revenue', 5)).toBeCloseTo(Math.pow(215.9 / 16.7, 1 / 5) - 1, 6);
  });

  test('drops a revenue cell that collapses without a matching gross profit change', () => {
    const periods = [
      { fiscalYear: 2019, revenue: 2_150, grossProfit: 1_380 },
      { fiscalYear: 2018, revenue: 1_650, grossProfit: 1_060 },
      // Revenue mis-extracted: gross profit exceeds it
      { fiscalYear: 2017, revenue: 210, grossProfit: 1_050 },
      { fiscalYear: 2016, revenue: 1_130, grossProfit: 730 }
    ];

    const kept = DCFValuationService.filterAnomalousRevenue(periods);

    expect(kept.map(p => p.fiscalYear)).toEqual([2019, 2018]);
  });

  test('drops a large revenue step when gross profit is unavailable', () => {
    const kept = DCFValuationService.filterAnomalousRevenue([
      { fiscalYear: 2015, revenue: 29_040 },
      { fiscalYear: 2014, revenue: 4_650 },
      { fiscalYear: 2013, revenue: 26_740 }
    ]);

    expect(kept.map(p => p.fiscalYear)).toEqual([2015]);
  });
});

describe('discounted cash-flow consistency', () => {
  test.each([[-0.999999, 1], [-0.7, 1], [0.1, 5], [1.5, 2], [0, 10]])('recover annual rate %s from an explicit cash-flow schedule', (rate, years) => {
    let current = 120 / (1 + rate) ** years;
    for (let i = 1; i <= years; i++) current += 5 * (1.1 ** i) / (1 + rate) ** i;
    expect(DCFValuationService.calculateCurrentPriceReturn(current, 120, years,
      { cashFlowBasis: 5, growthRate: 0.1 })).toBeCloseTo(rate, 8);
  });

  test('price-only rate and combined earnings and cash flow multiples', () => {
    expect(DCFValuationService.calculateCurrentPriceReturn(100, 121, 2)).toBeCloseTo(0.1);
    const fair = DCFValuationService.calculateFairValueMultiMethod({ netIncome: 20, fcf: 30, shares: 10,
      revenueGrowth: 0.1, discountRate: 0.1, years: 5, peMultiple: 10, pfcfMultiple: 20 });
    expect(fair).toBeCloseTo(40);
  });

  test('constant cash flow is a perpetuity and invalid denominators have no valuation', () => {
    const value = DCFValuationService.calculateFairValue;
    expect(value(100, 0, null, 0.1, 5, 0, 10)).toBeCloseTo(100);
    expect(value(100, 0, null, 0.1, 5, 0.1, 10)).toBeNull();
    expect(value(100, 0, null, 0.1, 5, 0, 0)).toBeNull();
    expect(value(-100, 0, null, 0.1, 5, 0, 10)).toBeNull();
  });
});

test('a near-total loss converges within floating-point precision of the one-year payoff', () => {
  // Terminal sale plus a single cash payment is $101, with no growth.
  const rate = DCFValuationService.calculateCurrentPriceReturn(100000000, 100, 1, { cashFlowBasis: 1 });
  expect(rate).toBeCloseTo(101 / 100000000 - 1, 14);
});
