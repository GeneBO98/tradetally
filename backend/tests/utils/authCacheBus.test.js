// Cross-process auth cache invalidation over Postgres LISTEN/NOTIFY.

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.AUTH_USER_CACHE_TTL_MS = '30000';

const { EventEmitter } = require('events');

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  connect: jest.fn()
}));

const db = require('../../src/config/database');
const authCacheBus = require('../../src/utils/authCacheBus');
const {
  findActiveUserForAuth,
  clearAuthUserCache,
  startAuthCacheInvalidation,
  stopAuthCacheInvalidation
} = require('../../src/middleware/auth');

const USER_ID = '00000000-0000-4000-8000-000000000001';

function createListenClient() {
  const client = new EventEmitter();
  client.query = jest.fn().mockResolvedValue({ rows: [] });
  client.release = jest.fn();
  return client;
}

function notify(client, payload) {
  client.emit('notification', {
    channel: authCacheBus.CHANNEL,
    payload: JSON.stringify(payload)
  });
}

describe('auth cache invalidation bus', () => {
  let sessionVersion;

  beforeEach(async () => {
    jest.clearAllMocks();
    await stopAuthCacheInvalidation();
    clearAuthUserCache();
    sessionVersion = 0;
    db.query.mockImplementation(async (sql) => {
      if (/pg_notify/.test(sql)) return { rows: [] };
      return { rows: [{ id: USER_ID, is_active: true, session_version: sessionVersion }] };
    });
  });

  afterAll(async () => {
    await stopAuthCacheInvalidation();
  });

  function userLookups() {
    return db.query.mock.calls.filter(([sql]) => /FROM users/.test(sql)).length;
  }

  test('does nothing and keeps caching when never started (tests, scripts, standby)', async () => {
    clearAuthUserCache(USER_ID);
    expect(db.query.mock.calls.some(([sql]) => /pg_notify/.test(sql))).toBe(false);

    await findActiveUserForAuth(USER_ID);
    await findActiveUserForAuth(USER_ID);
    expect(userLookups()).toBe(1);
  });

  test('a revocation in another process evicts this process\'s cached user', async () => {
    const client = createListenClient();
    db.connect.mockResolvedValue(client);
    await startAuthCacheInvalidation();
    expect(client.query).toHaveBeenCalledWith(`LISTEN ${authCacheBus.CHANNEL}`);
    expect(authCacheBus.getState()).toBe('ready');

    expect((await findActiveUserForAuth(USER_ID)).session_version).toBe(0);

    // Another process bumps session_version and broadcasts.
    sessionVersion = 1;
    notify(client, { origin: 'other-process', user_id: USER_ID });

    expect((await findActiveUserForAuth(USER_ID)).session_version).toBe(1);
    expect(userLookups()).toBe(2);
  });

  test('local clears are broadcast, and this process ignores its own echo', async () => {
    const client = createListenClient();
    db.connect.mockResolvedValue(client);
    await startAuthCacheInvalidation();

    clearAuthUserCache(USER_ID);
    const publishCall = db.query.mock.calls.find(([sql]) => /pg_notify/.test(sql));
    expect(publishCall[1][0]).toBe(authCacheBus.CHANNEL);
    const payload = JSON.parse(publishCall[1][1]);
    expect(payload.user_id).toBe(USER_ID);

    await findActiveUserForAuth(USER_ID);
    notify(client, payload); // our own NOTIFY comes back to us
    await findActiveUserForAuth(USER_ID);
    expect(userLookups()).toBe(1);
  });

  test('bypasses the cache while the listener is down, then resumes after reconnecting', async () => {
    jest.useFakeTimers();
    try {
      const first = createListenClient();
      db.connect.mockResolvedValueOnce(first);
      await startAuthCacheInvalidation();

      first.emit('error', new Error('connection reset'));
      expect(authCacheBus.getState()).toBe('down');
      expect(authCacheBus.isCacheSafe()).toBe(false);
      expect(first.release).toHaveBeenCalled();

      await findActiveUserForAuth(USER_ID);
      await findActiveUserForAuth(USER_ID);
      expect(userLookups()).toBe(2);

      const second = createListenClient();
      db.connect.mockResolvedValueOnce(second);
      await jest.advanceTimersByTimeAsync(1000);
      expect(authCacheBus.getState()).toBe('ready');

      await findActiveUserForAuth(USER_ID);
      await findActiveUserForAuth(USER_ID);
      expect(userLookups()).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test('bypasses the cache when the listener cannot connect at boot', async () => {
    jest.useFakeTimers();
    try {
      db.connect.mockRejectedValue(new Error('ECONNREFUSED'));
      await startAuthCacheInvalidation();
      expect(authCacheBus.isCacheSafe()).toBe(false);

      await findActiveUserForAuth(USER_ID);
      await findActiveUserForAuth(USER_ID);
      expect(userLookups()).toBe(2);
    } finally {
      await stopAuthCacheInvalidation();
      jest.useRealTimers();
    }
  });
});
