const mockQuery = jest.fn();
const mockFeed = { apiKey: 'x', getStockSplits: jest.fn() };
jest.mock('../../src/config/database', () => ({ query: (...args) => mockQuery(...args) }));
jest.mock('../../src/utils/finnhub', () => mockFeed);
const { history } = require('../../src/services/splitHistory');

const trade = { symbol: 'ABC', entry_time: '2026-01-05T15:00:00Z' };

beforeEach(() => {
  mockQuery.mockResolvedValue({ rows: [] });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

test.each([
  ['Finnhub API rate limit exceeded: 429', true],
  ['Finnhub API error: 403 - no access', false]
])('a feed that answers "%s" leaves the history incomplete', async (message, retry) => {
  mockFeed.getStockSplits.mockRejectedValue(new Error(message));
  expect(await history(trade)).toEqual([]);
  await expect(history(trade, undefined, { complete: true })).rejects.toMatchObject({ retry });
});

test('an answer from the feed is complete', async () => {
  mockFeed.getStockSplits.mockResolvedValue([{ symbol: 'ABC', date: '2026-02-02', fromFactor: 1, toFactor: 20 }]);
  expect(await history(trade, undefined, { complete: true })).toEqual([{ date: '2026-02-02', ratio: 20 }]);
});

test('history refreshed within the week is complete without asking the feed', async () => {
  const saved = days => ({ rows: [{ start: '2020-01-01', finish: new Date(Date.now() - days * 86400000).toISOString().slice(0, 10), events: [{ date: '2026-02-02', ratio: 20 }] }] });
  mockFeed.getStockSplits.mockReset().mockRejectedValue(new Error('rate limit'));
  mockQuery.mockResolvedValueOnce(saved(3));
  expect(await history(trade, undefined, { complete: true })).toEqual([{ date: '2026-02-02', ratio: 20 }]);
  expect(mockFeed.getStockSplits).not.toHaveBeenCalled();
  mockQuery.mockResolvedValueOnce(saved(9));
  await expect(history(trade, undefined, { complete: true })).rejects.toMatchObject({ retry: true });
});
