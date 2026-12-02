// POST /api/v1/trades/import must parse the multipart body like the web
// route does; without multer req.file is always undefined and every import
// fails with "No file uploaded".
jest.mock('../../src/middleware/auth', () => ({
  ...jest.requireActual('../../src/middleware/auth'),
  authenticate: (req, res, next) => {
    req.user = { id: 'user-1' };
    next();
  }
}));
jest.mock('../../src/controllers/trade.controller');

const express = require('express');
const request = require('supertest');
const tradeController = require('../../src/controllers/trade.controller');
const v1Routes = require('../../src/routes/v1/trade.routes');

describe('POST /api/v1/trades/import', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/v1/trades', v1Routes);
    app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    tradeController.importTrades.mockImplementation((req, res) => {
      res.json({
        file_name: req.file?.originalname || null,
        size: req.file?.size || 0,
        broker: req.body.broker || null
      });
    });
  });

  test('passes the uploaded file and form fields to the import controller', async () => {
    const res = await request(app)
      .post('/api/v1/trades/import')
      .field('broker', 'generic')
      .attach('file', Buffer.from('Symbol,Side\nAAPL,buy\n'), 'trades.csv');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ file_name: 'trades.csv', size: 21, broker: 'generic' });
    expect(tradeController.importTrades).toHaveBeenCalledTimes(1);
  });

  test('rejects unsupported file types before the controller runs', async () => {
    const res = await request(app)
      .post('/api/v1/trades/import')
      .attach('file', Buffer.from('MZ'), 'payload.exe');

    expect(res.status).toBe(400);
    expect(tradeController.importTrades).not.toHaveBeenCalled();
  });
});
