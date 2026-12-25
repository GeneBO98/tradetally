jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/services/insightRotation', () => ({
  applyToSummary: jest.fn(async (_user, data) => data)
}));
const db = require('../../src/config/database');
const controller = require('../../src/controllers/analytics.controller');
const cache = require('../../src/utils/cache');
const AnalyticsCache = require('../../src/services/analyticsCache');
const rotation = require('../../src/services/insightRotation');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function request(query = {}, id = 'owner', insightWarmup = false) {
  const res = { json: x => x, status: jest.fn().mockReturnThis() };
  const payload = await controller.getRecommendationSummary({ user: { id }, query, insightWarmup }, res);
  expect(res.status).not.toHaveBeenCalled();
  return payload;
}

let finish, reject, shared;
beforeEach(() => {
  cache.flush();
  shared = new Map();
  db.query.mockReset().mockImplementation(async (sql, params = []) => {
    if (sql.includes('INSERT INTO analytics_cache')) shared.set(params[2], JSON.parse(params[3]));
    if (sql.includes('SELECT data, expires_at')) {
      const data = shared.get(params[1]);
      return { rows: data ? [{ data: structuredClone(data) }] : [] };
    }
    if (sql.includes('DELETE FROM analytics_cache')) shared.clear();
    if (sql.includes('UPDATE analytics_cache')) {
      if (shared.get(params[1])?.analysisDate !== params[3]) return { rowCount: 0 };
      shared.set(params[1], JSON.parse(params[2]));
      return { rowCount: 1 };
    }
    return { rows: sql.includes('AS total_trades') ? [{ total_trades: 10 }] : [] };
  });
  jest.spyOn(controller, 'loadEdgeWindow').mockResolvedValue({});
  jest.spyOn(controller, 'buildEdgeInsights').mockReturnValue([{ type: 'edge', body: 'facts' }]);
  jest.spyOn(controller, 'computeDossierInsights').mockResolvedValue([]);
  jest.spyOn(controller, 'computeOpenPositionInsights').mockResolvedValue([]);
  jest.spyOn(controller, 'shouldUseAIEnrichment').mockResolvedValue(true);
  jest.spyOn(controller, 'enrichInsightsWithAI').mockReturnValue(new Promise((resolve, fail) => {
    finish = resolve;
    reject = fail;
  }));
});
afterEach(() => jest.restoreAllMocks());

test('cold requests share one rewrite, then cache-only refresh returns the enriched result', async () => {
  const [a, b] = await Promise.all([request(), request()]);
  expect(a).toEqual(b);
  expect(a.summary.body).toBe('facts');
  expect(a.enrichmentPending).toBe(true);
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
  const refresh = { refreshSummary: a.analysisDate };
  expect(await request(refresh, 'other')).toEqual({ expired: true });
  expect(await request({ ...refresh, symbol: 'XYZ' })).toEqual({ expired: true });
  finish([{ type: 'edge', body: 'enriched' }]);
  await tick();
  const updated = await request(refresh);
  expect(updated.summary.body).toBe('enriched');
  expect(updated.enrichmentPending).toBeUndefined();
  expect(rotation.applyToSummary).toHaveBeenLastCalledWith('owner', expect.anything(), { record: false });
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
  const updates = db.query.mock.calls.filter(([sql]) => sql.includes('UPDATE analytics_cache'));
  expect(updates).toHaveLength(1);
  expect(updates[0][1][3]).toBe(a.analysisDate);
});

test('invalidating during a rewrite cannot resurrect the old entry', async () => {
  const data = await request();
  await AnalyticsCache.invalidate('owner');
  finish([{ body: 'obsolete' }]);
  await tick();
  expect(await request({ refreshSummary: data.analysisDate })).toEqual({ expired: true });
  expect(db.query.mock.calls.some(([sql]) => sql.includes('UPDATE analytics_cache'))).toBe(false);
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
});

test('model failure keeps the computed facts without retrying on refresh', async () => {
  const data = await request();
  reject(new Error('offline'));
  await tick();
  const ready = await request({ refreshSummary: data.analysisDate });
  expect(ready.summary.body).toBe('facts');
  expect(ready.enrichmentPending).toBeUndefined();
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
});

test('warmer waits for the rewrite without recording an impression', async () => {
  let complete = false;
  const warming = request({}, 'owner', true).then(x => { complete = true; return x; });
  await tick();
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
  expect(complete).toBe(false);
  finish([{ body: 'ready' }]);
  expect((await warming).summary.body).toBe('ready');
  expect(rotation.applyToSummary).toHaveBeenLastCalledWith('owner', expect.anything(), { record: false });
});

test('a second worker sees pending and ready states without caching preliminary facts', async () => {
  const first = await request();
  const refresh = { refreshSummary: first.analysisDate };
  const origin = cache.data;
  // Switch only the memory cache. PostgreSQL holds serialized copies, so
  // the second worker has neither the original object nor its WeakMap entry.
  cache.data = {};
  try {
    expect(await request(refresh)).toMatchObject({ enrichmentPending: true });
    expect(await request()).toMatchObject({ enrichmentPending: true });
    expect(Object.keys(cache.data)).toHaveLength(0);
    cache.data = origin;
    finish([{ body: 'published' }]);
    await tick();
    cache.data = {};
    expect((await request(refresh)).summary.body).toBe('published');
    expect((await request()).summary.body).toBe('published');
    expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
  } finally {
    cache.data = origin;
  }
});

test('a newer shared generation supersedes a local hit and blocks a late rewrite', async () => {
  const first = await request();
  const [key] = shared.keys();
  shared.set(key, { analysisDate: 'newer', summary: { body: 'new' } });
  expect(await request({ refreshSummary: first.analysisDate })).toEqual({ expired: true });
  finish([{ body: 'obsolete' }]);
  await tick();
  expect((await request()).summary.body).toBe('new');
  expect(controller.enrichInsightsWithAI).toHaveBeenCalledTimes(1);
});

test('an unchanged rewrite clears the shared pending flag', async () => {
  const first = await request();
  finish(first.summaries);
  await tick();
  const result = await request({ refreshSummary: first.analysisDate });
  expect(result.enrichmentPending).toBeUndefined();
  expect(result.summary.body).toBe('facts');
});
