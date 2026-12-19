const crypto = require('crypto');

const mockDb = { endpoint: null, deliveries: [] };

jest.mock('../../src/config/database', () => ({
  query: jest.fn(async (sql, params) => {
    if (sql.includes('FROM trade_intake_endpoints WHERE token_hash')) {
      return { rows: mockDb.endpoint && mockDb.endpoint.token_hash === params[0] ? [mockDb.endpoint] : [] };
    }
    if (sql.includes('INSERT INTO trade_intake_deliveries')) {
      mockDb.deliveries.push({ status_code: params[1], error_message: params[7], results: JSON.parse(params[8]) });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO trade_intake_endpoints')) {
      mockDb.endpoint = { id: 'ep-1', user_id: params[0], token_hash: params[1], token_prefix: params[2], created_at: 'now' };
      return { rows: [mockDb.endpoint], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  }),
  connect: jest.fn()
}));
jest.mock('../../src/services/tierService', () => ({ getUserTier: jest.fn(async () => 'pro') }));
jest.mock('../../src/services/brokerSync/encryptionService', () => ({
  encrypt: value => `enc:${value}`,
  decrypt: value => value.replace(/^enc:/, '')
}));
jest.mock('../../src/services/tradeIntake/processor', () => ({
  processDelivery: jest.fn(async (_userId, items) => ({
    results: items.map(item => ({ index: item.index, symbol: item.symbol, status: 'created', trade_id: 't-1' })),
    created: items.length,
    updated: 0,
    duplicates: 0,
    failed: 0
  }))
}));
jest.mock('../../src/middleware/auth', () => ({
  authenticate: jest.fn((req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  })
}));
jest.mock('../../src/middleware/tierAuth', () => ({
  requiresTier: () => (req, res, next) => (req.headers['x-test-free'] ? res.status(403).json({ error: 'Pro tier required' }) : next())
}));

const express = require('express');
const request = require('supertest');
const TierService = require('../../src/services/tierService');
const { processDelivery } = require('../../src/services/tradeIntake/processor');
const store = require('../../src/services/tradeIntake/endpointStore');
const publicRoutes = require('../../src/routes/tradeIntakePublic.routes');
const managementRoutes = require('../../src/routes/tradeIntake.routes');

const TOKEN = `tti_${crypto.randomBytes(32).toString('base64url')}`;

function buildApp() {
  const app = express();
  app.set('trust proxy', false);
  const loggedUrls = [];
  app.use((req, res, next) => {
    res.on('finish', () => loggedUrls.push(req.originalUrl));
    next();
  });
  // Same order the server needs: public ingest before the JSON parser.
  app.use('/api/trade-intake/in', publicRoutes);
  app.use(express.json());
  app.use('/api/trade-intake', managementRoutes);
  app.loggedUrls = loggedUrls;
  return app;
}

const fill = { symbol: 'AAPL', action: 'buy', quantity: '1', price: '100', time: '2026-03-02T14:30:00Z' };
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  mockDb.endpoint = {
    id: `ep-${crypto.randomUUID()}`,
    user_id: 'user-1',
    token_hash: store.hashToken(TOKEN),
    token_prefix: TOKEN.slice(0, 10),
    signing_secret_encrypted: null
  };
  mockDb.deliveries = [];
  jest.clearAllMocks();
  TierService.getUserTier.mockResolvedValue('pro');
});

describe('public trade intake route', () => {
  test('accepts a TradingView text/plain JSON body and logs the delivery without the token', async () => {
    const app = buildApp();
    const response = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'text/plain; charset=utf-8')
      .send(JSON.stringify(fill));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ received: 1, created: 1, failed: 0 });
    expect(processDelivery).toHaveBeenCalledWith('user-1', [expect.objectContaining({ symbol: 'AAPL', quantity: 1, price: 100 })], expect.any(Object));
    await flush();
    expect(mockDb.deliveries[0]).toMatchObject({ status_code: 200 });
    expect(app.loggedUrls[0]).toBe('/api/trade-intake/in/[redacted]');
    expect(app.loggedUrls.join()).not.toContain(TOKEN);
  });

  test('returns 404 with JSON for unknown and malformed tokens', async () => {
    const app = buildApp();
    const unknown = await request(app).post(`/api/trade-intake/in/tti_${'a'.repeat(43)}`).send(fill);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Not found', details: 'This trade intake URL is unknown or has been revoked.' });

    const malformed = await request(app).post('/api/trade-intake/in/nope').send(fill);
    expect(malformed.status).toBe(404);
  });

  test('returns 400 with error and details for invalid JSON and invalid items', async () => {
    const app = buildApp();
    const badJson = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'text/plain')
      .send('{"price": {{strategy.order.price}}}');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toContain('not valid JSON');
    expect(badJson.body.details).toBeDefined();

    const badItem = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .send({ ...fill, quantity: 'abc' });
    expect(badItem.status).toBe(400);
    expect(badItem.body.details[0]).toMatchObject({ index: 0, field: 'quantity' });
    expect(processDelivery).not.toHaveBeenCalled();
  });

  test('rejects imprecise and overflowing quantities together before processing any fills', async () => {
    const response = await request(buildApp()).post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'application/json')
      .send(`[${JSON.stringify(fill)},
        {"symbol":"AAPL","action":"buy","volume":1000000000.00000001,"price":1},
        {"symbol":"AAPL","action":"buy","quantity":"1e12","price":1}]`);
    expect(response.status).toBe(400);
    expect(response.body.details).toEqual([
      expect.objectContaining({ index: 1, field: 'quantity', message: expect.stringMatching(/precision/i) }),
      expect.objectContaining({ index: 2, field: 'quantity', message: expect.stringMatching(/range/i) })
    ]);
    expect(processDelivery).not.toHaveBeenCalled();
  });

  test('rejects bodies over 64 KB with 413', async () => {
    const app = buildApp();
    const response = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ ...fill, notes: 'x'.repeat(70 * 1024) }));
    expect(response.status).toBe(413);
    expect(response.body.error).toBe('Payload too large');
  });

  test('refuses deliveries for users who are no longer Pro', async () => {
    TierService.getUserTier.mockResolvedValue('free');
    const response = await request(buildApp()).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
    expect(response.status).toBe(403);
    expect(response.body.error).toBe('Pro tier required');
    expect(processDelivery).not.toHaveBeenCalled();
  });

  test('requires a valid HMAC signature once a signing secret is set', async () => {
    const secret = 'ttis_test-secret';
    mockDb.endpoint.signing_secret_encrypted = `enc:${secret}`;
    const app = buildApp();
    const body = JSON.stringify(fill);

    const unsigned = await request(app).post(`/api/trade-intake/in/${TOKEN}`).set('Content-Type', 'application/json').send(body);
    expect(unsigned.status).toBe(401);

    const timestamp = String(Math.floor(Date.now() / 1000));
    const wrong = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'application/json')
      .set('X-TradeTally-Timestamp', timestamp)
      .set('X-TradeTally-Signature', 'sha256=deadbeef')
      .send(body);
    expect(wrong.status).toBe(401);

    const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    const signed = await request(app)
      .post(`/api/trade-intake/in/${TOKEN}`)
      .set('Content-Type', 'application/json')
      .set('X-TradeTally-Timestamp', timestamp)
      .set('X-TradeTally-Signature', `sha256=${signature}`)
      .send(body);
    expect(signed.status).toBe(200);
  });

  test('checks the signature before the subscription, so unsigned callers learn nothing about the account', async () => {
    mockDb.endpoint.signing_secret_encrypted = 'enc:ttis_test-secret';
    TierService.getUserTier.mockResolvedValue('free');
    const response = await request(buildApp()).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
    expect(response.status).toBe(401);
    expect(TierService.getUserTier).not.toHaveBeenCalled();
  });

  test('only authenticated deliveries update "last received"', async () => {
    const db = require('../../src/config/database');
    const touches = () => db.query.mock.calls.filter(([sql]) => sql.includes('SET last_used_at')).length;

    mockDb.endpoint.signing_secret_encrypted = 'enc:ttis_test-secret';
    const unsigned = await request(buildApp()).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
    expect(unsigned.status).toBe(401);
    await flush();
    expect(touches()).toBe(0);

    mockDb.endpoint.signing_secret_encrypted = null;
    const accepted = await request(buildApp()).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
    expect(accepted.status).toBe(200);
    await flush();
    expect(touches()).toBe(1);
    const [sql] = db.query.mock.calls.find(([text]) => text.includes('SET last_used_at'));
    expect(sql).toContain("INTERVAL '1 minute'");
  });

  test('rate limits per intake URL', async () => {
    const app = buildApp();
    for (let i = 0; i < 60; i += 1) {
      const response = await request(app).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
      expect(response.status).toBe(200);
    }
    const limited = await request(app).post(`/api/trade-intake/in/${TOKEN}`).send(fill);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: 'Too many requests' });
  });

  test('answers non-POST methods with 405', async () => {
    const response = await request(buildApp()).get(`/api/trade-intake/in/${TOKEN}`);
    expect(response.status).toBe(405);
  });
});

describe('trade intake management routes', () => {
  test('creates a URL and returns the token once with its ingest path', async () => {
    const response = await request(buildApp()).post('/api/trade-intake/endpoint');
    expect(response.status).toBe(201);
    expect(response.body.token).toMatch(store.TOKEN_PATTERN);
    expect(response.body.path).toBe(`/trade-intake/in/${response.body.token}`);
    expect(mockDb.endpoint.token_hash).toBe(store.hashToken(response.body.token));
    expect(response.body.endpoint).not.toHaveProperty('token_hash');
  });

  test('status reports the integration as enabled with limits', async () => {
    const response = await request(buildApp()).get('/api/trade-intake/status');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      enabled: true,
      tier_allowed: true,
      ingest_path: '/trade-intake/in/',
      limits: { max_body_bytes: 65536, max_items: 50 }
    });
  });
});
