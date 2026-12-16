jest.mock('../../src/services/tierService', () => ({
  getUserTier: jest.fn(),
  isBillingEnabled: jest.fn()
}));
jest.mock('../../src/utils/finnhub', () => ({
  isCryptoSymbol: jest.fn(() => true),
  isConfigured: jest.fn(() => true),
  constructor: { CRYPTO_TO_COINGECKO: { BTC: 'bitcoin' } }
}));
jest.mock('../../src/utils/alphaVantage', () => ({ isConfigured: jest.fn(() => false) }));
jest.mock('../../src/utils/databento', () => ({ isConfigured: jest.fn(() => false) }));
jest.mock('../../src/utils/yahooFinance', () => ({ isEnabled: jest.fn(() => false) }));
jest.mock('../../src/services/replayDataService', () => ({}));
jest.mock('axios', () => ({ get: jest.fn() }));

const axios = require('axios');
const ChartService = require('../../src/services/chartService');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// Answers like CoinGecko: market_chart?days=N covers the N days that end now;
// market_chart/range covers from..to (unix seconds). One price per hour.
function coinGeckoResponse(url) {
  const parsed = new URL(url);
  const now = Date.now();
  let from;
  let to;
  if (parsed.pathname.endsWith('/market_chart/range')) {
    from = Number(parsed.searchParams.get('from')) * 1000;
    to = Number(parsed.searchParams.get('to')) * 1000;
  } else {
    from = now - Number(parsed.searchParams.get('days')) * DAY_MS;
    to = now;
  }
  const prices = [];
  for (let time = Math.ceil(from / HOUR_MS) * HOUR_MS; time <= to; time += HOUR_MS) {
    prices.push([time, 100]);
  }
  return { data: { prices } };
}

describe('ChartService crypto chart window', () => {
  beforeEach(() => {
    axios.get.mockReset();
    axios.get.mockImplementation(async url => coinGeckoResponse(url));
  });

  test('returns candles around an older trade, not only the last few days', async () => {
    const entry = new Date(Date.now() - 200 * DAY_MS);
    const exit = new Date(entry.getTime() + 6 * HOUR_MS);

    const chart = await ChartService.getCryptoTradeChartData('BTC', entry.toISOString(), exit.toISOString());

    const times = chart.candles.map(candle => candle.time * 1000);
    expect(times.length).toBeGreaterThan(0);
    expect(Math.min(...times)).toBeLessThanOrEqual(entry.getTime());
    expect(Math.max(...times)).toBeGreaterThanOrEqual(exit.getTime());
    // The window stays near the trade instead of running up to today.
    expect(Math.max(...times)).toBeLessThan(exit.getTime() + 3 * DAY_MS);
  });

  test('an open trade is charted from before entry up to now', async () => {
    const entry = new Date(Date.now() - 10 * DAY_MS);

    const chart = await ChartService.getCryptoTradeChartData('BTC', entry.toISOString(), null);

    const times = chart.candles.map(candle => candle.time * 1000);
    expect(Math.min(...times)).toBeLessThanOrEqual(entry.getTime());
    expect(Math.max(...times)).toBeGreaterThan(Date.now() - 2 * HOUR_MS);
    expect(chart.source).toBe('coingecko');
  });

  test('unknown symbols are still rejected before any request', async () => {
    await expect(ChartService.getCryptoTradeChartData('NOPE', '2026-01-01', '2026-01-02'))
      .rejects.toThrow('Unknown crypto symbol');
    expect(axios.get).not.toHaveBeenCalled();
  });
});
