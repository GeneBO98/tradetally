jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn(), set: jest.fn() }));
jest.mock('../../src/utils/historicalPriceCache', () => ({ insertCandles: jest.fn() }));

const axios = require('axios');
const schwab = require('../../src/utils/schwabMarketData');
const alpha = require('../../src/utils/alphaVantage');
const replay = require('../../src/services/replayDataService');
const chart = require('../../src/services/chartService');
const kraken = require('../../src/services/brokerSync/krakenService');
const fmp = require('../../src/utils/fmpClient');

const start = Date.parse('2025-01-02T14:30:00Z');
const seconds = 1735828200;

afterEach(() => jest.restoreAllMocks());

test.each([new Date(start), start, seconds, '2025-01-02 14:30:00'])('replay and chart anchor %s to the same bar', timestamp => {
  expect(replay.toEpochSeconds(timestamp)).toBe(seconds);
  const data = { candles: [{ time: seconds, open: 936, high: 940, low: 932, close: 938, volume: 100 }] };
  chart.alignCandlesToTradePrices(data, { instrument_type: 'stock', entry_time: timestamp, entry_price: 39.11 });
  expect(data.price_scale).toBe(24);
});

test('Schwab snapshots and candle history use seconds and retain price fields', async () => {
  jest.spyOn(schwab, 'getActiveConnection').mockResolvedValue({});
  jest.spyOn(schwab, 'ensureValidToken').mockResolvedValue({ accessToken: 'mock' });
  jest.spyOn(Date, 'now').mockReturnValue(start);
  const quote = { lastPrice: 101, closePrice: 100, netChange: 1, netPercentChangeInDouble: 1 };
  const candle = { datetime: start + 999, open: 100, close: 101, high: 102, low: 99, volume: 50 };
  axios.get.mockResolvedValue({ headers: {}, data: { ABC: { quote }, candles: [candle] } });
  for (const result of [await schwab.getQuote('ABC'), (await schwab.getQuotes(['ABC'])).ABC]) {
    expect(result).toMatchObject({ c: 101, pc: 100, d: 1, dp: 1, t: seconds });
  }
  const intraday = await schwab.getCandles('ABC', '5', seconds, seconds + 300);
  const history = await schwab.getPriceHistory('ABC');
  for (const bars of [intraday, history]) {
    expect(bars[0]).toMatchObject({ time: seconds, open: 100, close: 101, high: 102, low: 99, volume: 50 });
  }
});

test('Alpha Vantage handles offset-bearing bars and UTC date-only daily prices', async () => {
  const bar = { '1. open': '10', '2. high': '12', '3. low': '9', '4. close': '11', '5. volume': '35' };
  jest.spyOn(alpha, 'makeRequest').mockResolvedValue({
    'Time Series (5min)': { '2025-01-02T09:30:00-05:00': bar },
    'Time Series (Daily)': { '2025-01-02': bar }
  });
  expect((await alpha.getIntradayData('XYZ', '5min'))[0]).toMatchObject({ time: seconds, volume: 35 });
  expect((await alpha.getDailyData('XYZ'))[0]).toMatchObject({ time: 1735776000, close: 11 });
});

test('Kraken starts just before the first included second and FMP falls back to quote receipt time', async () => {
  const call = jest.spyOn(kraken, 'privateCall').mockResolvedValue({ trades: {} });
  await kraken.fetchTradePages({}, { startDate: '2025-01-02' });
  expect(call.mock.calls[0][2].start).toBe('1735775999');
  jest.spyOn(Date, 'now').mockReturnValue(start + 999);
  expect(fmp.normalizeQuote({ price: '10', previousClose: '12' })).toMatchObject({ t: seconds, d: -2 });
});

test('investment charts request a week in seconds and convert crypto millisecond prices', async () => {
  const service = require('../../src/services/fundamentalDataService');
  const feed = require('../../src/utils/finnhub');
  const investments = require('../../src/controllers/investments.controller');
  const req = { params: { symbol: 'abc' }, query: { period: '1W' }, user: { id: 'me' } };
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  jest.spyOn(Date, 'now').mockReturnValue(start);
  jest.spyOn(service, 'isCryptoSymbol').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const stock = jest.spyOn(feed, 'getStockCandles').mockResolvedValue([]);
  await investments.getChartData(req, res);
  expect(stock).toHaveBeenCalledWith('ABC', '15', seconds - 604800, seconds, 'me');
  axios.get.mockResolvedValue({ headers: {}, data: { prices: [[start + 500, 23.5]] } });
  await investments.getChartData({ ...req, params: { symbol: 'BTC' } }, res);
  expect(res.json.mock.calls[1][0]).toMatchObject({ type: 'crypto', candles: [{ time: seconds, close: 23.5 }] });
});

test('watchlist news includes the exact day boundary and reports totals before the limit', async () => {
  const news = require('../../src/services/newsService');
  const watchlist = require('../../src/controllers/watchlist.controller');
  const db = require('../../src/config/database');
  jest.spyOn(Date, 'now').mockReturnValue(start);
  db.query.mockResolvedValueOnce({ rows: [{ id: 1 }] }).mockResolvedValueOnce({ rows: [{ symbol: 'XYZ' }] });
  jest.spyOn(news, 'getNewsForSymbols').mockResolvedValue([seconds, seconds-86400, seconds-86401].map(datetime => ({ datetime })));
  const res = { json: jest.fn() };
  await watchlist.getWatchlistNews({ params: { id: 1 }, user: { id: 'me' }, query: { days: '1', limit: '1' } }, res, err => { throw err; });
  expect(res.json.mock.calls[0][0]).toMatchObject({ data: [{ datetime: seconds }], meta: { total_articles: 2, returned_articles: 1 } });
});

test('a first quote rejected for rate limits becomes eligible after an hour', async () => {
  const feed = require('../../src/utils/finnhubClient');
  const now = jest.spyOn(Date, 'now').mockReturnValue(start);
  jest.spyOn(feed, 'makeRequest').mockRejectedValue(new Error('rate limit'));
  await expect(feed.getQuote('NEW')).rejects.toThrow('rate limit');
  expect(feed.isSymbolBlacklisted('NEW')).toBe(true);
  now.mockReturnValue(start + 3600001);
  expect(feed.isSymbolBlacklisted('NEW')).toBe(false);
});
