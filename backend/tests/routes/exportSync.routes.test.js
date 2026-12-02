jest.mock('../../src/middleware/auth', () => ({
  authenticate: jest.fn((req, res, next) => {
    if (req.headers.authorization !== 'Bearer ok') {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    req.user = { id: 'user-1' };
    next();
  })
}));
jest.mock('../../src/middleware/tierAuth', () => ({
  requiresTier: jest.fn(() => (req, res, next) => {
    if (req.headers['x-test-tier'] === 'free') {
      return res.status(403).json({ error: 'Pro tier required' });
    }
    next();
  })
}));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), logError: jest.fn(), warn: jest.fn() }));
jest.mock('../../src/services/exportSync/exportSyncService', () => ({
  getStatus: jest.fn(),
  startConnect: jest.fn(),
  handleCallback: jest.fn(),
  requestSync: jest.fn(),
  disconnect: jest.fn(),
  listNotionPages: jest.fn(),
  setupNotion: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const service = require('../../src/services/exportSync/exportSyncService');

function buildApp() {
  let routes;
  jest.isolateModules(() => {
    routes = require('../../src/routes/exportSync.routes');
  });
  const app = express();
  app.set('trust proxy', false);
  app.use(express.json());
  app.use('/api/export-sync', routes);
  return app;
}

function configure(on) {
  const vars = {
    BROKER_ENCRYPTION_KEY: 'k'.repeat(48),
    GOOGLE_SHEETS_CLIENT_ID: 'gid',
    GOOGLE_SHEETS_CLIENT_SECRET: 'gs',
    GOOGLE_SHEETS_REDIRECT_URI: 'https://api.example.com/cb',
    NOTION_CLIENT_ID: 'nid',
    NOTION_CLIENT_SECRET: 'ns',
    NOTION_REDIRECT_URI: 'https://api.example.com/ncb'
  };
  for (const [key, value] of Object.entries(vars)) {
    if (on) process.env[key] = value;
    else if (key !== 'BROKER_ENCRYPTION_KEY') delete process.env[key];
  }
  process.env.FRONTEND_URL = 'https://app.example.com';
}

beforeEach(() => {
  jest.clearAllMocks();
  configure(true);
});

test('callback works without a session and redirects to the service URL', async () => {
  service.handleCallback.mockResolvedValue('https://app.example.com/integrations?connected=notion');
  const res = await request(buildApp()).get('/api/export-sync/notion/callback?code=c&state=s');
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe('https://app.example.com/integrations?connected=notion');
  expect(service.handleCallback).toHaveBeenCalledWith('notion', { code: 'c', state: 's', error: undefined });
});

test('callback ignores array-valued query params', async () => {
  service.handleCallback.mockResolvedValue('https://app.example.com/integrations');
  await request(buildApp()).get('/api/export-sync/notion/callback?code=a&code=b&state=s');
  expect(service.handleCallback.mock.calls[0][1].code).toBeUndefined();
});

test('session routes require authentication', async () => {
  const res = await request(buildApp()).get('/api/export-sync/status');
  expect(res.status).toBe(401);
});

test('connect is Pro-gated', async () => {
  const res = await request(buildApp())
    .post('/api/export-sync/google_sheets/connect')
    .set('Authorization', 'Bearer ok')
    .set('x-test-tier', 'free');
  expect(res.status).toBe(403);
  expect(service.startConnect).not.toHaveBeenCalled();
});

test('connect returns the auth URL', async () => {
  service.startConnect.mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x' });
  const res = await request(buildApp()).post('/api/export-sync/google_sheets/connect').set('Authorization', 'Bearer ok');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true, authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x' });
  expect(service.startConnect).toHaveBeenCalledWith('user-1', 'google_sheets');
});

test('unconfigured providers 404 on connect and sync', async () => {
  configure(false);
  const app = buildApp();
  expect((await request(app).post('/api/export-sync/google_sheets/connect').set('Authorization', 'Bearer ok')).status).toBe(404);
  expect((await request(app).post('/api/export-sync/notion/sync').set('Authorization', 'Bearer ok')).status).toBe(404);
  expect((await request(app).post('/api/export-sync/dropbox/connect').set('Authorization', 'Bearer ok')).status).toBe(404);
});

test('sync now is accepted and runs in the background', async () => {
  service.requestSync.mockResolvedValue({ queued: true });
  const res = await request(buildApp()).post('/api/export-sync/notion/sync').set('Authorization', 'Bearer ok');
  expect(res.status).toBe(202);
});

test('disconnect is allowed for any tier', async () => {
  service.disconnect.mockResolvedValue({ disconnected: true });
  const res = await request(buildApp())
    .delete('/api/export-sync/google_sheets')
    .set('Authorization', 'Bearer ok')
    .set('x-test-tier', 'free');
  expect(res.status).toBe(200);
  expect(service.disconnect).toHaveBeenCalledWith('user-1', 'google_sheets');
});

test('notion setup validates the page id', async () => {
  const res = await request(buildApp())
    .post('/api/export-sync/notion/setup')
    .set('Authorization', 'Bearer ok')
    .send({ pageId: '../../etc' });
  expect(res.status).toBe(400);
  expect(service.setupNotion).not.toHaveBeenCalled();
});

test('a revoked Notion grant during setup is a 409 the card can act on, not a 502', async () => {
  // The routes load in an isolated registry; build the error from that same copy.
  let routes;
  let ExportSyncError;
  jest.isolateModules(() => {
    routes = require('../../src/routes/exportSync.routes');
    ({ ExportSyncError } = require('../../src/services/exportSync/http'));
  });
  const app = express();
  app.use(express.json());
  app.use('/api/export-sync', routes);
  service.setupNotion.mockRejectedValue(new ExportSyncError('reauth_required', 'Notion access was revoked or expired. Reconnect Notion.'));
  const res = await request(app)
    .post('/api/export-sync/notion/setup')
    .set('Authorization', 'Bearer ok')
    .send({ pageId: '1a2b3c4d-1111-2222-3333-444455556666' });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('reauth_required');
});
