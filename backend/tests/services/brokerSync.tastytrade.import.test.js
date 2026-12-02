// End-to-end through the real ibkrService.getExistingContext/importTrades:
// a position opened in one sync and closed in the next must update the
// stored open trade, not create a second one.

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({
  create: jest.fn(async (_userId, trade) => ({ id: `created-${trade.symbol}` })),
  calculateRValue: jest.fn().mockReturnValue(null)
}));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateApiCredentials: jest.fn()
}));
jest.mock('../../src/services/tierService', () => ({
  hasBrokerSyncBetaAccess: jest.fn(async () => false)
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidateUserCache: jest.fn(), invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({
  rebuildUserGroupsSafe: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../../src/services/brokerTradeExclusions', () => ({
  list: jest.fn().mockResolvedValue([]),
  matches: jest.fn().mockReturnValue(false)
}));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const axios = require('axios');
const db = require('../../src/config/database');
const Trade = require('../../src/models/Trade');
const tastytrade = require('../../src/services/brokerSync/tastytradeService');

const ACCOUNT = '5WX01234';
const connection = {
  id: 'conn-1', userId: 'user-1', brokerType: 'tastytrade', brokerEnvironment: 'live',
  apiCredentials: { clientSecret: 'secret', refreshToken: 'refresh' }
};

function transaction(id, action, price, executedAt) {
  return {
    id, 'account-number': ACCOUNT, 'transaction-type': 'Trade', 'transaction-sub-type': action,
    'instrument-type': 'Equity Option', symbol: 'SPY   250117P00500000', 'underlying-symbol': 'SPY',
    action, quantity: '1', price, 'executed-at': executedAt, 'order-id': 900 + id, currency: 'USD'
  };
}

function mockTastytrade(items) {
  axios.post.mockResolvedValue({ data: { access_token: 'access' } });
  axios.get.mockImplementation(async url => {
    if (url.endsWith('/customers/me/accounts')) {
      return { data: { data: { items: [{ account: { 'account-number': ACCOUNT, 'opened-at': '2024-01-01T00:00:00Z' } }] } } };
    }
    if (url.includes('/transactions')) {
      return { data: { data: { items }, pagination: { 'total-pages': 1 } } };
    }
    throw new Error(`Unexpected request ${url}`);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  console.log.mockRestore();
});

test('closing fill in a later sync updates the stored open option trade', async () => {
  const openExecution = { entryTime: '2025-01-02T15:00:00+00:00', entryPrice: 3.25, quantity: 1, side: 'short', commission: 0, fees: 0 };
  const openRow = {
    id: 'trade-1', symbol: 'SPY', side: 'short', quantity: '1', entry_price: '3.25', exit_price: null,
    entry_time: '2025-01-02T15:00:00Z', exit_time: null, trade_date: '2025-01-02', pnl: null, commission: '0',
    broker: 'tastytrade', executions: [openExecution], instrument_type: 'option', strike_price: '500.0000',
    expiration_date: '2025-01-17', option_type: 'put', conid: null, account_identifier: ACCOUNT,
    stop_loss: null, contract_size: 100, point_value: null, underlying_asset: null
  };

  // Each query returns its own row objects, as Postgres would.
  const freshRow = () => ({ ...openRow, executions: [{ ...openExecution }] });
  db.query.mockImplementation(async (sql) => {
    if (/exit_price IS NULL\s+AND exit_time IS NULL/.test(sql)) return { rows: [freshRow()] };
    if (/exit_price IS NOT NULL/.test(sql)) return { rows: [] };
    if (/SELECT id, symbol, side, quantity, entry_price, exit_price/.test(sql)) return { rows: [freshRow()] };
    if (/^\s*UPDATE trades/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [] };
  });

  mockTastytrade([
    transaction(1, 'Sell to Open', '3.25', '2025-01-02T15:00:00.000+00:00'),
    transaction(2, 'Buy to Close', '1.10', '2025-01-08T15:00:00.000+00:00')
  ]);

  const result = await tastytrade.syncTrades(connection, {});

  expect(result).toMatchObject({ imported: 0, updated: 1 });
  expect(Trade.create).not.toHaveBeenCalled();
  const update = db.query.mock.calls.find(([sql]) => /^\s*UPDATE trades/.test(sql));
  const params = update[1];
  expect(params[15]).toBe('trade-1');
  expect(Number(params[3])).toBeCloseTo(1.1, 6); // exit price
  expect(Number(params[6])).toBeCloseTo((3.25 - 1.1) * 100, 6); // P&L with the x100 multiplier
});

test('a fresh history creates trades through Trade.create with option fields', async () => {
  db.query.mockResolvedValue({ rows: [] });
  mockTastytrade([
    transaction(1, 'Sell to Open', '3.25', '2025-01-02T15:00:00.000+00:00'),
    transaction(2, 'Buy to Close', '1.10', '2025-01-08T15:00:00.000+00:00')
  ]);

  const result = await tastytrade.syncTrades(connection, {});
  expect(result).toMatchObject({ imported: 1, updated: 0 });
  const [, created] = Trade.create.mock.calls[0];
  expect(created).toMatchObject({
    symbol: 'SPY', instrumentType: 'option', strikePrice: 500, optionType: 'put', expirationDate: '2025-01-17',
    contractSize: 100, broker: 'tastytrade', brokerConnectionId: 'conn-1', accountIdentifier: ACCOUNT
  });
});

test('a crypto close seen only by a later windowed sync updates the stored open trade', async () => {
  const { computeTradePnl } = require('../../src/services/pnlEngine');
  const crypto = (id, action, quantity, price, executedAt) => ({
    id, 'account-number': ACCOUNT, 'transaction-type': 'Trade', 'transaction-sub-type': action,
    'instrument-type': 'Cryptocurrency', symbol: 'BTC/USD', action, quantity, price,
    'executed-at': executedAt, 'order-id': 900 + id, currency: 'USD'
  });

  // Sync 1 stores the open long the way Trade.create persists it.
  db.query.mockResolvedValue({ rows: [] });
  mockTastytrade([crypto(1, 'Buy', '0.5', '60000', '2025-01-05T15:00:00.000+00:00')]);
  await tastytrade.syncTrades(connection, {});
  const [, created] = Trade.create.mock.calls[0];
  const stored = JSON.parse(JSON.stringify(computeTradePnl({
    side: created.side, instrumentType: 'crypto', executions: created.executionData
  }).annotatedExecutions));
  const openRow = {
    id: 'btc-1', symbol: 'BTC', side: 'long', quantity: '0.5', entry_price: '60000', exit_price: null,
    entry_time: '2025-01-05T15:00:00Z', exit_time: null, trade_date: '2025-01-05', pnl: null, commission: '0',
    broker: 'tastytrade', executions: stored, instrument_type: 'crypto', strike_price: null,
    expiration_date: null, option_type: null, conid: null, account_identifier: ACCOUNT,
    stop_loss: null, contract_size: null, point_value: null, underlying_asset: null
  };
  const freshRow = () => JSON.parse(JSON.stringify(openRow));
  Trade.create.mockClear();
  db.query.mockReset();
  db.query.mockImplementation(async (sql) => {
    if (/exit_price IS NULL\s+AND exit_time IS NULL/.test(sql)) return { rows: [freshRow()] };
    if (/exit_price IS NOT NULL/.test(sql)) return { rows: [] };
    if (/SELECT id, symbol, side, quantity, entry_price, exit_price/.test(sql)) return { rows: [freshRow()] };
    if (/^\s*UPDATE trades/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [] };
  });

  // Sync 2 starts after the buy and sees only the sell.
  mockTastytrade([crypto(2, 'Sell', '0.5', '64000', '2025-02-05T15:00:00.000+00:00')]);
  const result = await tastytrade.syncTrades(connection, { startDate: '2025-02-01' });

  expect(result).toMatchObject({ imported: 0, updated: 1 });
  expect(Trade.create).not.toHaveBeenCalled();
  const params = db.query.mock.calls.find(([sql]) => /^\s*UPDATE trades/.test(sql))[1];
  expect(params[15]).toBe('btc-1');
  expect(Number(params[3])).toBeCloseTo(64000, 6);
  expect(Number(params[6])).toBeCloseTo(2000, 6);
});
