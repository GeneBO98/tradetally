process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(48);

jest.mock('axios', () => {
  const fn = jest.fn();
  fn.post = jest.fn();
  fn.get = jest.fn();
  return fn;
});
jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), logError: jest.fn(), warn: jest.fn() }));
jest.mock('../../../src/services/tierService', () => ({ filterProUserIds: jest.fn() }));
jest.mock('../../../src/utils/timezone', () => ({
  ...jest.requireActual('../../../src/utils/timezone'),
  getUserTimezone: jest.fn().mockResolvedValue('UTC')
}));
jest.mock('../../../src/services/exportSync/store', () => {
  const actual = jest.requireActual('../../../src/services/exportSync/store');
  const mocked = {};
  for (const key of Object.keys(actual)) {
    mocked[key] = typeof actual[key] === 'function' ? jest.fn(() => Promise.resolve()) : actual[key];
  }
  mocked.getAccessToken = actual.getAccessToken;
  mocked.getRefreshToken = actual.getRefreshToken;
  mocked.toConnection = actual.toConnection;
  mocked.LockLostError = actual.LockLostError;
  return mocked;
});
jest.mock('../../../src/services/exportSync/googleSheetsSync', () => ({
  ...jest.requireActual('../../../src/services/exportSync/googleSheetsSync'),
  provision: jest.fn(),
  syncBatch: jest.fn()
}));

const axios = require('axios');
const db = require('../../../src/config/database');
const TierService = require('../../../src/services/tierService');
const encryptionService = require('../../../src/services/brokerSync/encryptionService');
const store = require('../../../src/services/exportSync/store');
const googleSync = require('../../../src/services/exportSync/googleSheetsSync');
const service = require('../../../src/services/exportSync/exportSyncService');

function connectionFor(provider, overrides = {}) {
  return {
    id: 'conn-1',
    userId: 'user-1',
    provider,
    status: 'active',
    targetId: 'target-1',
    targetSubId: '0',
    tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    _accessTokenEncrypted: encryptionService.encrypt('access-1'),
    _refreshTokenEncrypted: encryptionService.encrypt('refresh-1'),
    lockToken: 'lock-1',
    ...overrides
  };
}

function httpError(status, data = {}) {
  const error = new Error(`Request failed with status code ${status}`);
  error.response = { status, data, headers: {} };
  return error;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GOOGLE_SHEETS_CLIENT_ID = 'gid';
  process.env.GOOGLE_SHEETS_CLIENT_SECRET = 'gsecret';
  process.env.GOOGLE_SHEETS_REDIRECT_URI = 'https://api.example.com/api/export-sync/google_sheets/callback';
  process.env.NOTION_CLIENT_ID = 'nid';
  process.env.NOTION_CLIENT_SECRET = 'nsecret';
  process.env.NOTION_REDIRECT_URI = 'https://api.example.com/api/export-sync/notion/callback';
  process.env.FRONTEND_URL = 'https://app.example.com';
  TierService.filterProUserIds.mockResolvedValue(['user-1']);
});

describe('status when unconfigured', () => {
  test('returns enabled: false without touching the database', async () => {
    delete process.env.GOOGLE_SHEETS_CLIENT_ID;
    delete process.env.NOTION_CLIENT_ID;
    await expect(service.getStatus('user-1')).resolves.toEqual({ enabled: false });
    expect(store.findByUser).not.toHaveBeenCalled();
  });

  test('a short encryption key keeps the providers dark', async () => {
    const original = process.env.BROKER_ENCRYPTION_KEY;
    process.env.BROKER_ENCRYPTION_KEY = 'short';
    await expect(service.getStatus('user-1')).resolves.toEqual({ enabled: false });
    process.env.BROKER_ENCRYPTION_KEY = original;
  });

  test('never exposes tokens in status', async () => {
    store.findByUser.mockResolvedValue([connectionFor('google_sheets', { targetUrl: 'https://docs.google.com/x' })]);
    const status = await service.getStatus('user-1');
    expect(status.providers.google_sheets).toMatchObject({ enabled: true, connected: true, targetUrl: 'https://docs.google.com/x' });
    expect(JSON.stringify(status)).not.toMatch(/access-1|refresh-1|Encrypted/);
    expect(status.providers.notion).toEqual({ enabled: true, connected: false });
  });
});

describe('OAuth state', () => {
  test('connect stores a random 256-bit state bound to the user and provider', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const { authUrl } = await service.startConnect('user-1', 'google_sheets');
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO oauth_pending_states/);
    expect(params[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(params[1]).toBe('user-1');
    expect(params[2]).toBe('export_google_sheets');
    expect(params[3].getTime()).toBeGreaterThan(Date.now());
    expect(new URL(authUrl).searchParams.get('state')).toBe(params[0]);
  });

  test('connect is refused for an unconfigured provider', async () => {
    delete process.env.NOTION_CLIENT_SECRET;
    await expect(service.startConnect('user-1', 'notion')).rejects.toMatchObject({ code: 'not_configured' });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('callback consumes the state atomically, scoped to the provider', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const url = await service.handleCallback('google_sheets', { code: 'c', state: 'forged' });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/UPDATE oauth_pending_states[\s\S]*consumed_at IS NULL[\s\S]*expires_at > NOW\(\)/);
    expect(params).toEqual(['forged', 'export_google_sheets']);
    expect(url).toBe('https://app.example.com/integrations?provider=google_sheets&error=invalid_state');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('a broker-sync state cannot be replayed into export sync', async () => {
    // The provider filter means a schwab/tradestation row never matches.
    db.query.mockResolvedValueOnce({ rows: [] });
    await service.handleCallback('notion', { code: 'c', state: 'schwab-state' });
    expect(db.query.mock.calls[0][1][1]).toBe('export_notion');
  });

  test('callback re-checks Pro before exchanging the code', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-2' }] });
    TierService.filterProUserIds.mockResolvedValueOnce([]);
    const url = await service.handleCallback('google_sheets', { code: 'c', state: 's' });
    expect(url).toContain('error=pro_required');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('provider error consumes the state and redirects', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    const url = await service.handleCallback('google_sheets', { error: 'access_denied', state: 's' });
    expect(url).toContain('error=access_denied');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('successful Google callback stores encrypted tokens, creates the sheet, redirects to /integrations', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ya29.a', refresh_token: '1//r', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' } });
    store.findByUserAndProvider.mockResolvedValue(null);
    const saved = connectionFor('google_sheets', { targetId: null });
    store.saveOAuthConnection.mockResolvedValue(saved);
    store.claimLock.mockResolvedValue(saved);
    googleSync.provision.mockResolvedValue({ targetId: 's1', targetSubId: '0', targetUrl: 'https://docs.google.com/s1' });
    jest.spyOn(global, 'setImmediate').mockImplementation(() => {});

    const url = await service.handleCallback('google_sheets', { code: 'c', state: 's' });

    expect(url).toBe('https://app.example.com/integrations?provider=google_sheets&connected=google_sheets');
    expect(store.saveOAuthConnection).toHaveBeenCalledWith('user-1', 'google_sheets', expect.objectContaining({ accessToken: 'ya29.a', refreshToken: '1//r' }));
    expect(store.saveOAuthConnection.mock.calls[0][2].status).toBe('needs_setup');
    expect(store.setTarget).toHaveBeenCalledWith('conn-1', expect.objectContaining({ targetId: 's1', status: 'active' }), 'lock-1');
    expect(store.releaseLock).toHaveBeenCalledWith('conn-1', 'lock-1');
    global.setImmediate.mockRestore();
  });
});

describe('reconnect', () => {
  test('re-authorizing an expired Google connection keeps the existing spreadsheet', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ya29.b', refresh_token: '1//r2', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' } });
    store.findByUserAndProvider.mockResolvedValue(connectionFor('google_sheets', { status: 'reauth_required' }));
    store.saveOAuthConnection.mockResolvedValue(connectionFor('google_sheets'));
    jest.spyOn(global, 'setImmediate').mockImplementation(() => {});

    const url = await service.handleCallback('google_sheets', { code: 'c', state: 's' });

    expect(url).toContain('connected=google_sheets');
    expect(store.saveOAuthConnection.mock.calls[0][2].preserveTarget).toBe(true);
    expect(googleSync.provision).not.toHaveBeenCalled();
    global.setImmediate.mockRestore();
  });

  test('a broken connection gets a new spreadsheet', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ya29.b', refresh_token: '1//r2', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' } });
    store.findByUserAndProvider.mockResolvedValue(connectionFor('google_sheets', { status: 'broken' }));
    const saved = connectionFor('google_sheets', { targetId: null });
    store.saveOAuthConnection.mockResolvedValue(saved);
    store.claimLock.mockResolvedValue(saved);
    googleSync.provision.mockResolvedValue({ targetId: 's2', targetSubId: '0', targetUrl: 'https://docs.google.com/s2' });
    jest.spyOn(global, 'setImmediate').mockImplementation(() => {});

    await service.handleCallback('google_sheets', { code: 'c', state: 's' });

    expect(store.saveOAuthConnection.mock.calls[0][2].preserveTarget).toBe(false);
    expect(googleSync.provision).toHaveBeenCalled();
    global.setImmediate.mockRestore();
  });
});

describe('token refresh', () => {
  test('refreshes an expiring Google token before the call and persists it', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'fresh', expires_in: 3599 } });
    const call = service.createCaller(connectionFor('google_sheets', { tokenExpiresAt: new Date(Date.now() + 60 * 1000) }));
    const fn = jest.fn().mockResolvedValue('ok');
    await expect(call(fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledWith('fresh');
    expect(store.updateTokens).toHaveBeenCalledWith('conn-1', expect.objectContaining({ accessToken: 'fresh', refreshToken: 'refresh-1' }), 'lock-1');
  });

  test('refreshes once on 401 and retries (Notion rotates the refresh token)', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'n-new', refresh_token: 'r-new' } });
    const call = service.createCaller(connectionFor('notion', { tokenExpiresAt: null }));
    const fn = jest.fn()
      .mockRejectedValueOnce(httpError(401, { code: 'unauthorized' }))
      .mockResolvedValueOnce('ok');
    await expect(call(fn)).resolves.toBe('ok');
    expect(fn.mock.calls.map(args => args[0])).toEqual(['access-1', 'n-new']);
    expect(store.updateTokens).toHaveBeenCalledWith('conn-1', expect.objectContaining({ accessToken: 'n-new', refreshToken: 'r-new' }), 'lock-1');
  });

  test('a second 401 after refresh means reconnect', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'n-new', refresh_token: 'r-new' } });
    const call = service.createCaller(connectionFor('notion', { tokenExpiresAt: null }));
    const fn = jest.fn().mockRejectedValue(httpError(401));
    await expect(call(fn)).rejects.toMatchObject({ code: 'reauth_required' });
  });
});

describe('runSync', () => {
  test('skips when another run holds the lock', async () => {
    store.claimLock.mockResolvedValue(null);
    await expect(service.runSync('conn-1')).resolves.toEqual({ skipped: true, reason: 'locked' });
    expect(store.findChangedTrades).not.toHaveBeenCalled();
  });

  test('writes changed trades, records versions, removes deleted trades, releases the lock', async () => {
    store.claimLock.mockResolvedValue(connectionFor('google_sheets'));
    store.findRemovedItems.mockResolvedValueOnce([{ trade_id: 'gone', external_id: null }]);
    store.findChangedTrades.mockResolvedValueOnce([{
      id: 't1', symbol: 'AAPL', side: 'long', quantity: '1', entry_price: '1', exit_price: '2', pnl: '1',
      commission: '0', fees: '0', r_value: null, tags: [], strategy: null, notes: null,
      exit_time: '2026-11-30T15:00:00Z', trade_date: '2026-11-30', source_version: '2026-11-30 15:00:00.5+00'
    }]);
    googleSync.syncBatch.mockResolvedValue({ written: 1, removed: 1 });

    const result = await service.runSync('conn-1');

    expect(result).toEqual({ written: 1, removed: 1, backlog: false });
    expect(googleSync.syncBatch.mock.calls[0][0].removedTradeIds).toEqual(['gone']);
    expect(store.upsertItems).toHaveBeenCalledWith('conn-1', [{ tradeId: 't1', externalId: null, sourceVersion: '2026-11-30 15:00:00.5+00' }], 'lock-1');
    expect(store.deleteItems).toHaveBeenCalledWith('conn-1', ['gone'], 'lock-1');
    expect(store.recordSyncResult).toHaveBeenCalledWith('conn-1', { syncStatus: 'success', error: null, count: 2 }, 'lock-1');
    expect(store.releaseLock).toHaveBeenCalledWith('conn-1', 'lock-1');
  });

  test('a deleted sheet marks the connection broken', async () => {
    store.claimLock.mockResolvedValue(connectionFor('google_sheets'));
    store.findRemovedItems.mockResolvedValueOnce([]);
    store.findChangedTrades.mockResolvedValueOnce([{ id: 't1', tags: [], exit_price: '1', source_version: 'v' }]);
    const { ExportSyncError } = require('../../../src/services/exportSync/http');
    googleSync.syncBatch.mockRejectedValue(new ExportSyncError('target_missing', 'gone'));

    const result = await service.runSync('conn-1');

    expect(result.code).toBe('target_missing');
    expect(store.setStatus).toHaveBeenCalledWith('conn-1', 'broken', null, 'lock-1');
    expect(store.recordSyncResult).toHaveBeenCalledWith('conn-1', expect.objectContaining({ syncStatus: 'error', error: 'gone' }), 'lock-1');
    expect(store.upsertItems).not.toHaveBeenCalled();
    expect(store.releaseLock).toHaveBeenCalled();
  });
});

describe('runSync (Notion)', () => {
  const notionSync = require('../../../src/services/exportSync/notionSync');

  afterEach(() => jest.restoreAllMocks());

  test('records pages written before a failure so the next run continues after them', async () => {
    store.claimLock.mockResolvedValue(connectionFor('notion'));
    store.findRemovedItems.mockResolvedValueOnce([]);
    store.findChangedTrades.mockResolvedValueOnce([
      { id: 't1', tags: [], exit_price: '1', source_version: 'v1' },
      { id: 't2', tags: [], exit_price: '1', source_version: 'v2' }
    ]);
    const failure = httpError(503);
    failure.partial = { items: [{ tradeId: 't1', externalId: 'p1', sourceVersion: 'v1' }], removedTradeIds: [], rejected: [] };
    jest.spyOn(notionSync, 'syncBatch').mockRejectedValue(failure);

    const result = await service.runSync('conn-1');

    expect(result.error).toMatch(/503/);
    expect(store.upsertItems).toHaveBeenCalledWith('conn-1', failure.partial.items, 'lock-1');
    expect(store.setStatus).not.toHaveBeenCalled();
  });

  test('reports trades Notion rejected without failing the run', async () => {
    store.claimLock.mockResolvedValue(connectionFor('notion'));
    store.findRemovedItems.mockResolvedValueOnce([]);
    store.findChangedTrades.mockResolvedValueOnce([{ id: 't1', tags: [], exit_price: '1', source_version: 'v1' }]);
    jest.spyOn(notionSync, 'syncBatch').mockResolvedValue({
      items: [{ tradeId: 't1', externalId: null, sourceVersion: 'v1' }],
      removedTradeIds: [],
      rejected: [{ tradeId: 't1', message: 'bad date' }]
    });

    await service.runSync('conn-1');

    expect(store.recordSyncResult).toHaveBeenCalledWith('conn-1', expect.objectContaining({
      syncStatus: 'success',
      error: expect.stringContaining('1 trade was rejected by Notion')
    }), 'lock-1');
  });
});

describe('disconnect', () => {
  test('revokes the Google refresh token, then deletes the connection', async () => {
    store.findByUserAndProvider.mockResolvedValue(connectionFor('google_sheets'));
    axios.post.mockResolvedValueOnce({ status: 200 });
    store.deleteConnection.mockResolvedValue(true);

    await expect(service.disconnect('user-1', 'google_sheets')).resolves.toEqual({ disconnected: true });
    expect(axios.post).toHaveBeenCalledWith('https://oauth2.googleapis.com/revoke', 'token=refresh-1', expect.any(Object));
    expect(store.deleteConnection).toHaveBeenCalledWith('conn-1', 'user-1');
  });

  test('revokes the Notion access token and still deletes when revoke fails', async () => {
    store.findByUserAndProvider.mockResolvedValue(connectionFor('notion'));
    axios.post.mockRejectedValueOnce(httpError(500));
    store.deleteConnection.mockResolvedValue(true);

    await expect(service.disconnect('user-1', 'notion')).resolves.toEqual({ disconnected: true });
    expect(axios.post.mock.calls[0][0]).toBe('https://api.notion.com/v1/oauth/revoke');
    expect(axios.post.mock.calls[0][1]).toEqual({ token: 'access-1' });
    expect(store.deleteConnection).toHaveBeenCalled();
  });
});

describe('Notion setup (review fixes)', () => {
  const notionClient = require('../../../src/services/exportSync/notionClient');
  const PAGE_ID = '1a2b3c4d-1111-2222-3333-444455556666';

  function searchResult() {
    return { data: { results: [{ object: 'page', id: PAGE_ID, parent: { type: 'workspace' }, properties: {} }], has_more: false } };
  }

  beforeEach(() => {
    const actualCreateApi = jest.requireActual('../../../src/services/exportSync/notionClient').createApi;
    jest.spyOn(notionClient, 'createApi').mockImplementation(() => actualCreateApi({ sleep: () => Promise.resolve(), minIntervalMs: 0 }));
    jest.spyOn(global, 'setImmediate').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('a token refreshed while listing pages is the one used to create the database', async () => {
    const connection = connectionFor('notion', { targetId: null, status: 'needs_setup', tokenExpiresAt: null });
    store.findByUserAndProvider.mockResolvedValue(connection);
    store.claimLock.mockResolvedValue(connection);
    axios.post.mockResolvedValueOnce({ data: { access_token: 'n-new', refresh_token: 'r-new' } });
    axios
      .mockRejectedValueOnce(httpError(401, { code: 'unauthorized' })) // search with the expired token
      .mockResolvedValueOnce(searchResult()) // search after the refresh
      .mockResolvedValueOnce({ data: { object: 'database', id: 'db-1', url: 'https://notion.so/db1', data_sources: [{ id: 'ds-1' }] } });

    const target = await service.setupNotion('user-1', PAGE_ID);

    expect(target).toMatchObject({ targetId: 'db-1', targetSubId: 'ds-1' });
    // Only one refresh: a second caller would have retried with the rotated-away refresh token.
    expect(axios.post).toHaveBeenCalledTimes(1);
    const createCall = axios.mock.calls[2][0];
    expect(createCall.url).toBe('https://api.notion.com/v1/databases');
    expect(createCall.headers.Authorization).toBe('Bearer n-new');
    expect(store.setTarget).toHaveBeenCalledWith('conn-1', expect.objectContaining({ targetId: 'db-1', status: 'active' }), 'lock-1');
  });

  test('a revoked grant during setup is recorded as reauth_required', async () => {
    const connection = connectionFor('notion', { targetId: null, status: 'needs_setup', tokenExpiresAt: null });
    store.findByUserAndProvider.mockResolvedValue(connection);
    store.claimLock.mockResolvedValue(connection);
    axios.mockRejectedValueOnce(httpError(401));
    axios.post.mockRejectedValueOnce(httpError(400, { error: 'invalid_grant' }));

    await expect(service.setupNotion('user-1', PAGE_ID)).rejects.toMatchObject({ code: 'reauth_required' });
    expect(store.setStatus).toHaveBeenCalledWith('conn-1', 'reauth_required', null, 'lock-1');
  });

  test('a revoked grant while listing pages is recorded as reauth_required', async () => {
    const connection = connectionFor('notion', { targetId: null, status: 'needs_setup', tokenExpiresAt: null });
    store.findByUserAndProvider.mockResolvedValue(connection);
    store.claimLock.mockResolvedValue(connection);
    axios.mockRejectedValueOnce(httpError(401));
    axios.post.mockRejectedValueOnce(httpError(400, { error: 'invalid_grant' }));

    await expect(service.listNotionPages('user-1')).rejects.toMatchObject({ code: 'reauth_required' });
    expect(store.setStatus).toHaveBeenCalledWith('conn-1', 'reauth_required', null, 'lock-1');
  });

  test('accepts an unhyphenated upper-case page id and provisions under the canonical id', async () => {
    const connection = connectionFor('notion', { targetId: null, status: 'needs_setup', tokenExpiresAt: null });
    store.findByUserAndProvider.mockResolvedValue(connection);
    store.claimLock.mockResolvedValue(connection);
    axios
      .mockResolvedValueOnce(searchResult())
      .mockResolvedValueOnce({ data: { object: 'database', id: 'db-1', url: 'https://notion.so/db1', data_sources: [{ id: 'ds-1' }] } });

    await service.setupNotion('user-1', PAGE_ID.replace(/-/g, '').toUpperCase());

    expect(axios.mock.calls[1][0].data.parent).toEqual({ type: 'page_id', page_id: PAGE_ID });
  });

  test('a broken connection cannot provision a second database over its old page mappings (astra #2)', async () => {
    store.findByUserAndProvider.mockResolvedValue(connectionFor('notion', { targetId: 'db-old', status: 'broken' }));

    await expect(service.setupNotion('user-1', PAGE_ID)).rejects.toMatchObject({ code: 'not_active' });
    expect(store.claimLock).not.toHaveBeenCalled();
    expect(axios).not.toHaveBeenCalled();
  });

  test('the target check is repeated under the lock for every non-setup state (astra #2)', async () => {
    store.findByUserAndProvider.mockResolvedValue(connectionFor('notion', { targetId: null, status: 'needs_setup' }));
    store.claimLock.mockResolvedValue(connectionFor('notion', { targetId: 'db-old', status: 'reauth_required' }));

    await expect(service.setupNotion('user-1', PAGE_ID)).rejects.toMatchObject({ code: 'not_active' });
    expect(store.setTarget).not.toHaveBeenCalled();
  });

  test('re-checks under the lock so a concurrent setup cannot create a second database', async () => {
    store.findByUserAndProvider.mockResolvedValue(connectionFor('notion', { targetId: null, status: 'needs_setup' }));
    // By the time the lock is taken, another request has finished the setup.
    store.claimLock.mockResolvedValue(connectionFor('notion', { targetId: 'db-0', status: 'active' }));

    await expect(service.setupNotion('user-1', PAGE_ID)).rejects.toMatchObject({ code: 'already_setup' });
    expect(axios).not.toHaveBeenCalled();
    expect(store.setTarget).not.toHaveBeenCalled();
  });
});

describe('callback provisioning (review fixes)', () => {
  beforeEach(() => jest.spyOn(global, 'setImmediate').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  test('a locked new connection is not reported as connected and is left needs_setup', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ya29.a', refresh_token: '1//r', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' } });
    store.findByUserAndProvider.mockResolvedValue(null);
    store.saveOAuthConnection.mockResolvedValue(connectionFor('google_sheets', { targetId: null, status: 'needs_setup' }));
    store.claimLock.mockResolvedValue(null);

    const url = await service.handleCallback('google_sheets', { code: 'c', state: 's' });

    expect(url).toContain('error=setup_failed');
    expect(store.saveOAuthConnection.mock.calls[0][2].status).toBe('needs_setup');
    expect(googleSync.provision).not.toHaveBeenCalled();
    expect(global.setImmediate).not.toHaveBeenCalled();
  });

  test('provisioning that loses its lease to a newer connect does not mark the connection broken', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-1' }] });
    axios.post.mockResolvedValueOnce({ data: { access_token: 'ya29.a', refresh_token: '1//r', expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive.file' } });
    store.findByUserAndProvider.mockResolvedValue(null);
    const saved = connectionFor('google_sheets', { targetId: null, status: 'needs_setup' });
    store.saveOAuthConnection.mockResolvedValue(saved);
    store.claimLock.mockResolvedValue(saved);
    googleSync.provision.mockResolvedValue({ targetId: 's1', targetSubId: '0', targetUrl: 'u' });
    store.setTarget.mockRejectedValue(new store.LockLostError());

    const url = await service.handleCallback('google_sheets', { code: 'c', state: 's' });

    expect(url).toContain('error=setup_failed');
    expect(store.setStatus).not.toHaveBeenCalled();
  });
});

describe('runSync lease fencing (review fixes)', () => {
  function closedTrade(id) {
    return { id, tags: [], exit_price: '1', source_version: `v-${id}` };
  }

  test('renews the lease between batches', async () => {
    store.claimLock.mockResolvedValue(connectionFor('google_sheets'));
    store.findRemovedItems.mockResolvedValue([]);
    const fullBatch = Array.from({ length: googleSync.MAX_RECORDS_PER_BATCH }, (_, i) => closedTrade(`t${i}`));
    store.findChangedTrades.mockResolvedValueOnce(fullBatch).mockResolvedValueOnce([closedTrade('last')]);
    googleSync.syncBatch.mockResolvedValue({});

    const result = await service.runSync('conn-1');

    expect(result.written).toBe(fullBatch.length + 1);
    expect(store.renewLock).toHaveBeenCalledTimes(1);
    expect(store.renewLock).toHaveBeenCalledWith('conn-1', 'lock-1');
  });

  test('a lost lease stops the run without recording a result or status', async () => {
    store.claimLock.mockResolvedValue(connectionFor('google_sheets'));
    store.findRemovedItems.mockResolvedValue([]);
    const fullBatch = Array.from({ length: googleSync.MAX_RECORDS_PER_BATCH }, (_, i) => closedTrade(`t${i}`));
    store.findChangedTrades.mockResolvedValue(fullBatch);
    googleSync.syncBatch.mockResolvedValue({});
    store.renewLock.mockRejectedValue(new store.LockLostError());

    const result = await service.runSync('conn-1');

    expect(result.code).toBe('lock_lost');
    expect(googleSync.syncBatch).toHaveBeenCalledTimes(1);
    expect(store.recordSyncResult).not.toHaveBeenCalled();
    expect(store.setStatus).not.toHaveBeenCalled();
    expect(store.releaseLock).toHaveBeenCalledWith('conn-1', 'lock-1');
  });

  test('a stale run whose item write is fenced off records nothing', async () => {
    store.claimLock.mockResolvedValue(connectionFor('google_sheets'));
    store.findRemovedItems.mockResolvedValue([]);
    store.findChangedTrades.mockResolvedValueOnce([closedTrade('t1')]);
    googleSync.syncBatch.mockResolvedValue({});
    store.upsertItems.mockRejectedValue(new store.LockLostError());

    const result = await service.runSync('conn-1');

    expect(result.code).toBe('lock_lost');
    expect(store.recordSyncResult).not.toHaveBeenCalled();
  });
});
