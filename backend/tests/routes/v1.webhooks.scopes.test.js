// API-key scope checks on /api/v1/webhooks. A read-only key must not create,
// change, delete or test a webhook, nor list them (the list exposes
// destination URLs and custom headers).

jest.mock('../../src/middleware/apiKeyAuth', () => {
  const actual = jest.requireActual('../../src/middleware/apiKeyAuth');
  return {
    ...actual,
    // x-test-scopes simulates an API key with those scopes; no header is a
    // session (JWT) request, which requireApiScope lets through.
    flexibleAuth: jest.fn((req, _res, next) => {
      req.user = { id: 'user-1' };
      const scopes = req.headers['x-test-scopes'];
      if (scopes !== undefined) {
        req.apiKey = { id: 'key-1', effectiveScopes: scopes ? scopes.split(',') : [] };
      }
      next();
    })
  };
});
jest.mock('../../src/middleware/tierAuth', () => ({
  requiresTier: () => (_req, _res, next) => next()
}));
jest.mock('../../src/controllers/v1/webhook.controller', () => {
  const ok = (name) => jest.fn((_req, res) => res.status(200).json({ handler: name }));
  return {
    listWebhooks: ok('list'),
    createWebhook: ok('create'),
    updateWebhook: ok('update'),
    deleteWebhook: ok('delete'),
    testWebhook: ok('test'),
    listWebhookDeliveries: ok('deliveries')
  };
});

const express = require('express');
const request = require('supertest');
const webhookRoutes = require('../../src/routes/v1/webhook.routes');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/webhooks', webhookRoutes);
  return app;
}

const createBody = { url: 'https://hooks.zapier.com/hooks/standard/1/abc/', eventTypes: ['trade.created'] };

const allCalls = [
  ['POST /', (agent) => agent.post('/api/v1/webhooks').send(createBody)],
  ['PUT /:id', (agent) => agent.put('/api/v1/webhooks/wh-1').send({ description: 'x' })],
  ['DELETE /:id', (agent) => agent.delete('/api/v1/webhooks/wh-1')],
  ['POST /:id/test', (agent) => agent.post('/api/v1/webhooks/wh-1/test')],
  ['GET /', (agent) => agent.get('/api/v1/webhooks')],
  ['GET /:id/deliveries', (agent) => agent.get('/api/v1/webhooks/wh-1/deliveries')]
];

describe('v1 webhook route API-key scopes', () => {
  const app = buildApp();

  test.each(allCalls)('%s rejects a trades:read-only key', async (_name, call) => {
    const res = await call(request(app)).set('x-test-scopes', 'trades:read');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    expect(res.body.error.message).toBe('Missing required scope: trades:write');
  });

  test.each(allCalls)('%s works with a trades:read + trades:write key', async (_name, call) => {
    const res = await call(request(app)).set('x-test-scopes', 'trades:read,trades:write');
    expect(res.status).toBe(200);
  });

  test.each(allCalls)('%s is unchanged for session users', async (_name, call) => {
    const res = await call(request(app));
    expect(res.status).toBe(200);
  });

  test('a key without trades:read cannot list webhooks', async () => {
    const res = await request(app).get('/api/v1/webhooks').set('x-test-scopes', 'alerts:read,trades:write');
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Missing required scope: trades:read');
  });
});
