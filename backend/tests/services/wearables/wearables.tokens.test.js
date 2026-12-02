// Token refresh: both providers rotate single-use refresh tokens, so the
// refresh runs under a row lock and the new pair is written in the same
// transaction. A rejected refresh marks the connection for reconnect.

jest.mock('../../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn(), delete: jest.fn() }));

const db = require('../../../src/config/database');
const axios = require('axios');
const encryptionService = require('../../../src/services/brokerSync/encryptionService');
const connections = require('../../../src/services/wearables/wearableConnections');
const ouraClient = require('../../../src/services/wearables/ouraClient');
const whoopClient = require('../../../src/services/wearables/whoopClient');

let txClient;

beforeEach(() => {
  jest.clearAllMocks();
  encryptionService.encryptionKey = 'k'.repeat(64);
  txClient = { query: jest.fn() };
  db.withTransaction.mockImplementation(async (fn) => fn(txClient));
});

function lockedRow(overrides = {}) {
  return {
    id: 'conn-1',
    status: 'active',
    access_token: encryptionService.encrypt('old-access'),
    refresh_token: encryptionService.encrypt('old-refresh'),
    token_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
    ...overrides
  };
}

describe('getFreshAccessToken', () => {
  test('returns the stored token without refreshing while it is valid', async () => {
    txClient.query.mockResolvedValueOnce({ rows: [lockedRow()] });
    const refreshFn = jest.fn();

    await expect(connections.getFreshAccessToken('conn-1', refreshFn)).resolves.toEqual({ accessToken: 'old-access' });

    expect(txClient.query.mock.calls[0][0]).toMatch(/FOR UPDATE/);
    expect(refreshFn).not.toHaveBeenCalled();
  });

  test('refreshes an expiring token and persists the rotated pair, encrypted, in the same transaction', async () => {
    txClient.query
      .mockResolvedValueOnce({ rows: [lockedRow({ token_expires_at: new Date(Date.now() + 30 * 1000).toISOString() })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const refreshFn = jest.fn().mockResolvedValue({
      accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600, scope: 'offline read:sleep'
    });

    await expect(connections.getFreshAccessToken('conn-1', refreshFn)).resolves.toEqual({ accessToken: 'new-access' });

    expect(refreshFn).toHaveBeenCalledWith('old-refresh');
    const [sql, params] = txClient.query.mock.calls[1];
    expect(sql).toMatch(/UPDATE wearable_connections/);
    expect(params[0]).toBe('conn-1');
    expect(encryptionService.decrypt(params[1])).toBe('new-access');
    expect(encryptionService.decrypt(params[2])).toBe('new-refresh');
    expect(params[3].getTime()).toBeGreaterThan(Date.now() + 3500 * 1000);
    expect(params[4]).toBe('offline read:sleep');
  });

  test('force refreshes a token the API rejected even if it looks unexpired', async () => {
    txClient.query
      .mockResolvedValueOnce({ rows: [lockedRow()] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const refreshFn = jest.fn().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 });

    await connections.getFreshAccessToken('conn-1', refreshFn, { force: true });

    expect(refreshFn).toHaveBeenCalledTimes(1);
  });

  test('a rejected refresh marks the connection for reconnect instead of retrying', async () => {
    txClient.query
      .mockResolvedValueOnce({ rows: [lockedRow({ token_expires_at: new Date(Date.now() - 1000).toISOString() })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    const err = new Error('rejected');
    err.code = 'reauth_required';
    const refreshFn = jest.fn().mockRejectedValue(err);

    await expect(connections.getFreshAccessToken('conn-1', refreshFn)).resolves.toEqual({ reauthRequired: true });

    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(txClient.query.mock.calls[1][0]).toMatch(/status = 'reauth_required'/);
  });

  test('a transient refresh failure propagates and leaves the stored tokens alone', async () => {
    txClient.query.mockResolvedValueOnce({ rows: [lockedRow({ token_expires_at: new Date(Date.now() - 1000).toISOString() })] });
    const refreshFn = jest.fn().mockRejectedValue(new Error('network down'));

    await expect(connections.getFreshAccessToken('conn-1', refreshFn)).rejects.toThrow('network down');
    expect(txClient.query).toHaveBeenCalledTimes(1);
  });

  test('a connection already needing reconnect is not refreshed', async () => {
    txClient.query.mockResolvedValueOnce({ rows: [lockedRow({ status: 'reauth_required' })] });
    const refreshFn = jest.fn();
    await expect(connections.getFreshAccessToken('conn-1', refreshFn)).resolves.toEqual({ reauthRequired: true });
    expect(refreshFn).not.toHaveBeenCalled();
  });
});

describe('provider refresh requests', () => {
  test('Oura refresh posts a form-encoded refresh_token grant', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'a', refresh_token: 'r', expires_in: 86400, token_type: 'bearer' } });

    const tokens = await ouraClient.refreshAccessToken({ clientId: 'id', clientSecret: 'secret', refreshToken: 'rt' });

    expect(tokens).toEqual({ accessToken: 'a', refreshToken: 'r', expiresIn: 86400, scope: null });
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.ouraring.com/oauth/token');
    expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(options.headers['User-Agent']).toBeTruthy();
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'id', client_secret: 'secret'
    });
  });

  test('WHOOP refresh asks for the offline scope so the refresh token rotates', async () => {
    axios.post.mockResolvedValueOnce({
      data: { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'offline read:sleep', token_type: 'bearer' }
    });

    await whoopClient.refreshAccessToken({ clientId: 'id', clientSecret: 'secret', refreshToken: 'rt' });

    const [url, body] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.prod.whoop.com/oauth/oauth2/token');
    expect(new URLSearchParams(body).get('scope')).toBe('offline');
  });

  test('invalid_grant maps to a reauth error; server errors do not', async () => {
    axios.post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'invalid_grant' } } });
    await expect(whoopClient.refreshAccessToken({ clientId: 'i', clientSecret: 's', refreshToken: 'r' }))
      .rejects.toMatchObject({ code: 'reauth_required' });

    axios.post.mockRejectedValueOnce({ response: { status: 503 } });
    await expect(ouraClient.refreshAccessToken({ clientId: 'i', clientSecret: 's', refreshToken: 'r' }))
      .rejects.toMatchObject({ name: 'WearableApiError', status: 503 });
  });

  test('token errors never echo token values', async () => {
    axios.post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'invalid_grant', refresh_token: 'secret-rt' } } });
    await expect(ouraClient.refreshAccessToken({ clientId: 'i', clientSecret: 's', refreshToken: 'secret-rt' }))
      .rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret-rt') }));
  });
});

describe('sync lease fencing (review #2)', () => {
  test('a run whose lease was taken over gets lockLost and never refreshes', async () => {
    txClient.query.mockResolvedValueOnce({ rows: [lockedRow({ sync_lock_token: 'newer-lease', token_expires_at: null })] });
    const refreshFn = jest.fn();

    await expect(connections.getFreshAccessToken('conn-1', refreshFn, { force: true, lockToken: 'old-lease' }))
      .resolves.toEqual({ lockLost: true });
    expect(refreshFn).not.toHaveBeenCalled();
    expect(txClient.query).toHaveBeenCalledTimes(1);
  });

  test('the lease holder extends its lease when it takes a token', async () => {
    txClient.query
      .mockResolvedValueOnce({ rows: [lockedRow({ sync_lock_token: 'lease-1' })] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });

    await expect(connections.getFreshAccessToken('conn-1', jest.fn(), { lockToken: 'lease-1' }))
      .resolves.toEqual({ accessToken: 'old-access' });
    expect(txClient.query.mock.calls[1][0]).toMatch(/SET sync_lock_until = NOW\(\)/);
  });

  test('claiming stores a fresh lease token; a reconnect clears it', async () => {
    db.query.mockResolvedValue({ rows: [{ id: 'conn-1', sync_lock_token: 'x' }] });
    await connections.claimSyncLease('conn-1');
    expect(db.query.mock.calls[0][0]).toMatch(/sync_lock_token = \$3::uuid/);
    expect(db.query.mock.calls[0][1][2]).toMatch(/^[0-9a-f-]{36}$/);

    await connections.saveTokens('user-1', 'oura', { accessToken: 'a', refreshToken: 'r', expiresIn: 60 });
    expect(db.query.mock.calls[1][0]).toMatch(/sync_lock_until = NULL,\s+sync_lock_token = NULL/);
  });

  test('results only apply (and only release the lease) for the current holder', async () => {
    db.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await connections.recordSyncSuccess('conn-1', '2026-12-01', 'lease-1');
    await connections.recordSyncFailure('conn-1', 'error', 'x', { lockToken: 'lease-1' });
    for (const [sql, params] of db.query.mock.calls) {
      expect(sql).toMatch(/sync_lock_token = \$\d::uuid\)/);
      expect(params).toContain('lease-1');
    }
  });
});

describe('holdsLease (astra #4)', () => {
  test('locks the connection row and compares the lease token', async () => {
    const client = { query: jest.fn().mockResolvedValueOnce({ rows: [{ sync_lock_token: 'lease-1' }] }).mockResolvedValueOnce({ rows: [{ sync_lock_token: null }] }).mockResolvedValueOnce({ rows: [] }) };
    await expect(connections.holdsLease(client, 'conn-1', 'lease-1')).resolves.toBe(true);
    await expect(connections.holdsLease(client, 'conn-1', 'lease-1')).resolves.toBe(false); // reconnect cleared it
    await expect(connections.holdsLease(client, 'conn-1', 'lease-1')).resolves.toBe(false); // disconnected
    expect(client.query.mock.calls[0][0]).toMatch(/FOR UPDATE/);
  });
});
