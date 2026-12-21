jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/services/fundamentalDataService', () => ({
  getProfile: jest.fn(), getQuote: jest.fn(), getMetrics: jest.fn(), getFiveYearAggregates: jest.fn(), getYearEndPrices: jest.fn()
}));
jest.mock('../../src/services/splitHistory', () => ({ history: jest.fn() }));

const FundamentalDataService = require('../../src/services/fundamentalDataService');
const splitHistory = require('../../src/services/splitHistory');
const EightPillarsService = require('../../src/services/eightPillarsService');

// 400M shares on today's basis, shrinking 2% a year. Every year earns 400M and
// ends at 20 times earnings on today's basis. The 4-for-1 split is in 2024.
const YEARS = [2025, 2024, 2023, 2022, 2021, 2020];
const today = (year) => 400e6 * (1 + 0.02 * (2025 - year));
const reported = (year) => (year >= 2024 ? today(year) : today(year) / 4);

describe('8 Pillars for a stock that split', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(EightPillarsService, 'cacheAnalysis').mockResolvedValue();
    jest.spyOn(EightPillarsService, 'syncScanRow').mockResolvedValue();
    splitHistory.history.mockReset().mockResolvedValue([{ date: '2024-06-10', ratio: 4 }]);
    FundamentalDataService.getProfile.mockResolvedValue({ name: 'Example', currency: 'USD', shareOutstanding: 398 });
    FundamentalDataService.getQuote.mockResolvedValue({ c: 20 });
    FundamentalDataService.getMetrics.mockResolvedValue(null);
    FundamentalDataService.getYearEndPrices.mockResolvedValue(
      Object.fromEntries(YEARS.map((year) => [year, 20 * 400e6 / today(year)]))
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const analyze = async (sharesFor) => {
    const annualData = YEARS.map((fiscalYear) => ({
      fiscalYear, netIncome: 400e6, revenue: 1e9, freeCashFlow: 300e6, sharesOutstanding: sharesFor(fiscalYear), eps: 400e6 / sharesFor(fiscalYear)
    }));
    FundamentalDataService.getFiveYearAggregates.mockResolvedValue({
      currency: 'USD', annualData, current: annualData[0], prior: annualData.at(-1), averages: {}, fiveYearTotals: {}
    });
    return (await EightPillarsService.analyzeStock('XYZ', true)).pillars;
  };

  test('is not reported as diluted and gets its real P/E', async () => {
    const { pillar1, pillar3 } = await analyze(reported);

    expect(pillar1.value).toBeCloseTo(20, 1);
    expect(pillar3.passed).toBe(true);
    expect(pillar3.value).toBeCloseTo((398 / 440 - 1) * 100, 1);
  });

  test('gets the same result when the split history is unavailable', async () => {
    splitHistory.history.mockRejectedValue(new Error('offline'));
    const { pillar1, pillar3 } = await analyze(reported);

    expect(pillar1.value).toBeGreaterThan(19);
    expect(pillar1.value).toBeLessThan(21);
    expect(pillar3.passed).toBe(true);
  });

  test('does not look up splits when the share counts line up', async () => {
    const { pillar1, pillar3 } = await analyze(today);

    expect(splitHistory.history).not.toHaveBeenCalled();
    expect(pillar1.value).toBeCloseTo(20, 1);
    expect(pillar3.passed).toBe(true);
  });

  test('still fails a company that really issued shares', async () => {
    splitHistory.history.mockResolvedValue([]);
    const { pillar3 } = await analyze((year) => 400e6 / (1 + 0.32 * (2025 - year)));

    expect(pillar3.passed).toBe(false);
  });
});
