// Sync flow: lease, incremental window, 401 -> forced refresh, idempotent
// sourced upserts, trade correlation after writes, daily job Pro filtering,
// disconnect revoke.

jest.mock('../../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));
jest.mock('../../../src/services/tierService', () => ({
  isProUser: jest.fn(),
  filterProUserIds: jest.fn()
}));
jest.mock('../../../src/services/wearables/wearableConnections', () => ({
  claimSyncLease: jest.fn(),
  getFreshAccessToken: jest.fn(),
  holdsLease: jest.fn(),
  recordSyncSuccess: jest.fn(),
  recordSyncFailure: jest.fn(),
  findForUser: jest.fn(),
  deleteForUser: jest.fn(),
  listActiveConnections: jest.fn(),
  listForUser: jest.fn(),
  saveTokens: jest.fn()
}));
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn(), delete: jest.fn() }));

const db = require('../../../src/config/database');
const axios = require('axios');
const TierService = require('../../../src/services/tierService');
const connections = require('../../../src/services/wearables/wearableConnections');
const healthDataService = require('../../../src/services/healthDataService');
const wearables = require('../../../src/services/wearables');

let txClient;
const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n) => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.WHOOP_CLIENT_ID = 'whoop-client';
  process.env.WHOOP_CLIENT_SECRET = 'whoop-secret';
  process.env.WHOOP_REDIRECT_URI = 'https://app.example.com/api/wearables/whoop/callback';
  process.env.OURA_CLIENT_ID = 'oura-client';
  process.env.OURA_CLIENT_SECRET = 'oura-secret';
  process.env.OURA_REDIRECT_URI = 'https://app.example.com/api/wearables/oura/callback';
  process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(64);
  txClient = { query: jest.fn().mockResolvedValue({ rows: [{ inserted: true }] }) };
  db.withTransaction.mockImplementation(async (fn) => fn(txClient));
  // correlateHealthWithTradesForUser: trades, heart rate, sleep -> nothing to update
  db.query.mockResolvedValue({ rows: [] });
  connections.getFreshAccessToken.mockResolvedValue({ accessToken: 'access-1' });
  connections.holdsLease.mockResolvedValue(true);
});

const whoopSleep = {
  id: 'sleep-1',
  cycle_id: 1,
  start: `${daysAgo(1)}T03:00:00.000Z`,
  end: `${daysAgo(1)}T11:00:00.000Z`,
  timezone_offset: '-05:00',
  nap: false,
  score_state: 'SCORED',
  score: {
    stage_summary: { total_light_sleep_time_milli: 14400000, total_slow_wave_sleep_time_milli: 7200000, total_rem_sleep_time_milli: 3600000 },
    sleep_performance_percentage: 85
  }
};

function mockWhoopApi({ sleeps = [whoopSleep], recoveries = [], cycles = [] } = {}) {
  axios.get.mockImplementation(async (url) => {
    if (url.endsWith('/v2/activity/sleep')) return { data: { records: sleeps } };
    if (url.endsWith('/v2/recovery')) return { data: { records: recoveries } };
    if (url.endsWith('/v2/cycle')) return { data: { records: cycles } };
    throw new Error(`unexpected ${url}`);
  });
}

describe('syncConnection', () => {
  test('skips when another sync holds the lease', async () => {
    connections.claimSyncLease.mockResolvedValue(null);
    await expect(wearables.syncConnection('conn-1')).resolves.toEqual({ status: 'busy' });
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('first sync backfills 30 days, writes sourced rows and correlates trades', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    mockWhoopApi();

    const result = await wearables.syncConnection('conn-1');

    expect(result).toMatchObject({ status: 'success', inserted: 1, updated: 0, skipped: 0 });
    const [, firstParams] = axios.get.mock.calls[0];
    expect(firstParams.params.start).toBe(`${daysAgo(31)}T00:00:00.000Z`);
    expect(axios.get.mock.calls[0][1].headers.Authorization).toBe('Bearer access-1');

    const [sql, params] = txClient.query.mock.calls[0];
    expect(sql).toMatch(/WHERE health_data\.source = EXCLUDED\.source/);
    expect(params).toEqual(['user-1', daysAgo(1), 'sleep', 7, expect.any(String), 'whoop']);
    expect(JSON.parse(params[4])).toMatchObject({ sleepQuality: 0.85 });

    // The same correlation the mobile app triggers ran for this user, limited
    // to trades from the sync window on.
    expect(db.query.mock.calls[0][0]).toMatch(/AND trade_date >= \$2/);
    expect(db.query.mock.calls[0][1]).toEqual(['user-1', daysAgo(30)]);
    expect(db.query.mock.calls[1][1]).toEqual(['user-1', ['heart_rate', 'heartRate'], daysAgo(30)]);
    expect(db.query.mock.calls[2][1]).toEqual(['user-1', daysAgo(30)]);
    expect(connections.recordSyncSuccess).toHaveBeenCalledWith('conn-1', today, null);
  });

  test('incremental sync re-reads three days before the last synced day', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: daysAgo(1) });
    mockWhoopApi({ sleeps: [] });

    await wearables.syncConnection('conn-1');

    expect(axios.get.mock.calls[0][1].params.start).toBe(`${daysAgo(5)}T00:00:00.000Z`);
  });

  test('no writes means no trade correlation', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    mockWhoopApi({ sleeps: [] });

    const result = await wearables.syncConnection('conn-1');

    expect(result).toMatchObject({ status: 'success', inserted: 0, updated: 0 });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('a 401 forces one token refresh and retries', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    connections.getFreshAccessToken
      .mockResolvedValueOnce({ accessToken: 'stale' })
      .mockResolvedValue({ accessToken: 'fresh' });
    let first = true;
    axios.get.mockImplementation(async (url, options) => {
      if (first) {
        first = false;
        expect(options.headers.Authorization).toBe('Bearer stale');
        const err = new Error('unauthorized');
        err.response = { status: 401, headers: {} };
        throw err;
      }
      return { data: { records: [] } };
    });

    const result = await wearables.syncConnection('conn-1');

    expect(result.status).toBe('success');
    expect(connections.getFreshAccessToken).toHaveBeenCalledWith('conn-1', expect.any(Function), { force: true, lockToken: null });
    expect(axios.get.mock.calls[1][1].headers.Authorization).toBe('Bearer fresh');
  });

  test('a revoked grant records reauth_required', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    connections.getFreshAccessToken.mockResolvedValue({ reauthRequired: true });

    const result = await wearables.syncConnection('conn-1');

    expect(result).toEqual({ status: 'reauth_required' });
    expect(connections.recordSyncFailure).toHaveBeenCalledWith('conn-1', 'reauth_required', expect.any(String), { lockToken: null, markReauth: false });
    expect(connections.recordSyncSuccess).not.toHaveBeenCalled();
  });

  test('provider errors are recorded without leaking details', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    axios.get.mockRejectedValue({ response: { status: 500, headers: {} } });

    const result = await wearables.syncConnection('conn-1');

    expect(result).toEqual({ status: 'error' });
    expect(connections.recordSyncFailure).toHaveBeenCalledWith('conn-1', 'error', 'WHOOP sync failed. Try again later.', { lockToken: null });
  });

  test('Oura sync sends a User-Agent, pages with next_token and chunks heart rate requests', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-2', user_id: 'user-1', provider: 'oura', last_synced_through: null });
    const calls = [];
    axios.get.mockImplementation(async (url, options) => {
      calls.push({ url, params: options.params });
      expect(options.headers['User-Agent']).toBeTruthy();
      if (url.endsWith('/daily_sleep') && !options.params.next_token) {
        return { data: { data: [{ id: 'a', day: daysAgo(2), score: 70 }], next_token: 'page-2' } };
      }
      return { data: { data: [], next_token: null } };
    });

    await wearables.syncConnection('conn-2');

    const dailySleepCalls = calls.filter((c) => c.url.endsWith('/daily_sleep'));
    expect(dailySleepCalls).toHaveLength(2);
    expect(dailySleepCalls[1].params.next_token).toBe('page-2');
    const hrCalls = calls.filter((c) => c.url.endsWith('/heartrate'));
    expect(hrCalls.length).toBeGreaterThanOrEqual(5); // 31 days in 7-day chunks
    expect(hrCalls[0].params.start_datetime).toBe(`${daysAgo(30)}T00:00:00Z`);
  });
});

describe('partial grants', () => {
  test('Oura: a denied heart rate or readiness scope does not fail the sleep sync', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-2', user_id: 'user-1', provider: 'oura', last_synced_through: null });
    const hrCalls = [];
    axios.get.mockImplementation(async (url) => {
      if (url.endsWith('/heartrate')) {
        hrCalls.push(url);
        throw { response: { status: 403, headers: {} } };
      }
      if (url.endsWith('/daily_readiness')) throw { response: { status: 403, headers: {} } };
      if (url.endsWith('/sleep')) {
        return { data: { data: [{ id: 's', day: daysAgo(1), type: 'long_sleep', total_sleep_duration: 27000, lowest_heart_rate: 50, average_hrv: 40 }], next_token: null } };
      }
      return { data: { data: [], next_token: null } };
    });

    const result = await wearables.syncConnection('conn-2');

    expect(result).toMatchObject({ status: 'success', inserted: 2 });
    expect(hrCalls).toHaveLength(1);
    expect(connections.getFreshAccessToken).not.toHaveBeenCalledWith('conn-2', expect.any(Function), expect.objectContaining({ force: true }));
  });

  test('a denied sleep scope still fails the sync', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-2', user_id: 'user-1', provider: 'oura', last_synced_through: null });
    axios.get.mockRejectedValue({ response: { status: 403, headers: {} } });

    await expect(wearables.syncConnection('conn-2')).resolves.toEqual({ status: 'error' });
  });

  test('WHOOP: missing cycle access keeps sleep and recovery', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null });
    axios.get.mockImplementation(async (url) => {
      if (url.endsWith('/v2/activity/sleep')) return { data: { records: [whoopSleep] } };
      if (url.endsWith('/v2/recovery')) {
        return { data: { records: [{ cycle_id: 1, sleep_id: 'sleep-1', score_state: 'SCORED', score: { resting_heart_rate: 55, hrv_rmssd_milli: 60, recovery_score: 80 } }] } };
      }
      throw { response: { status: 403, headers: {} } };
    });

    const result = await wearables.syncConnection('conn-1');

    expect(result).toMatchObject({ status: 'success', inserted: 2 });
  });
});

describe('idempotent sourced upserts', () => {
  test('daily rows use the per-day key and only update rows from the same source', async () => {
    const client = { query: jest.fn().mockResolvedValueOnce({ rows: [{ inserted: false }] }).mockResolvedValueOnce({ rows: [] }) };

    const result = await healthDataService.upsertSourcedHealthData(client, 'user-1', [
      { date: '2026-11-20', type: 'sleep', value: 7, metadata: { sleepQuality: 0.8 } },
      { date: '2026-11-20', type: 'heart_rate', value: 50, metadata: { hrv: 40 } }
    ], 'oura');

    expect(result).toEqual({ inserted: 0, updated: 1, skipped: 1 });
    const [sql] = client.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(user_id, data_type, date\)\s+WHERE timestamp IS NULL/);
    expect(sql).toMatch(/WHERE health_data\.source = EXCLUDED\.source/);
  });

  test('time-series samples are batched, deduplicated by timestamp and keyed on timestamp', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [{ inserted: true }, { inserted: false }] }) };

    const result = await healthDataService.upsertSourcedHealthData(client, 'user-1', [
      { date: '2026-11-20', type: 'heart_rate', value: 70, timestamp: '2026-11-20T14:00:00+00:00' },
      { date: '2026-11-20', type: 'heart_rate', value: 71, timestamp: '2026-11-20T14:00:00.000Z' },
      { date: '2026-11-20', type: 'heart_rate', value: 75, timestamp: '2026-11-20T14:05:00Z' }
    ], 'oura');

    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(user_id, data_type, timestamp\)\s+WHERE timestamp IS NOT NULL/);
    expect(sql).toMatch(/WHERE health_data\.source = EXCLUDED\.source/);
    expect(params[0]).toBe('user-1');
    expect(params[2]).toBe('oura');
    expect(params[4]).toEqual([71, 75]);
    expect(params[6]).toEqual(['2026-11-20T14:00:00.000Z', '2026-11-20T14:05:00.000Z']);
    expect(result).toEqual({ inserted: 1, updated: 1, skipped: 0 });
  });

  test('a source is required', async () => {
    await expect(healthDataService.upsertSourcedHealthData({ query: jest.fn() }, 'u', [], null)).rejects.toThrow();
  });

  test('app submissions keep their statements and take ownership of the row', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [{ inserted: false }] }) };
    await healthDataService.upsertHealthDataPoints(client, 'user-1', [{ date: '2026-11-20', type: 'sleep', value: 7 }]);
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).toMatch(/source = NULL/);
    expect(sql).not.toMatch(/EXCLUDED\.source/);
    expect(params).toHaveLength(5);
  });
});

describe('daily job', () => {
  test('syncs only Pro owners, one connection at a time', async () => {
    connections.listActiveConnections.mockResolvedValue([
      { id: 'c-pro', user_id: 'pro-1', provider: 'whoop' },
      { id: 'c-free', user_id: 'free-1', provider: 'whoop' }
    ]);
    TierService.filterProUserIds.mockResolvedValue(['pro-1']);
    connections.claimSyncLease.mockResolvedValue({ id: 'c-pro', user_id: 'pro-1', provider: 'whoop', last_synced_through: daysAgo(1) });
    mockWhoopApi({ sleeps: [] });

    const results = await wearables.runDailySync();

    expect(connections.listActiveConnections).toHaveBeenCalledWith(['oura', 'whoop']);
    expect(connections.claimSyncLease).toHaveBeenCalledTimes(1);
    expect(connections.claimSyncLease).toHaveBeenCalledWith('c-pro');
    expect(results).toEqual({ attempted: 1, succeeded: 1, failed: 0, skippedNotPro: 1, busy: 0 });
  });
});

describe('disconnect', () => {
  test('revokes the WHOOP grant and deletes the connection', async () => {
    connections.findForUser.mockResolvedValue({ id: 'conn-1', provider: 'whoop', status: 'active' });
    connections.deleteForUser.mockResolvedValue(true);
    axios.delete.mockResolvedValue({ status: 204 });

    await expect(wearables.disconnect('user-1', 'whoop')).resolves.toEqual({ removed: true, revoked: true });

    const [url, options] = axios.delete.mock.calls[0];
    expect(url).toBe('https://api.prod.whoop.com/developer/v2/user/access');
    expect(options.headers.Authorization).toBe('Bearer access-1');
    expect(connections.deleteForUser).toHaveBeenCalledWith('user-1', 'whoop');
  });

  test('revokes the Oura token best-effort; a failed revoke still disconnects', async () => {
    connections.findForUser.mockResolvedValue({ id: 'conn-2', provider: 'oura', status: 'active' });
    connections.deleteForUser.mockResolvedValue(true);
    axios.post.mockRejectedValue({ response: { status: 500 } });

    await expect(wearables.disconnect('user-1', 'oura')).resolves.toEqual({ removed: true, revoked: false });
    expect(axios.post.mock.calls[0][0]).toBe('https://api.ouraring.com/oauth/revoke');
    expect(axios.post.mock.calls[0][2].params).toEqual({ access_token: 'access-1' });
  });

  test('revokes the Oura token with POST (GET answers 405) (review #12)', async () => {
    connections.findForUser.mockResolvedValue({ id: 'conn-2', provider: 'oura', status: 'active' });
    connections.deleteForUser.mockResolvedValue(true);
    axios.post.mockResolvedValue({ status: 200 });

    await expect(wearables.disconnect('user-1', 'oura')).resolves.toEqual({ removed: true, revoked: true });
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalledWith('https://api.ouraring.com/oauth/revoke', null, expect.objectContaining({ params: { access_token: 'access-1' } }));
  });
});

describe('review fixes', () => {
  function unauthorized() {
    const err = new Error('unauthorized');
    err.response = { status: 401, headers: {} };
    return err;
  }

  test('sleep that ends this morning east of UTC is kept, not dropped until UTC midnight (#5)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: daysAgo(1) });
    const tomorrow = daysAgo(-1);
    // Woke at 07:00 in Tokyo: 22:00 UTC on today's UTC date, local date tomorrow.
    mockWhoopApi({
      sleeps: [{ ...whoopSleep, id: 'sleep-tokyo', start: `${today}T14:00:00.000Z`, end: `${today}T22:00:00.000Z`, timezone_offset: '+09:00' }]
    });

    const result = await wearables.syncConnection('conn-1');

    expect(result).toMatchObject({ status: 'success', inserted: 1 });
    expect(txClient.query.mock.calls[0][1].slice(0, 3)).toEqual(['user-1', tomorrow, 'sleep']);
    // Progress is still recorded as today's UTC date.
    expect(connections.recordSyncSuccess).toHaveBeenCalledWith('conn-1', today, null);
  });

  test('Oura: the local day ahead of UTC is requested and kept (#5)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-2', user_id: 'user-1', provider: 'oura', last_synced_through: daysAgo(1) });
    const tomorrow = daysAgo(-1);
    const calls = [];
    axios.get.mockImplementation(async (url, options) => {
      calls.push({ url, params: options.params });
      if (url.endsWith('/sleep')) {
        return { data: { data: [{ id: 's', day: tomorrow, type: 'long_sleep', total_sleep_duration: 27000, lowest_heart_rate: 50 }], next_token: null } };
      }
      return { data: { data: [], next_token: null } };
    });

    await wearables.syncConnection('conn-2');

    // end_date may be exclusive, so it reaches past the local day we keep.
    expect(calls.find((c) => c.url.endsWith('/sleep')).params.end_date).toBe(daysAgo(-2));
    const sleepRow = txClient.query.mock.calls.find(([, params]) => params[2] === 'sleep');
    expect(sleepRow[1][1]).toBe(tomorrow);
  });

  test('a required collection still refused after a fresh token marks the connection reauth_required (#8)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null, sync_lock_token: 'lease-1' });
    connections.getFreshAccessToken.mockResolvedValue({ accessToken: 'fresh' });
    axios.get.mockRejectedValue(unauthorized());

    const result = await wearables.syncConnection('conn-1');

    expect(result).toEqual({ status: 'reauth_required' });
    expect(connections.recordSyncFailure).toHaveBeenCalledWith('conn-1', 'reauth_required', expect.any(String), { lockToken: 'lease-1', markReauth: true });
  });

  test('401s from collections the grant lacks force at most one token rotation per run (#8)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-2', user_id: 'user-1', provider: 'oura', last_synced_through: daysAgo(1) });
    axios.get.mockImplementation(async (url) => {
      if (url.endsWith('/daily_readiness') || url.endsWith('/daily_stress') || url.endsWith('/heartrate')) throw unauthorized();
      return { data: { data: [], next_token: null } };
    });

    const result = await wearables.syncConnection('conn-2');

    expect(result.status).toBe('success');
    const forced = connections.getFreshAccessToken.mock.calls.filter(([, , options]) => options.force);
    expect(forced).toHaveLength(1);
  });

  test('a run whose lease was taken over (reconnect) stops and records nothing (#2)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null, sync_lock_token: 'lease-1' });
    connections.getFreshAccessToken.mockResolvedValue({ lockLost: true });
    mockWhoopApi();

    const result = await wearables.syncConnection('conn-1');

    expect(result).toEqual({ status: 'busy' });
    expect(connections.getFreshAccessToken).toHaveBeenCalledWith('conn-1', expect.any(Function), { force: false, lockToken: 'lease-1' });
    expect(axios.get).not.toHaveBeenCalled();
    expect(connections.recordSyncSuccess).not.toHaveBeenCalled();
    expect(connections.recordSyncFailure).not.toHaveBeenCalled();
  });

  test('success and failure records are fenced by the lease token (#2)', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null, sync_lock_token: 'lease-1' });
    mockWhoopApi({ sleeps: [] });

    await wearables.syncConnection('conn-1');

    expect(connections.recordSyncSuccess).toHaveBeenCalledWith('conn-1', today, 'lease-1');
  });
});

describe('health writes fenced by the lease (astra #4)', () => {
  test('a run that lost its lease while waiting on the provider writes no health data and does not correlate', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null, sync_lock_token: 'lease-1' });
    mockWhoopApi();
    connections.holdsLease.mockResolvedValue(false);

    const result = await wearables.syncConnection('conn-1');

    expect(result).toEqual({ status: 'busy' });
    expect(connections.holdsLease).toHaveBeenCalledWith(txClient, 'conn-1', 'lease-1');
    expect(txClient.query).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled(); // no trade correlation
    expect(connections.recordSyncSuccess).not.toHaveBeenCalled();
    expect(connections.recordSyncFailure).not.toHaveBeenCalled();
  });

  test('the lease check runs in the same transaction as the writes', async () => {
    connections.claimSyncLease.mockResolvedValue({ id: 'conn-1', user_id: 'user-1', provider: 'whoop', last_synced_through: null, sync_lock_token: 'lease-1' });
    mockWhoopApi();

    const result = await wearables.syncConnection('conn-1');

    expect(result.status).toBe('success');
    expect(connections.holdsLease.mock.calls[0][0]).toBe(txClient);
    expect(txClient.query).toHaveBeenCalled();
  });
});
