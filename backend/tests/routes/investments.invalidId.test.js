const mockHandler = jest.fn((_req, res) => res.json({ ok: true }));
jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => { req.user = { id: 'user-1' }; next(); }
}));
jest.mock('../../src/middleware/tierAuth', () => ({ requiresTier: () => (_req, _res, next) => next() }));
jest.mock('../../src/controllers/investments.controller', () => new Proxy({}, {
  get: (_target, prop) => (prop === '__esModule' ? false : mockHandler)
}));

const express = require('express');
const request = require('supertest');

describe('investment routes with an id that is not a saved record', () => {
  const app = express();
  app.use('/api/investments', require('../../src/routes/investments.routes'));

  beforeEach(() => mockHandler.mockClear());

  test.each([
    ['get', '/holdings/trade-NOW', 'Holding not found'],
    ['get', '/holdings/trade-NOW/lots', 'Holding not found'],
    ['get', '/holdings/trade-NOW/dividends', 'Holding not found'],
    ['delete', '/holdings/trade-NOW', 'Holding not found'],
    ['get', '/valuations/abc', 'Valuation not found']
  ])('%s %s returns 404', async (method, path, error) => {
    const res = await request(app)[method](`/api/investments${path}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error });
    expect(mockHandler).not.toHaveBeenCalled();
  });

  test('a real id still reaches the controller', async () => {
    await request(app).get('/api/investments/holdings/3f2b8c1e-9d4a-4b6f-8a21-0c5d7e9f1a2b').expect(200);
    expect(mockHandler).toHaveBeenCalledTimes(1);
  });
});
