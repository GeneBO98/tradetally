// /api/wearables routes: dark when unconfigured, Pro-gated like /api/health,
// callback reachable without a session.

jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'user' };
    next();
  }
}));
jest.mock('../../src/services/tierService', () => ({
  isBillingEnabled: jest.fn(),
  getUserTier: jest.fn(),
  isProUser: jest.fn(),
  filterProUserIds: jest.fn()
}));
jest.mock('../../src/services/wearables', () => {
  const actual = jest.requireActual('../../src/services/wearables');
  return {
    ...actual,
    startAuthorization: jest.fn(),
    completeAuthorization: jest.fn(),
    syncConnection: jest.fn(),
    syncForUser: jest.fn(),
    disconnect: jest.fn()
  };
});
jest.mock('../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));

const express = require('express');
const request = require('supertest');
const TierService = require('../../src/services/tierService');
const wearables = require('../../src/services/wearables');
const wearablesRoutes = require('../../src/routes/wearables.routes');

const app = express();
app.use(express.json());
app.use('/api/wearables', wearablesRoutes);

const ENV_KEYS = ['OURA_CLIENT_ID', 'OURA_CLIENT_SECRET', 'OURA_REDIRECT_URI', 'WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET', 'WHOOP_REDIRECT_URI', 'BROKER_ENCRYPTION_KEY'];

beforeEach(() => {
  jest.clearAllMocks();
  ENV_KEYS.forEach((k) => { delete process.env[k]; });
  TierService.isBillingEnabled.mockResolvedValue(true);
  TierService.getUserTier.mockResolvedValue('pro');
  TierService.isProUser.mockResolvedValue(true);
});

function configureOura() {
  process.env.OURA_CLIENT_ID = 'id';
  process.env.OURA_CLIENT_SECRET = 'secret';
  process.env.OURA_REDIRECT_URI = 'https://app.example.com/api/wearables/oura/callback';
  process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(64);
}

describe('unconfigured', () => {
  test('status is { enabled: false }', async () => {
    const res = await request(app).get('/api/wearables/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false });
  });

  test.each([
    ['post', '/api/wearables/oura/connect'],
    ['post', '/api/wearables/whoop/sync'],
    ['delete', '/api/wearables/oura'],
    ['get', '/api/wearables/whoop/callback?code=c&state=s']
  ])('%s %s returns 404', async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(404);
    expect(wearables.startAuthorization).not.toHaveBeenCalled();
    expect(wearables.completeAuthorization).not.toHaveBeenCalled();
  });

  test('unknown providers are 404 even when another provider is configured', async () => {
    configureOura();
    const res = await request(app).post('/api/wearables/garmin/connect');
    expect(res.status).toBe(404);
  });
});

describe('configured', () => {
  beforeEach(configureOura);

  test('connect returns the provider authorize URL for Pro users', async () => {
    wearables.startAuthorization.mockResolvedValue('https://cloud.ouraring.com/oauth/authorize?state=x');
    const res = await request(app).post('/api/wearables/oura/connect');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, authUrl: 'https://cloud.ouraring.com/oauth/authorize?state=x' });
    expect(wearables.startAuthorization).toHaveBeenCalledWith('user-1', 'oura');
  });

  test('connect and sync are Pro-only, matching /api/health', async () => {
    TierService.getUserTier.mockResolvedValue('free');
    const connect = await request(app).post('/api/wearables/oura/connect');
    const sync = await request(app).post('/api/wearables/oura/sync');
    expect(connect.status).toBe(403);
    expect(sync.status).toBe(403);
    expect(connect.body).toMatchObject({ error: 'Pro tier required', requiredTier: 'pro' });
  });

  test('a downgraded user can still disconnect', async () => {
    TierService.getUserTier.mockResolvedValue('free');
    wearables.disconnect.mockResolvedValue({ removed: true, revoked: true });
    const res = await request(app).delete('/api/wearables/oura');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, revoked: true });
  });

  test('callback redirects to /integrations?connected=<provider> and starts the backfill', async () => {
    wearables.completeAuthorization.mockResolvedValue({
      redirectUrl: 'https://app.example.com/integrations?connected=oura',
      userId: 'user-1',
      connectionId: 'conn-1'
    });
    wearables.syncConnection.mockResolvedValue({ status: 'success' });

    const res = await request(app).get('/api/wearables/oura/callback?code=abc&state=' + 'a'.repeat(64));

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://app.example.com/integrations?connected=oura');
    expect(wearables.completeAuthorization).toHaveBeenCalledWith('oura', { code: 'abc', state: 'a'.repeat(64) });
    expect(wearables.syncConnection).toHaveBeenCalledWith('conn-1');
  });

  test('sync now maps a held lease to 409', async () => {
    wearables.syncForUser.mockResolvedValue({ status: 'busy' });
    const res = await request(app).post('/api/wearables/oura/sync');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('sync_in_progress');
  });

  test('sync now returns the write summary', async () => {
    wearables.syncForUser.mockResolvedValue({ status: 'success', inserted: 3, updated: 1, skipped: 0, correlatedTrades: 4 });
    const res = await request(app).post('/api/wearables/oura/sync');
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ inserted: 3, updated: 1, skipped: 0, correlatedTrades: 4 });
  });
});
