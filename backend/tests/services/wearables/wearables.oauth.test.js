// Wearable OAuth: the state is a server-side random token bound to the
// initiating user, consumed atomically on callback, and the callback re-checks
// the Pro tier before exchanging the code. Providers stay dark when their env
// vars are missing.

jest.mock('../../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));
jest.mock('../../../src/services/tierService', () => ({
  isProUser: jest.fn(),
  filterProUserIds: jest.fn()
}));
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn(), delete: jest.fn() }));

const db = require('../../../src/config/database');
const axios = require('axios');
const TierService = require('../../../src/services/tierService');
const encryptionService = require('../../../src/services/brokerSync/encryptionService');
const wearables = require('../../../src/services/wearables');
const scheduler = require('../../../src/services/wearables/wearableSyncScheduler');

const ENV_KEYS = [
  'OURA_CLIENT_ID', 'OURA_CLIENT_SECRET', 'OURA_REDIRECT_URI',
  'WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET', 'WHOOP_REDIRECT_URI',
  'BROKER_ENCRYPTION_KEY', 'FRONTEND_URL'
];
const savedEnv = {};

function configureOura() {
  process.env.OURA_CLIENT_ID = 'oura-client';
  process.env.OURA_CLIENT_SECRET = 'oura-secret';
  process.env.OURA_REDIRECT_URI = 'https://app.example.com/api/wearables/oura/callback';
}

function configureWhoop() {
  process.env.WHOOP_CLIENT_ID = 'whoop-client';
  process.env.WHOOP_CLIENT_SECRET = 'whoop-secret';
  process.env.WHOOP_REDIRECT_URI = 'https://app.example.com/api/wearables/whoop/callback';
}

beforeAll(() => {
  ENV_KEYS.forEach((k) => { savedEnv[k] = process.env[k]; });
});

afterAll(() => {
  ENV_KEYS.forEach((k) => {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  ENV_KEYS.forEach((k) => { delete process.env[k]; });
  process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(64);
  encryptionService.encryptionKey = process.env.BROKER_ENCRYPTION_KEY;
  process.env.FRONTEND_URL = 'https://app.example.com';
});

describe('disabled when unconfigured', () => {
  test('status reports enabled: false and touches nothing', async () => {
    await expect(wearables.getStatus('user-1')).resolves.toEqual({ enabled: false });
    expect(db.query).not.toHaveBeenCalled();
    expect(TierService.isProUser).not.toHaveBeenCalled();
  });

  test('a provider without its redirect URI stays dark', async () => {
    configureOura();
    delete process.env.OURA_REDIRECT_URI;
    await expect(wearables.getStatus('user-1')).resolves.toEqual({ enabled: false });
    await expect(wearables.startAuthorization('user-1', 'oura')).rejects.toMatchObject({ code: 'provider_unavailable', status: 404 });
  });

  test('a provider is dark without the token encryption key', async () => {
    configureOura();
    delete process.env.BROKER_ENCRYPTION_KEY;
    await expect(wearables.getStatus('user-1')).resolves.toEqual({ enabled: false });
  });

  test('daily job and scheduler are no-ops', async () => {
    await expect(wearables.runDailySync()).resolves.toEqual({ skipped: true, reason: 'not_configured' });
    expect(scheduler.start()).toBe(false);
    expect(scheduler.job).toBeNull();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('callback for an unconfigured provider redirects with an error and never reads state', async () => {
    const result = await wearables.completeAuthorization('whoop', { code: 'c', state: 'a'.repeat(64) });
    expect(result.redirectUrl).toBe('https://app.example.com/integrations?wearable_error=provider_unavailable&provider=whoop');
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('status', () => {
  test('lists only configured providers with connection state for Pro users', async () => {
    configureWhoop();
    TierService.isProUser.mockResolvedValue(true);
    db.query.mockResolvedValueOnce({
      rows: [{ provider: 'whoop', status: 'active', last_sync_at: '2026-11-30T11:15:00Z', last_sync_status: 'success', last_sync_error: null }]
    });

    const status = await wearables.getStatus('user-1');
    expect(status).toEqual({
      enabled: true,
      allowed: true,
      providers: [{
        id: 'whoop',
        name: 'WHOOP',
        connected: true,
        status: 'active',
        lastSyncAt: '2026-11-30T11:15:00Z',
        lastSyncStatus: 'success',
        lastSyncError: null
      }]
    });
  });

  test('free users see the providers, not connected', async () => {
    configureOura();
    TierService.isProUser.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({ rows: [] });
    const status = await wearables.getStatus('user-1');
    expect(status.allowed).toBe(false);
    expect(status.providers[0]).toMatchObject({ id: 'oura', connected: false });
  });

  test('a lapsed Pro user still sees an existing connection so it can be disconnected (review #4)', async () => {
    configureOura();
    TierService.isProUser.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({ rows: [{ provider: 'oura', status: 'active', last_sync_at: null, last_sync_status: null, last_sync_error: null }] });
    const status = await wearables.getStatus('user-1');
    expect(status.allowed).toBe(false);
    expect(status.providers[0]).toMatchObject({ id: 'oura', connected: true, status: 'active' });
  });
});

describe('OAuth state binding', () => {
  test('Oura start persists a random state for the caller with an encrypted PKCE verifier', async () => {
    configureOura();
    db.query.mockResolvedValueOnce({ rows: [] });

    const authUrl = new URL(await wearables.startAuthorization('user-123', 'oura'));

    expect(authUrl.origin + authUrl.pathname).toBe('https://cloud.ouraring.com/oauth/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('oura-client');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://app.example.com/api/wearables/oura/callback');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO oauth_pending_states/);
    const [stateToken, userId, provider, expiresAt, contextJson] = params;
    expect(stateToken).toMatch(/^[0-9a-f]{64}$/);
    expect(authUrl.searchParams.get('state')).toBe(stateToken);
    expect(userId).toBe('user-123');
    expect(provider).toBe('wearable_oura');
    expect(expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);

    const context = JSON.parse(contextJson);
    expect(context.codeVerifier).toBeDefined();
    const verifier = encryptionService.decrypt(context.codeVerifier);
    const expectedChallenge = require('crypto').createHash('sha256').update(verifier).digest('base64url');
    expect(authUrl.searchParams.get('code_challenge')).toBe(expectedChallenge);
  });

  test('WHOOP start requests the offline scope for a refresh token', async () => {
    configureWhoop();
    db.query.mockResolvedValueOnce({ rows: [] });
    const authUrl = new URL(await wearables.startAuthorization('user-123', 'whoop'));
    expect(authUrl.origin + authUrl.pathname).toBe('https://api.prod.whoop.com/oauth/oauth2/auth');
    expect(authUrl.searchParams.get('scope').split(' ')).toEqual(
      expect.arrayContaining(['offline', 'read:sleep', 'read:recovery', 'read:cycles'])
    );
    expect(authUrl.searchParams.get('state').length).toBeGreaterThanOrEqual(8);
    expect(db.query.mock.calls[0][1][2]).toBe('wearable_whoop');
  });

  test('callback consumes the state atomically and stores encrypted tokens for the state owner', async () => {
    configureOura();
    const verifierCipher = encryptionService.encrypt('the-verifier');
    db.query
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-123', context: { codeVerifier: verifierCipher } }] })
      .mockResolvedValueOnce({ rows: [{ id: 'conn-1', provider: 'oura', status: 'active' }] });
    TierService.isProUser.mockResolvedValue(true);
    axios.post.mockResolvedValueOnce({
      data: { token_type: 'bearer', access_token: 'oura-access', refresh_token: 'oura-refresh', expires_in: 86400 }
    });

    const state = 'f'.repeat(64);
    const result = await wearables.completeAuthorization('oura', { code: 'auth-code', state });

    expect(result).toEqual({
      redirectUrl: 'https://app.example.com/integrations?connected=oura',
      userId: 'user-123',
      connectionId: 'conn-1'
    });

    const [stateSql, stateParams] = db.query.mock.calls[0];
    expect(stateSql).toMatch(/UPDATE oauth_pending_states/);
    expect(stateSql).toMatch(/consumed_at IS NULL/);
    expect(stateSql).toMatch(/expires_at > NOW\(\)/);
    expect(stateParams).toEqual([state, 'wearable_oura']);

    const [tokenUrl, body] = axios.post.mock.calls[0];
    expect(tokenUrl).toBe('https://api.ouraring.com/oauth/token');
    const form = new URLSearchParams(body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('auth-code');
    expect(form.get('code_verifier')).toBe('the-verifier');

    const [saveSql, saveParams] = db.query.mock.calls[1];
    expect(saveSql).toMatch(/INSERT INTO wearable_connections/);
    expect(saveParams[0]).toBe('user-123');
    expect(saveParams[1]).toBe('oura');
    expect(saveParams[2]).not.toBe('oura-access');
    expect(encryptionService.decrypt(saveParams[2])).toBe('oura-access');
    expect(encryptionService.decrypt(saveParams[3])).toBe('oura-refresh');
  });

  test('an unknown, expired or reused state is rejected before any token exchange', async () => {
    configureOura();
    db.query.mockResolvedValueOnce({ rows: [] });

    const result = await wearables.completeAuthorization('oura', { code: 'auth-code', state: 'a'.repeat(64) });

    expect(result.redirectUrl).toBe('https://app.example.com/integrations?wearable_error=invalid_state&provider=oura');
    expect(axios.post).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('a state issued for another provider does not match', async () => {
    configureOura();
    configureWhoop();
    db.query.mockResolvedValueOnce({ rows: [] });
    await wearables.completeAuthorization('whoop', { code: 'c', state: 'b'.repeat(64) });
    expect(db.query.mock.calls[0][1][1]).toBe('wearable_whoop');
  });

  test('a user who lost Pro mid-flow is not connected', async () => {
    configureWhoop();
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-9', context: {} }] });
    TierService.isProUser.mockResolvedValue(false);

    const result = await wearables.completeAuthorization('whoop', { code: 'c', state: 'c'.repeat(64) });

    expect(result.redirectUrl).toContain('wearable_error=pro_required');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('a denied grant still burns the state', async () => {
    configureWhoop();
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-9', context: {} }] });
    const result = await wearables.completeAuthorization('whoop', { error: 'access_denied', state: 'd'.repeat(64) });
    expect(result.redirectUrl).toContain('wearable_error=access_denied');
    expect(db.query.mock.calls[0][0]).toMatch(/SET consumed_at = NOW\(\)/);
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('missing or malformed state is rejected without a database lookup', async () => {
    configureOura();
    const result = await wearables.completeAuthorization('oura', { code: 'c' });
    expect(result.redirectUrl).toContain('wearable_error=invalid_state');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('a failed code exchange redirects with an error and stores nothing', async () => {
    configureWhoop();
    db.query.mockResolvedValueOnce({ rows: [{ user_id: 'user-9', context: {} }] });
    TierService.isProUser.mockResolvedValue(true);
    axios.post.mockRejectedValueOnce({ response: { status: 400, data: { error: 'invalid_grant' } } });

    const result = await wearables.completeAuthorization('whoop', { code: 'c', state: 'e'.repeat(64) });

    expect(result.redirectUrl).toContain('wearable_error=token_exchange_failed');
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
