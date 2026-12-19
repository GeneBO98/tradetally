jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn(), set: jest.fn() }));
const cache = require('../../src/utils/cache');
const provider = require('../../src/utils/finnhubClient');

const start = Date.parse('2026-01-05T14:00Z');
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test.each([1, -1])('finds late ticks in a large day ordered in direction %i', async direction => {
  const total = 1000003;
  const fetch = jest.spyOn(provider, 'getTicks').mockImplementation(async (_, date, limit, skip) => {
    const indexes = Array.from({ length: Math.min(limit, total - skip) }, (_, i) => skip + i);
    const p = indexes.map(i => direction === 1 ? i : total - i - 1);
    return { t: p.map(n => start + n * 10), p, v: p.map(n => n + 10), skip, total };
  });
  const result = await provider.getTicksAroundTime('ABC', start + 9000000, 0.001);
  expect(result.partial).toBe(false);
  expect(result.p).toEqual(Array.from({ length: 13 }, (_, i) => 899994 + i));
  expect(result.v[6]).toBe(900010);
  expect(result.t[6]).toBe(start / 1000 + 9000);
  expect(fetch.mock.calls.length).toBeLessThan(20);
});

test('equal millisecond ticks on adjacent pages retain both values in provider order', async () => {
  jest.spyOn(provider, 'getTicks').mockResolvedValueOnce({ total: 4, t: [start - 10, start], p: [1, 2] })
    .mockResolvedValueOnce({ total: 4, t: [start, start + 10], p: [3, 4] });
  expect((await provider.getTicksAroundTime('XYZ', start, 0)).p).toEqual([2, 3]);
});

test('an incomplete follow-up page does not become a complete cached window', async () => {
  jest.spyOn(provider, 'getTicks').mockResolvedValueOnce({ total: 4, t: [start - 10, start], p: [1, 2] })
    .mockResolvedValueOnce({ total: 4, t: [start + 10], p: [3] });
  expect((await provider.getTicksAroundTime('XYZ', start)).partial).toBe(true);
  expect(cache.set).not.toHaveBeenCalled();
});
