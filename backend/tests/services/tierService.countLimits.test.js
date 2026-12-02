jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const db = require('../../src/config/database');
const TierService = require('../../src/services/tierService');
const priceAlertsController = require('../../src/controllers/priceAlerts.controller');
const watchlistController = require('../../src/controllers/watchlist.controller');

function createResponse() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; }
  };
}

describe('price alert and watchlist count limits', () => {
  let billingSpy;
  let tierSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    billingSpy = jest.spyOn(TierService, 'isBillingEnabled');
    tierSpy = jest.spyOn(TierService, 'getUserTier').mockResolvedValue('pro');
  });

  afterEach(() => {
    billingSpy.mockRestore();
    tierSpy.mockRestore();
  });

  describe('TierService checks', () => {
    test('are unlimited without billing and run no count query', async () => {
      billingSpy.mockResolvedValue(false);

      for (const check of [
        TierService.canCreatePriceAlert('u-1'),
        TierService.canCreateWatchlist('u-1'),
        TierService.canAddWatchlistSymbol('u-1', 'w-1')
      ]) {
        await expect(check).resolves.toEqual(expect.objectContaining({ allowed: true, limit: null }));
      }
      expect(db.query).not.toHaveBeenCalled();
    });

    test.each([
      ['canCreatePriceAlert', 100, /price_alerts WHERE user_id = \$1 AND is_active = true/],
      ['canCreateWatchlist', 20, /FROM watchlists WHERE user_id = \$1/],
      ['canAddWatchlistSymbol', 100, /FROM watchlist_items WHERE watchlist_id = \$1/]
    ])('%s blocks at the Pro limit of %i when billing is on', async (method, limit, sql) => {
      billingSpy.mockResolvedValue(true);

      db.query.mockResolvedValueOnce({ rows: [{ count: String(limit - 1) }] });
      await expect(TierService[method]('u-1', 'w-1')).resolves.toEqual(expect.objectContaining({ allowed: true, limit, current: limit - 1 }));
      expect(db.query.mock.calls[0][0]).toMatch(sql);

      db.query.mockResolvedValueOnce({ rows: [{ count: String(limit) }] });
      await expect(TierService[method]('u-1', 'w-1')).resolves.toEqual(expect.objectContaining({ allowed: false, limit, current: limit }));
    });
  });

  describe('controllers', () => {
    test('createPriceAlert returns a 403 tier-limit error at the limit', async () => {
      billingSpy.mockResolvedValue(true);
      db.query.mockResolvedValueOnce({ rows: [{ count: '100' }] });
      const res = createResponse();
      const next = jest.fn();

      await priceAlertsController.createPriceAlert({
        user: { id: 'u-1' },
        body: { symbol: 'AAPL', alert_type: 'above', target_price: 200 }
      }, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(res.payload).toEqual(expect.objectContaining({
        success: false,
        code: 'TIER_LIMIT_EXCEEDED',
        limit_key: 'maxPriceAlerts',
        limit: 100,
        current: 100,
        currentTier: 'pro'
      }));
      expect(res.payload.error).toMatch(/limit of 100 active price alerts/);
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    test('createWatchlist returns a 403 tier-limit error at the limit', async () => {
      billingSpy.mockResolvedValue(true);
      db.query.mockResolvedValueOnce({ rows: [{ count: '20' }] });
      const res = createResponse();

      await watchlistController.createWatchlist({ user: { id: 'u-1' }, body: { name: 'Swing' } }, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(res.payload).toEqual(expect.objectContaining({ code: 'TIER_LIMIT_EXCEEDED', limit_key: 'maxWatchlists', limit: 20 }));
      expect(db.query).toHaveBeenCalledTimes(1);
    });

    test('addSymbolToWatchlist returns a 403 tier-limit error when the watchlist is full', async () => {
      billingSpy.mockResolvedValue(true);
      db.query
        .mockResolvedValueOnce({ rows: [{ id: 'w-1' }] })
        .mockResolvedValueOnce({ rows: [{ count: '100' }] });
      const res = createResponse();

      await watchlistController.addSymbolToWatchlist({
        user: { id: 'u-1' },
        params: { id: 'w-1' },
        body: { symbol: 'msft' }
      }, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(res.payload).toEqual(expect.objectContaining({ code: 'TIER_LIMIT_EXCEEDED', limit_key: 'maxSymbolsPerWatchlist', limit: 100 }));
      expect(db.query).toHaveBeenCalledTimes(2);
    });

    test('createWatchlist is not limited on self-hosted installs', async () => {
      billingSpy.mockResolvedValue(false);
      db.query.mockResolvedValueOnce({ rows: [{ id: 'w-new', name: 'Swing' }] });
      const res = createResponse();

      await watchlistController.createWatchlist({ user: { id: 'u-1' }, body: { name: 'Swing' } }, res, jest.fn());

      expect(res.statusCode).toBe(201);
      expect(db.query).toHaveBeenCalledTimes(1);
      expect(db.query.mock.calls[0][0]).toMatch(/INSERT INTO watchlists/);
    });
  });
});
