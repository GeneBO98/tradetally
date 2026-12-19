jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({
  get: jest.fn(async () => null),
  set: jest.fn(async () => true)
}));
jest.mock('../../src/utils/historicalPriceCache', () => ({
  upsertToday: jest.fn(async () => undefined)
}));
jest.mock('../../src/services/apiUsageService', () => ({
  checkLimit: jest.fn(async () => ({ allowed: true })),
  trackApiCall: jest.fn(async () => true)
}));
jest.mock('../../src/services/tierService', () => ({ getUserTier: jest.fn(async () => 'pro') }));
jest.mock('../../src/utils/finnhubCandleStore', () => ({
  get: jest.fn(async () => null),
  set: jest.fn(async () => undefined),
  getResponse: jest.fn(async () => null),
  setResponse: jest.fn(async () => undefined)
}));
jest.mock('../../src/services/finnhubUsageRecorder', () => ({
  recordMinuteMetric: jest.fn(async () => undefined)
}));

const axios = require('axios');
const finnhub = require('../../src/utils/finnhubClient');

function coinGecko(id, usd, change) {
  axios.get.mockResolvedValueOnce({
    data: { [id]: { usd, usd_24h_change: change, last_updated_at: 1765000000 } }
  });
}

describe('getCryptoQuote day change', () => {
  test('change in dollars is the current price minus the derived previous close', async () => {
    // +25% over 24h: previous close 1.00, now 1.25, change 0.25 (not 0.3125).
    coinGecko('nano', 1.25, 25);
    const quote = await finnhub.getCryptoQuote('XNO');

    expect(quote.c).toBe(1.25);
    expect(quote.pc).toBeCloseTo(1, 10);
    expect(quote.d).toBeCloseTo(0.25, 10);
    expect(quote.d).toBeCloseTo(quote.c - quote.pc, 10);
    expect(quote.dp).toBe(25);
  });

  test('a falling price keeps change and previous close consistent', async () => {
    // -20% over 24h: previous close 50000, now 40000, change -10000.
    coinGecko('bitcoin', 40000, -20);
    const quote = await finnhub.getCryptoQuote('BTC');

    expect(quote.pc).toBeCloseTo(50000, 6);
    expect(quote.d).toBeCloseTo(-10000, 6);
  });

  test('an unchanged price reports zero change, not a missing one', async () => {
    coinGecko('tether', 1, 0);
    const quote = await finnhub.getCryptoQuote('USDT');

    expect(quote.d).toBe(0);
    expect(quote.dp).toBe(0);
    expect(quote.pc).toBe(1);
  });

  test('accepts a numeric percentage string', async () => {
    coinGecko('bitcoin', 125, '25');
    const quote = await finnhub.getCryptoQuote('BTC');
    expect(quote).toMatchObject({ pc: 100, d: 25, dp: 25 });
  });

  test.each([undefined, null, -100, -101, '-100', '', '  ', false, 'invalid', Infinity])(
    'leaves change fields empty for %p',
    async (change) => {
      coinGecko('ethereum', 3000, change);
      const quote = await finnhub.getCryptoQuote('ETH');

      expect(quote.c).toBe(3000);
      expect(quote.d).toBeNull();
      expect(quote.dp).toBeNull();
      expect(quote.pc).toBeNull();
    }
  );
});
