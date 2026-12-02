const router = require('../../src/routes/oauth2.routes');

describe('OAuth2 route security', () => {
  test('runs CSRF validation before authentication on consent approval', () => {
    const layer = router.stack.find(candidate =>
      candidate.route?.path === '/authorize' && candidate.route.methods.post
    );

    expect(layer).toBeDefined();
    expect(layer.route.stack.map(handler => handler.handle.name).slice(0, 2))
      .toEqual(['requireCsrf', 'authenticate']);
  });
});

describe('Client ID Metadata Document authorization limit', () => {
  const env = { ...process.env };
  afterAll(() => {
    process.env = env;
    jest.dontMock('../../src/middleware/auth');
    jest.dontMock('../../src/controllers/oauth2.controller');
  });

  function buildApp() {
    let app;
    jest.isolateModules(() => {
      process.env.OAUTH_METADATA_CLIENT_RATE_LIMIT_MAX = '2';
      jest.doMock('../../src/middleware/auth', () => ({
        authenticate: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
        optionalAuth: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
        requireAdmin: (req, res, next) => next()
      }));
      jest.doMock('../../src/controllers/oauth2.controller', () => new Proxy({}, {
        get: () => (req, res) => res.json({ ok: true })
      }));
      const express = require('express');
      app = express();
      app.use('/api/oauth', require('../../src/routes/oauth2.routes'));
    });
    return app;
  }

  test('limits requests whose client_id is a metadata document URL, per user', async () => {
    const request = require('supertest');
    const app = buildApp();
    const cimd = encodeURIComponent('https://attacker.example/c/1');
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await request(app).get(`/api/oauth/authorize?client_id=${cimd}`)).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
  });

  test('does not count other clients (the Discourse sign-in)', async () => {
    const request = require('supertest');
    const app = buildApp();
    for (let i = 0; i < 4; i++) {
      expect((await request(app).get('/api/oauth/authorize?client_id=0123456789abcdef0123456789abcdef')).status).toBe(200);
    }
  });
});
