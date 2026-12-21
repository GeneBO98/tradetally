jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({ isConfigured: () => true }));
jest.mock('../../src/utils/alpacaMarketData', () => ({
  isConfigured: () => true,
  getOptionSnapshots: async positions => ({ [positions[0]._positionKey]: { price: 1 } })
}));

const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');
const User = require('../../src/models/User');
const TierService = require('../../src/services/tierService');
const controller = require('../../src/controllers/trade.controller');

afterEach(() => jest.restoreAllMocks());

test('open positions price stock, futures and short options in contract units', async () => {
  jest.spyOn(Trade, 'findOpenPositionsByUser').mockResolvedValue([
    { symbol: 'ABC', side: 'long', quantity: '2', entry_price: '10', instrument_type: 'stock' },
    { symbol: 'MESH26', side: 'long', quantity: '3', entry_price: '5000', instrument_type: 'future', point_value: '5' },
    { symbol: 'MRVL', underlying_symbol: 'MRVL', strike_price: 65, expiration_date: '2028-02-20',
      option_type: 'put', side: 'short', quantity: 2, entry_price: 1.5, contract_size: 100, instrument_type: 'option' }
  ].map(t => ({ ...t, original_currency: 'USD' })));
  jest.spyOn(User, 'getSettings').mockResolvedValue({ account_currency: 'USD' });
  jest.spyOn(TierService, 'isBillingEnabled').mockResolvedValue(true);
  db.query.mockResolvedValue({ rows: [{ symbol: 'ABC', current_price: '12' }, { symbol: 'MESH26', current_price: '4990' }] });
  const res = { json: jest.fn() };
  await controller.getOpenPositionsWithQuotes({ user: { id: 'me' }, headers: { host: 'localhost' }, query: {} }, res, err => { throw err; });
  const { positions } = res.json.mock.calls[0][0];
  expect(positions).toHaveLength(3);
  expect(positions[0]).toMatchObject({ currentValue: 74850, unrealizedPnL: -150, unrealizedPnLPercent: -0.2 });
  expect(positions[1]).toMatchObject({ currentValue: 200, unrealizedPnL: 100, fx_rate: 1 });
  expect(positions[1].unrealizedPnLPercent).toBeCloseTo(100 / 3);
  expect(positions[2]).toMatchObject({ currentValue: 24, unrealizedPnL: 4, unrealizedPnLPercent: 20 });
});

test('a futures root is not priced from the stock that shares its ticker', async () => {
  jest.spyOn(Trade, 'findOpenPositionsByUser').mockResolvedValue([
    { symbol: 'ES', side: 'long', quantity: '1', entry_price: '5000', instrument_type: 'future', point_value: '50', original_currency: 'USD' }
  ]);
  jest.spyOn(User, 'getSettings').mockResolvedValue({ account_currency: 'USD' });
  jest.spyOn(TierService, 'isBillingEnabled').mockResolvedValue(true);
  db.query.mockResolvedValue({ rows: [{ symbol: 'ES', current_price: '68' }] });
  const res = { json: jest.fn() };
  await controller.getOpenPositionsWithQuotes({ user: { id: 'me' }, headers: { host: 'localhost' }, query: {} }, res, err => { throw err; });
  const [position] = res.json.mock.calls[0][0].positions;
  expect(position.currentPrice ?? null).toBeNull();
  expect(position.unrealizedPnL ?? null).toBeNull();
});
