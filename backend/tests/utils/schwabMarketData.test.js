jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/brokerSync/encryptionService', () => ({
  encrypt: jest.fn(value => `encrypted:${value}`),
  decrypt: jest.fn(value => value)
}));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn(), set: jest.fn() }));
jest.mock('../../src/services/brokerSync/brokerReauthNotificationService', () => ({
  markRequired: jest.fn()
}));

const axios = require('axios');
const db = require('../../src/config/database');
const schwab = require('../../src/utils/schwabMarketData');

describe('Schwab market data request timeouts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(schwab, 'getActiveConnection').mockResolvedValue({
      id: 'connection-1',
      schwabAccessToken: 'access-token',
      schwabRefreshToken: 'refresh-token',
      schwabTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000)
    });
    axios.get.mockResolvedValue({
      headers: {},
      data: {
        AAPL: { quote: { lastPrice: 123 } },
        candles: [{ datetime: 1700000000000, open: 120, high: 125, low: 119, close: 123, volume: 100 }]
      }
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['getQuote', ['aapl'], 'quotes'],
    ['getQuotes', [['aapl']], 'quotes'],
    ['getCandles', ['aapl', '5', 1700000000, 1700000300], 'pricehistory'],
    ['getPriceHistory', ['aapl'], 'pricehistory']
  ])('%s limits the actual market data request to ten seconds', async (method, args, endpoint) => {
    const result = await schwab[method](...args);

    expect(result).not.toBeNull();
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.get).toHaveBeenCalledWith(
      `https://api.schwabapi.com/marketdata/v1/${endpoint}`,
      expect.objectContaining({
        timeout: 10000,
        headers: { Authorization: 'Bearer access-token' }
      })
    );
    if (method === 'getQuote') expect(result).toMatchObject({ c: 123, source: 'schwab' });
  });

  test('limits token refresh before fetching a quote to ten seconds', async () => {
    schwab.getActiveConnection.mockResolvedValue({
      id: 'connection-1',
      schwabRefreshToken: 'refresh-token',
      schwabTokenExpiresAt: new Date(0)
    });
    axios.post.mockResolvedValue({
      data: { access_token: 'new-access-token', refresh_token: 'new-refresh-token', expires_in: 1800 }
    });
    db.query.mockResolvedValue({ rows: [] });

    expect(await schwab.getQuote('aapl')).toMatchObject({ c: 123, source: 'schwab' });
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post).toHaveBeenCalledWith(
      'https://api.schwabapi.com/v1/oauth/token',
      expect.any(URLSearchParams),
      expect.objectContaining({ timeout: 10000 })
    );
    expect(axios.get).toHaveBeenCalledWith(
      'https://api.schwabapi.com/marketdata/v1/quotes',
      expect.objectContaining({
        timeout: 10000,
        headers: { Authorization: 'Bearer new-access-token' }
      })
    );
  });
});
