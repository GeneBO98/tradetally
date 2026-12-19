jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({
  getUserTier: jest.fn().mockResolvedValue('free'),
  isBillingEnabled: jest.fn().mockResolvedValue(true)
}));

const db = require('../../src/config/database');
const usage = require('../../src/services/apiUsageService');
const overconfidence = require('../../src/services/overconfidenceAnalyticsService');
const scheduler = require('../../src/services/gamificationScheduler');
const peers = require('../../src/services/peerGroupService');

beforeEach(() => {
  db.query.mockReset();
  jest.useFakeTimers().setSystemTime(new Date('2026-12-31T23:59:00Z'));
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('sequence recovery retries the same daily increment and clamps exhausted usage to zero', async () => {
  const reset = new Date('2027-01-01T00:00:00Z');
  db.query.mockRejectedValueOnce({ code: '23505', constraint: 'api_usage_tracking_pkey' })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ call_count: 201, reset_at: reset }] });
  expect(await usage.trackApiCall('user', 'quote')).toEqual({ callCount: 201, remaining: 0, resetAt: reset });
  expect(db.query.mock.calls[1][0]).toContain('SELECT MAX(id)');
  expect(db.query.mock.calls[2]).toEqual(db.query.mock.calls[0]);
  expect(db.query.mock.calls[0][1]).toEqual(['user', 'quote', '2026-12-31', reset]);
});

test('quota display uses the UTC date key and avoids arithmetic on restricted endpoints', async () => {
  db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [
    { endpoint_type: 'quote', call_count: 199, reset_at: '2027-01-01T00:00:00Z' },
    { endpoint_type: 'indicator', call_count: 1, reset_at: '2027-01-01T00:00:00Z' }
  ] });
  const empty = await usage.getUserUsage('user', 'quote');
  const { endpoints } = await usage.getAllUserUsage('user');
  expect(endpoints.quote.remaining).toBe(1);
  expect(endpoints.indicator).toEqual({ access: 'Pro Only', upgradeRequired: true });
  expect(empty.resetAt.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  expect(endpoints.candle.resetAt).toEqual(empty.resetAt);
});

test.each([[9, true], [10, false], [11, false]])('AI request count %i uses a one minute window', async (count, allowed) => {
  db.query.mockResolvedValueOnce({ rows: [{ request_count: String(count) }] });
  expect(await overconfidence.checkAIRateLimit('gemini')).toBe(allowed);
  expect(db.query.mock.calls[0][1]).toEqual(['gemini', new Date('2026-12-31T23:58:00Z')]);
});

test('peer scheduler only assigns eligible accounts once each', async () => {
  const assign = jest.spyOn(peers, 'assignUserToPeerGroups').mockResolvedValue();
  db.query.mockResolvedValueOnce({ rows: [{ id: 'first' }, { id: 'second' }] });
  await scheduler.assignNewUsersToPeerGroups();
  expect(assign.mock.calls).toEqual([['first'], ['second']]);
  expect(db.query.mock.calls[0][0]).toMatch(/COUNT\(\*\)[\s\S]*>= 20/);
});
