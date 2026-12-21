/**
 * Position-cycle import for the generic OAuth broker path (Trading 212,
 * Alpaca, TradeStation, Webull): oauthBrokerBase.syncTrades.
 *
 * The old path paired fills per lot (pairFillsToTrades + importTrades):
 *  - a scale-out stored the full entry fill on every lot it closed, so the
 *    P&L engine recomputed doubled quantity and fees;
 *  - the order-id duplicate rule then dropped the second scale-out;
 *  - an open lot never closed on a later sync; the closing fill opened a
 *    phantom opposite position instead.
 *
 * These tests drive syncTrades end to end against an in-memory trades table
 * whose Trade.create/Trade.update run the real P&L engine, so they check what
 * the journal would actually hold.
 */
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateOAuthTokens: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({ rebuildUserGroupsSafe: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn().mockResolvedValue() }));

const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');
const OptionStrategyGroupingService = require('../../src/services/optionStrategyGroupingService');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const OAuthBrokerBase = require('../../src/services/brokerSync/oauthBrokerBase');
const trading212Service = require('../../src/services/brokerSync/trading212Service');
const webullService = require('../../src/services/brokerSync/webullService');
const alpacaService = require('../../src/services/brokerSync/alpacaService');
const tradestationService = require('../../src/services/brokerSync/tradestationService');

// ---------------------------------------------------------------------------
// In-memory trades table
// ---------------------------------------------------------------------------
let store;

function engine(row) {
  return computeTradePnl({
    side: row.side,
    instrumentType: row.instrument_type,
    contractSize: row.contract_size,
    pointValue: row.point_value,
    fallbackCommission: row.commission,
    fallbackFees: row.fees,
    executions: row.executions
  });
}

function applyEngine(row) {
  const { aggregate, annotatedExecutions } = engine(row);
  row.executions = annotatedExecutions;
  row.quantity = aggregate.quantity || row.quantity;
  row.entry_price = aggregate.entry_price ?? row.entry_price;
  if (aggregate.exit_price != null) row.exit_price = aggregate.exit_price;
  row.commission = aggregate.commission;
  row.fees = aggregate.fees;
  row.pnl = aggregate.pnl;
  row.closed = aggregate.is_fully_closed;
  return aggregate;
}

function createRow(userId, data) {
  const instrumentType = data.instrumentType || 'stock';
  const row = {
    id: `t${store.nextId++}`,
    user_id: userId,
    broker: data.broker,
    broker_connection_id: data.brokerConnectionId || null,
    broker_trade_id: data.broker_trade_id || null,
    symbol: String(data.symbol).toUpperCase(),
    side: data.side,
    account_identifier: data.accountIdentifier || null,
    instrument_type: instrumentType,
    contract_size: instrumentType === 'option' ? 100 : null,
    point_value: data.pointValue ?? null,
    trade_date: data.tradeDate,
    entry_time: data.entryTime,
    exit_time: data.exitTime || null,
    entry_price: data.entryPrice,
    exit_price: data.exitPrice ?? null,
    quantity: data.quantity,
    commission: data.commission ?? 0,
    fees: data.fees ?? 0,
    original_currency: data.originalCurrency || 'USD',
    exchange_rate: data.exchangeRate ?? 1,
    executions: data.executionData || data.executions || []
  };
  applyEngine(row);
  store.rows.push(row);
  return row;
}

function dateOnly(value) {
  if (!value) return null;
  return typeof value === 'string' ? value.slice(0, 10) : new Date(value).toISOString().slice(0, 10);
}

function routeQuery(sql, params = []) {
  const text = sql.replace(/\s+/g, ' ');
  const userRows = store.rows.filter(row => row.user_id === params[0]);

  if (/^UPDATE trades SET broker_trade_id/i.test(text.trim())) {
    const [tradeId, userId, brokerTradeId] = [params[1], params[2], params[0]];
    const row = store.rows.find(r => r.id === tradeId && r.user_id === userId && r.broker_trade_id == null);
    if (row) row.broker_trade_id = brokerTradeId;
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  // Shared cycle import: identity of every synced row for the broker.
  if (/sync_fingerprint/.test(text)) {
    return {
      rows: userRows
        .filter(row => row.broker === params[1] && row.broker_trade_id != null)
        .map(row => ({
          id: row.id,
          broker_trade_id: row.broker_trade_id,
          fingerprint: row.executions?.[0]?.sync_fingerprint ?? null,
          fill_ids: row.executions?.[0]?.sync_fill_ids ?? null,
          fill_legs: row.executions?.[0]?.sync_fill_legs ?? null
        }))
    };
  }
  // Base path: stored trades seeded back into the cycle builder.
  if (/broker_connection_id = \$3/.test(text)) {
    const since = params[3] ? Date.parse(`${params[3]}T00:00:00Z`) - 86400000 : null;
    return {
      rows: userRows.filter(row => row.broker === params[1]
        && (row.broker_connection_id === params[2]
          || (row.broker_connection_id == null && row.broker_trade_id != null && row.account_identifier != null))
        && (row.exit_time == null
          || (since != null && row.broker_trade_id != null && Date.parse(row.exit_time) >= since)))
    };
  }
  // Base path: legacy rows that may share an order with a legacy open trade.
  if (/symbol = ANY/.test(text)) {
    return {
      rows: userRows.filter(row => row.broker === params[1] && row.broker_trade_id == null
        && params[2].includes(row.symbol))
    };
  }
  // Legacy (pre broker_trade_id) rows in a trade-date range.
  if (/broker_trade_id IS NULL/.test(text)) {
    return {
      rows: userRows.filter(row => row.broker_trade_id == null
        && dateOnly(row.trade_date) >= params[1] && dateOnly(row.trade_date) <= params[2])
    };
  }
  // Old path getExistingTrades.
  if (/FROM trades WHERE user_id = \$1/.test(text)) {
    return {
      rows: userRows.filter(row => params.length < 3
        || (dateOnly(row.trade_date) >= params[1] && dateOnly(row.trade_date) <= params[2]))
    };
  }
  throw new Error(`Unexpected query in test: ${text}`);
}

beforeEach(() => {
  jest.clearAllMocks();
  store = { rows: [], nextId: 1 };
  db.query.mockImplementation(async (sql, params) => routeQuery(sql, params));
  Trade.create.mockImplementation(async (userId, data) => createRow(userId, data));
  Trade.update.mockImplementation(async (id, userId, updates) => {
    const row = store.rows.find(r => r.id === id && r.user_id === userId);
    if (!row) throw new Error('not found');
    if (updates.executions) row.executions = updates.executions;
    if (updates.instrumentType) {
      Object.assign(row, {
        instrument_type: updates.instrumentType,
        contract_size: updates.contractSize ?? null,
        point_value: updates.pointValue ?? null
      });
    }
    const aggregate = applyEngine(row);
    if (aggregate.is_fully_closed) row.exit_time = aggregate.exit_time;
    if (aggregate.trade_date) row.trade_date = aggregate.trade_date;
    return row;
  });
});

// ---------------------------------------------------------------------------
// Fake broker: raw executions are already normalized fills.
// ---------------------------------------------------------------------------
class FakeBroker extends OAuthBrokerBase {
  constructor({ allowShort = true } = {}) {
    super({ brokerType: 'fakebroker', displayName: 'Fake', logPrefix: 'FAKE', allowShort });
    this.batches = [];
  }

  queue(...batches) {
    this.batches.push(...batches);
    return this;
  }

  async ensureValidToken() {
    return { accessToken: 'token', needsReauth: false };
  }

  async fetchExecutions() {
    return this.batches.length > 1 ? this.batches.shift() : (this.batches[0] || []);
  }

  mapExecutionToFill(raw) {
    return {
      commission: 0,
      fees: 0,
      instrumentType: 'stock',
      accountIdentifier: '****1111',
      ...raw
    };
  }
}

const connection = { id: 'conn-1', userId: 'user-1', oauthAccessToken: 'x' };
const f = (orderId, action, quantity, price, time, extra = {}) => ({
  symbol: 'AAPL', orderId, action, quantity, price, time, ...extra
});

const tradesFor = (broker = 'fakebroker') => store.rows.filter(row => row.broker === broker);

describe('oauthBrokerBase position cycles', () => {
  const { import_quantities } = require('../../../tests/fixtures/trading-calculation-contracts.json');

  test.each(import_quantities)('closes fractional fills totaling $total and retries cleanly', async ({ first, second, total, net_pnl }) => {
    const fills = [
      f('B1', 'buy', Number(first), 200, '2026-10-01T14:00:00Z'),
      f('B2', 'buy', Number(second), 200, '2026-10-01T14:05:00Z'),
      f('S1', 'sell', total, 210, '2026-10-02T15:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills);
    await broker.syncTrades(connection, {});
    await broker.queue(fills).syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: total, closed: true });
    expect(rows[0].pnl).toBeCloseTo(net_pnl, 8);
  });

  test('keeps the last unit of a partial close on a large position', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 100, 200, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 99.99999999, 210, '2026-10-02T15:00:00Z')
    ]);
    await broker.syncTrades(connection, {});
    expect(tradesFor()).toMatchObject([{ closed: false }]);
  });

  test('scale-in then scale-out becomes one trade with each fill and fee counted once', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 50, 100, '2026-10-01T14:00:00Z', { commission: 1, fees: 0.1 }),
      f('B2', 'buy', 50, 102, '2026-10-01T14:05:00Z', { commission: 1, fees: 0.1 }),
      f('S1', 'sell', 60, 110, '2026-10-02T15:00:00Z', { commission: 1, fees: 0.3 }),
      f('S2', 'sell', 40, 108, '2026-10-02T16:00:00Z', { commission: 1, fees: 0.2 })
    ]);

    const result = await broker.syncTrades(connection, {});

    expect(result).toEqual(expect.objectContaining({ imported: 1, failed: 0 }));
    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toEqual(expect.objectContaining({ side: 'long', quantity: 100, closed: true }));
    expect(row.commission).toBeCloseTo(4, 10);
    expect(row.fees).toBeCloseTo(0.7, 10);
    // (60*110 + 40*108) - (50*100 + 50*102) - 4.7 costs
    expect(row.pnl).toBeCloseTo(10920 - 10100 - 4.7, 8);
    expect(row.executions.map(e => [e.action, e.quantity])).toEqual([
      ['buy', 50], ['buy', 50], ['sell', 60], ['sell', 40]
    ]);
    expect(new Set(row.executions.map(e => e.execution_id)).size).toBe(4);
    expect(row.broker_trade_id).toBe('fakebroker:B1|AAPL|buy');
    expect(row.broker_connection_id).toBe('conn-1');
    expect(OptionStrategyGroupingService.rebuildUserGroupsSafe).toHaveBeenCalled();
  });

  test('two scale-outs of one entry are both kept (none dropped as a duplicate)', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 40, 52, '2026-10-01T15:00:00Z'),
      f('S2', 'sell', 60, 55, '2026-10-01T16:00:00Z')
    ]);

    await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ quantity: 100, closed: true }));
    expect(rows[0].pnl).toBeCloseTo(40 * 2 + 60 * 5, 8);
    expect(rows[0].executions.filter(e => e.action === 'sell').map(e => e.quantity)).toEqual([40, 60]);
  });

  test('an open trade from sync 1 is closed in place by sync 2, with no phantom short', async () => {
    const broker = new FakeBroker().queue(
      [f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z', { commission: 1 })],
      // Sync 2's window starts after the entry: only the exit comes back.
      [f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z', { commission: 1 })]
    );

    await broker.syncTrades(connection, {});
    expect(tradesFor()).toHaveLength(1);
    expect(tradesFor()[0]).toEqual(expect.objectContaining({ exit_time: null, closed: false }));

    const result = await broker.syncTrades(connection, { startDate: '2026-10-03' });

    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    expect(rows.some(row => row.side === 'short')).toBe(false);
    expect(rows[0]).toEqual(expect.objectContaining({ side: 'long', quantity: 100, closed: true, exit_time: '2026-10-05T14:00:00Z' }));
    expect(rows[0].pnl).toBeCloseTo(500 - 2, 8);
    expect(Trade.update).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ updated: 1 }));
  });

  test('a stored closed position that straddles the sync start is recognised, not re-cut', async () => {
    const fills = [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 50, 52, '2026-10-05T14:00:00Z'),
      f('S2', 'sell', 50, 53, '2026-10-10T14:00:00Z')
    ];
    // Sync 2 starts after the entry: only the two exits come back.
    const broker = new FakeBroker().queue(fills, fills.slice(1));
    await broker.syncTrades(connection, {});

    const result = await broker.syncTrades(connection, { startDate: '2026-10-03' });

    expect(tradesFor()).toHaveLength(1);
    expect(tradesFor().some(row => row.side === 'short')).toBe(false);
    expect(result).toEqual(expect.objectContaining({ imported: 0, duplicates: 1 }));
    expect(result.warnings).toEqual([]);
  });

  test('an open trade is still closed in place after the connection was deleted and re-added', async () => {
    const broker = new FakeBroker().queue(
      [f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z')],
      [f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z')]
    );
    await broker.syncTrades(connection, {});
    // ON DELETE SET NULL, then a new connection row for the same account.
    store.rows[0].broker_connection_id = null;

    await broker.syncTrades({ ...connection, id: 'conn-2' }, { startDate: new Date('2026-10-03T00:00:00Z') });

    expect(tradesFor()).toHaveLength(1);
    expect(tradesFor()[0]).toEqual(expect.objectContaining({ side: 'long', closed: true }));
  });

  test('a fill that reverses the position through zero is split with fees pro-rated', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 300, 48, '2026-10-01T15:00:00Z', { commission: 3, fees: 0.9 }),
      f('B2', 'buy', 200, 45, '2026-10-01T16:00:00Z')
    ]);

    await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows.map(row => row.side)).toEqual(['long', 'short']);
    const [long, short] = rows;
    const closePart = long.executions.find(e => e.action === 'sell');
    const openPart = short.executions.find(e => e.action === 'sell');
    expect(closePart).toEqual(expect.objectContaining({ quantity: 100, execution_id: 'S1|AAPL|sell:close' }));
    expect(openPart).toEqual(expect.objectContaining({ quantity: 200, execution_id: 'S1|AAPL|sell:open' }));
    expect(closePart.commission).toBeCloseTo(1, 10);
    expect(closePart.fees).toBeCloseTo(0.3, 10);
    expect(openPart.commission).toBeCloseTo(2, 10);
    expect(openPart.fees).toBeCloseTo(0.6, 10);
    expect(long.pnl).toBeCloseTo(-200 - 1.3, 8);
    expect(short.pnl).toBeCloseTo(600 - 2.6, 8);
    expect(short.closed).toBe(true);
  });

  test('repeating the same sync writes nothing and reports duplicates', async () => {
    const fills = [
      f('B1', 'buy', 10, 100, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 10, 101, '2026-10-01T15:00:00Z'),
      f('B2', 'buy', 5, 100, '2026-10-02T14:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills, fills);
    await broker.syncTrades(connection, {});
    expect(tradesFor()).toHaveLength(2);

    const again = await broker.syncTrades(connection, {});

    expect(again).toEqual(expect.objectContaining({ imported: 0, updated: 0, duplicates: 2 }));
    expect(Trade.create).toHaveBeenCalledTimes(2);
    expect(Trade.update).not.toHaveBeenCalled();
  });

  test('the same symbol in two accounts never nets across accounts', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 10, 100, '2026-10-01T14:00:00Z', { accountIdentifier: '****1111' }),
      f('S1', 'sell', 10, 105, '2026-10-01T15:00:00Z', { accountIdentifier: '****2222' })
    ]);

    await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows.map(row => [row.account_identifier, row.side, row.exit_time])).toEqual([
      ['****1111', 'long', null],
      ['****2222', 'short', null]
    ]);
  });

  test('brokers that cannot short skip a sell with nothing open and warn', async () => {
    const broker = new FakeBroker({ allowShort: false }).queue([
      f('S0', 'sell', 5, 100, '2026-10-01T14:00:00Z'),
      f('B1', 'buy', 10, 100, '2026-10-02T14:00:00Z'),
      f('S1', 'sell', 10, 101, '2026-10-02T15:00:00Z')
    ]);

    const result = await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ side: 'long', quantity: 10, closed: true }));
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/sell fill\(s\).*skipped/)]));
  });

  test('the free-tier import limit caps new trades only', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 1, 1, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 1, 2, '2026-10-01T15:00:00Z'),
      f('B2', 'buy', 1, 1, '2026-10-02T14:00:00Z'),
      f('S2', 'sell', 1, 2, '2026-10-02T15:00:00Z')
    ]);

    const result = await broker.syncTrades(connection, { importLimit: 1 });

    expect(result).toEqual(expect.objectContaining({ imported: 1, importLimitReached: true, importLimitSkipped: 1 }));
  });

  test('an end date before the close leaves the whole position for a later sync', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 10, 100, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 10, 101, '2026-10-05T15:00:00Z')
    ]);
    const fetch = jest.spyOn(broker, 'fetchExecutions');

    const result = await broker.syncTrades(connection, { endDate: '2026-10-02' });

    expect(fetch.mock.calls[0][2]).not.toHaveProperty('endDate');
    expect(tradesFor()).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Real service mappings
// ---------------------------------------------------------------------------
function t212Item({ id, ticker = 'VOD_GB_EQ', side, quantity, price, filledAt, currency = 'GBP', fxRate = 0.79, taxes = [] }) {
  return {
    fill: { id, type: 'TRADE', quantity, price, filledAt, walletImpact: { currency, fxRate, taxes } },
    order: { id: `order-${id}`, side, ticker, currency, instrument: { ticker, currency } }
  };
}

describe('Trading 212 through the cycle path', () => {
  const t212Connection = {
    id: 'conn-t212', userId: 'user-1', trading212ApiKey: 'k', trading212ApiSecret: 's', externalAccountId: '12345678'
  };

  test('keeps the non-USD currency, fx rate and the commission/fee split', async () => {
    jest.spyOn(trading212Service, 'fetchExecutions').mockResolvedValueOnce([
      t212Item({ id: 10, side: 'BUY', quantity: 100, price: 0.72, filledAt: '2026-07-01T09:00:00Z', taxes: [{ name: 'COMMISSION_TURNOVER', amount: 0.1 }, { name: 'STAMP_DUTY', amount: 0.36 }] }),
      t212Item({ id: 11, side: 'SELL', quantity: 40, price: 0.75, filledAt: '2026-07-02T09:00:00Z', taxes: [{ name: 'COMMISSION_TURNOVER', amount: 0.05 }] }),
      t212Item({ id: 12, side: 'SELL', quantity: 60, price: 0.8, filledAt: '2026-07-03T09:00:00Z', taxes: [{ name: 'COMMISSION_TURNOVER', amount: 0.06 }] })
    ].map(item => ({ ...item, _accountIdentifier: '****5678' })));

    await trading212Service.syncTrades(t212Connection, {});

    const rows = tradesFor('trading212');
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toEqual(expect.objectContaining({
      symbol: 'VOD', side: 'long', quantity: 100, closed: true,
      original_currency: 'GBP', exchange_rate: 0.79, account_identifier: '****5678',
      broker_trade_id: 'trading212:10'
    }));
    expect(row.commission).toBeCloseTo(0.21, 10);
    expect(row.fees).toBeCloseTo(0.36, 10);
    expect(row.executions[0]).toEqual(expect.objectContaining({
      order_id: '10', execution_id: '10', currency: 'GBP', fx_rate: 0.79, commission: 0.1, fees: 0.36
    }));
  });

  test('an old phantom short open row is not fed back in (Trading 212 cannot short)', async () => {
    createRow('user-1', {
      broker: 'trading212', brokerConnectionId: 'conn-t212', symbol: 'VOD', side: 'short', quantity: 5,
      entryPrice: 1, entryTime: '2026-06-01T09:00:00Z', tradeDate: '2026-06-01',
      executionData: [{ action: 'sell', type: 'entry', quantity: 5, price: 1, datetime: '2026-06-01T09:00:00Z', order_id: '19' }]
    });
    jest.spyOn(trading212Service, 'fetchExecutions').mockResolvedValueOnce([
      t212Item({ id: 21, side: 'BUY', quantity: 5, price: 1.1, filledAt: '2026-07-01T09:00:00Z' })
    ]);

    const result = await trading212Service.syncTrades(t212Connection, { startDate: '2026-07-01' });

    const rows = tradesFor('trading212');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(expect.objectContaining({ side: 'short', exit_time: null }));
    expect(rows[1]).toEqual(expect.objectContaining({ side: 'long', exit_time: null, broker_trade_id: 'trading212:21' }));
    expect(result.warnings).toEqual([]);
  });

  test('a sell of shares bought before the sync window is skipped, never shorted', async () => {
    jest.spyOn(trading212Service, 'fetchExecutions').mockResolvedValueOnce([
      t212Item({ id: 20, side: 'SELL', quantity: 5, price: 1, filledAt: '2026-07-01T09:00:00Z' })
    ]);

    const result = await trading212Service.syncTrades(t212Connection, { startDate: '2026-07-01' });

    expect(tradesFor('trading212')).toHaveLength(0);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/bought before the sync start/)]));
  });
});

function wbOrder(overrides) {
  return {
    status: 'FILLED',
    instrument_type: 'OPTION',
    symbol: 'SPY260618C00500000',
    _accountId: 'A1',
    _accountNumber: '123456789',
    ...overrides
  };
}

describe('Webull options through the cycle path', () => {
  test('keep instrument type option and the 100x contract multiplier', async () => {
    jest.spyOn(webullService, 'ensureValidToken').mockResolvedValue({ accessToken: 'x', needsReauth: false });
    jest.spyOn(webullService, 'fetchExecutions').mockResolvedValueOnce([
      wbOrder({ order_id: 'WB-OPT-1', side: 'BUY', filled_quantity: '2', filled_price: '3.5', filled_time_at: '2026-06-01T14:35:00Z' }),
      wbOrder({ order_id: 'WB-OPT-2', side: 'SELL', filled_quantity: '1', filled_price: '4.25', filled_time_at: '2026-06-01T19:10:00Z' }),
      wbOrder({ order_id: 'WB-OPT-3', side: 'SELL', filled_quantity: '1', filled_price: '4.75', filled_time_at: '2026-06-02T19:10:00Z' })
    ]);

    await webullService.syncTrades({ id: 'conn-wb', userId: 'user-1' }, {});

    const rows = tradesFor('webull');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ instrument_type: 'option', quantity: 2, closed: true, account_identifier: '****6789' }));
    expect(rows[0].pnl).toBeCloseTo((0.75 + 1.25) * 100, 8);
    expect(Trade.create.mock.calls[0][1]).toEqual(expect.objectContaining({ instrumentType: 'option', symbol: 'SPY260618C00500000' }));
    // Webull rows are per order; the order id is the stable fill identity.
    expect(rows[0].executions.map(e => e.execution_id)).toEqual(['WB-OPT-1', 'WB-OPT-2', 'WB-OPT-3']);
  });
});

describe('fill identities', () => {
  test('Alpaca uses the order id and keeps bracket legs as their own fills', async () => {
    const axios = require('axios');
    axios.get.mockResolvedValueOnce({
      data: [{
        id: 'parent', symbol: 'AAPL', side: 'buy', qty: '10', filled_qty: '10', filled_avg_price: '100',
        filled_at: '2026-10-01T14:00:00Z', status: 'filled',
        legs: [
          { id: 'tp', symbol: 'AAPL', side: 'sell', qty: '10', filled_qty: '10', filled_avg_price: '110', filled_at: '2026-10-01T15:00:00Z', status: 'filled' },
          { id: 'sl', symbol: 'AAPL', side: 'sell', qty: '10', filled_qty: '0', filled_avg_price: null, filled_at: null, status: 'canceled' }
        ]
      }]
    });
    const { executions: raw } = await alpacaService.fetchExecutions('token', { brokerEnvironment: 'paper' }, {});
    const fills = raw.map(item => alpacaService.mapExecutionToFill(item)).filter(Boolean);

    expect(fills.map(fill => [fill.orderId, fill.action, fill.quantity, fill.price])).toEqual([
      ['parent', 'buy', 10, 100],
      ['tp', 'sell', 10, 110]
    ]);
    expect(alpacaService.fillExecutionId(fills[0])).toBe('parent');
  });

  describe('Alpaca order paging', () => {
    const axios = require('axios');
    const base = Date.parse('2026-10-01T14:00:00Z');
    // Alpaca submission times carry microseconds.
    const order = (n, ms = n * 1000) => ({
      id: `o${n}`, symbol: 'AAPL', side: n % 2 ? 'buy' : 'sell', qty: '1', filled_qty: '1', filled_avg_price: '100',
      submitted_at: new Date(base + ms).toISOString().replace('Z', '123Z'),
      filled_at: new Date(base + ms).toISOString(), status: 'filled'
    });
    const range = (from, to, ms) => Array.from({ length: to - from + 1 }, (_, i) => order(from + i, ms && ms(from + i)));
    afterEach(() => { delete alpacaService.maxOrderPages; });

    test('pages past 500 orders in submission order, overlapping a millisecond so ties are not lost', async () => {
      // o499 and o500 share a submission time; `after` is exclusive.
      const tied = n => (n >= 499 ? 499000 : n * 1000);
      axios.get
        .mockResolvedValueOnce({ data: range(1, 500, tied) })
        .mockResolvedValueOnce({ data: [...range(499, 500, tied), order(501, 501000)] });

      const { executions, warnings } = await alpacaService.fetchExecutions('token', { brokerEnvironment: 'paper' }, { startDate: '2026-10-01' });

      expect(executions.map(o => o.id)).toEqual(range(1, 501).map(o => o.id));
      expect(warnings).toEqual([]);
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(axios.get.mock.calls[0][1].params).toEqual(expect.objectContaining({ after: '2026-10-01', direction: 'asc', limit: 500, status: 'all' }));
      // One millisecond before o500's submission, so o499/o500 come back and
      // anything else at that instant is not skipped.
      expect(axios.get.mock.calls[1][1].params.after).toBe(new Date(base + 499000 - 1).toISOString());
    });

    test('stops at the page cap with a warning instead of truncating silently', async () => {
      alpacaService.maxOrderPages = 2;
      let next = 1;
      axios.get.mockImplementation(async () => {
        const page = range(next, next + 499);
        next += 500;
        return { data: page };
      });
      const { executions, warnings } = await alpacaService.fetchExecutions('token', { brokerEnvironment: 'paper' }, {});
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(executions).toHaveLength(1000);
      expect(warnings.join(' ')).toMatch(/more than 1000 orders/);
    });

    test('a full page that adds nothing new moves past that instant with a warning', async () => {
      const same = range(1, 500, () => 5000);
      axios.get
        .mockResolvedValueOnce({ data: same })
        .mockResolvedValueOnce({ data: same })
        .mockResolvedValueOnce({ data: [order(501, 9000)] });
      const { executions, warnings } = await alpacaService.fetchExecutions('token', { brokerEnvironment: 'paper' }, {});
      expect(executions.map(o => o.id)).toEqual([...same.map(o => o.id), 'o501']);
      expect(axios.get.mock.calls[2][1].params.after).toBe(new Date(base + 5000 + 1).toISOString());
      expect(warnings.join(' ')).toMatch(/same moment/);
    });

    test('fetch warnings reach the sync result', async () => {
      class WarningBroker extends FakeBroker {
        async fetchExecutions() { return { executions: [], warnings: ['fetch warning'] }; }
      }
      const result = await new WarningBroker().syncTrades({ id: 'conn', userId: 'user' }, {});
      expect(result.warnings).toContain('fetch warning');
    });
  });

  test('TradeStation legs sharing an order id get distinct leg identities', () => {
    const order = { OrderID: 'TS-9' };
    const legs = [
      { Symbol: 'SPY 260618C500', BuyOrSell: 'Buy', Quantity: 1, ExecutionPrice: 3, ExecutionTime: '2026-06-01T14:00:00Z' },
      { Symbol: 'SPY 260618C510', BuyOrSell: 'Sell', Quantity: 1, ExecutionPrice: 1, ExecutionTime: '2026-06-01T14:00:00Z' }
    ].map(leg => tradestationService.mapExecutionToFill({ ...leg, _order: order, _accountId: '1' }));

    expect(legs.map(fill => tradestationService.fillExecutionId(fill))).toEqual([
      'TS-9|SPY 260618C500|buy',
      'TS-9|SPY 260618C510|sell'
    ]);
  });
});

// ---------------------------------------------------------------------------
// Transition from rows stored by the old per-lot pairing
// ---------------------------------------------------------------------------
describe('rows imported by the old pairing (no broker_trade_id)', () => {
  // Store whatever the deprecated pairing produced, the way it was stored.
  async function legacyImport(broker, fills) {
    const trades = broker.pairFillsToTrades(fills.map(fill => broker.mapExecutionToFill(fill)));
    for (const trade of trades) {
      createRow(connection.userId, { ...trade, brokerConnectionId: connection.id });
    }
    return trades;
  }

  test('closed legacy trades are not re-imported, even overnight holds dated by exit', async () => {
    const fills = [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 100, 55, '2026-10-03T14:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills);
    await legacyImport(broker, fills);
    expect(store.rows[0].trade_date).toBe('2026-10-03');

    const result = await broker.syncTrades(connection, {});

    expect(tradesFor()).toHaveLength(1);
    expect(result).toEqual(expect.objectContaining({ imported: 0, duplicates: 1 }));
  });

  test('legacy scale-in rows (entry stored on each lot) are recognised as one duplicate cycle', async () => {
    const fills = [
      f('B1', 'buy', 50, 50, '2026-10-01T14:00:00Z'),
      f('B2', 'buy', 50, 51, '2026-10-01T14:30:00Z'),
      f('S1', 'sell', 100, 55, '2026-10-01T15:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills);
    await legacyImport(broker, fills);
    expect(tradesFor()).toHaveLength(2);
    // Old shape: each closed lot holds the FULL 100-share exit fill.
    expect(store.rows[0].executions.find(e => e.action === 'sell').quantity).toBe(100);

    const result = await broker.syncTrades(connection, {});

    expect(tradesFor()).toHaveLength(2);
    expect(result).toEqual(expect.objectContaining({ imported: 0, duplicates: 1 }));
  });

  test('a cycle only partly covered by legacy rows is skipped with a warning, not duplicated', async () => {
    // The old path stored the first scale-out and dropped the second.
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 40, 52, '2026-10-01T15:00:00Z'),
      f('S2', 'sell', 60, 55, '2026-10-01T16:00:00Z')
    ]);
    await legacyImport(broker, [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 40, 52, '2026-10-01T15:00:00Z')
    ]);
    const before = store.rows.length;

    const result = await broker.syncTrades(connection, {});

    expect(store.rows).toHaveLength(before);
    expect(result.imported).toBe(0);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/AAPL.*earlier version/)]));
  });

  test('a legacy open trade is adopted in place when its position closes', async () => {
    const broker = new FakeBroker().queue([f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z')]);
    await legacyImport(broker, [f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z')]);
    const legacy = store.rows[0];
    expect(legacy).toEqual(expect.objectContaining({ exit_time: null, broker_trade_id: null }));

    const result = await broker.syncTrades(connection, { startDate: '2026-10-03' });

    expect(store.rows).toHaveLength(1);
    expect(legacy).toEqual(expect.objectContaining({
      side: 'long', quantity: 100, closed: true, exit_time: '2026-10-05T14:00:00Z',
      broker_trade_id: 'fakebroker:B1|AAPL|buy'
    }));
    expect(legacy.pnl).toBeCloseTo(500, 8);
    expect(legacy.executions.map(e => e.execution_id)).toEqual(['B1|AAPL|buy', 'S1|AAPL|sell']);
    expect(result).toEqual(expect.objectContaining({ updated: 1 }));

    // And it now behaves like any synced trade.
    broker.queue([f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z')]);
    const again = await broker.syncTrades(connection, { startDate: '2026-10-03' });
    expect(again).toEqual(expect.objectContaining({ imported: 0, updated: 0 }));
    expect(store.rows).toHaveLength(1);
  });

  test('a legacy open trade seen again in a full-history sync is adopted, not duplicated', async () => {
    const fills = [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills);
    await legacyImport(broker, fills.slice(0, 1));

    await broker.syncTrades(connection, {});

    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toEqual(expect.objectContaining({ closed: true, broker_trade_id: 'fakebroker:B1|AAPL|buy' }));
  });

  test('a legacy open lot whose entry fill is also held by a closed lot is not adopted', async () => {
    // Per-lot remainder: the closed 40-share lot and the open 60-share lot
    // both store the full 100-share B1 entry.
    // The closed lot is dated days after the entry, outside the legacy date
    // range importCycleTrades checks, so only the adoption guard catches it.
    const broker = new FakeBroker().queue([f('S2', 'sell', 30, 55, '2026-10-08T14:00:00Z')]);
    await legacyImport(broker, [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 40, 52, '2026-10-05T14:00:00Z')
    ]);
    expect(store.rows.map(row => row.exit_time == null)).toEqual([false, true]);
    expect(store.rows[1].executions.map(e => [e.action, e.quantity])).toEqual([['buy', 100]]);

    const result = await broker.syncTrades(connection, { startDate: '2026-10-07' });

    expect(store.rows).toHaveLength(2);
    expect(Trade.update).not.toHaveBeenCalled();
    expect(store.rows.every(row => row.broker_trade_id == null)).toBe(true);
    expect(store.rows.some(row => row.side === 'short')).toBe(false);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/AAPL.*earlier version/)]));
  });

  test('legacy open lots that cannot be adopted one-to-one are left alone with a warning', async () => {
    // Scale-in stored by the old path as two separate open trades.
    const broker = new FakeBroker().queue([f('S1', 'sell', 100, 55, '2026-10-05T14:00:00Z')]);
    await legacyImport(broker, [
      f('B1', 'buy', 50, 50, '2026-10-01T14:00:00Z'),
      f('B2', 'buy', 50, 51, '2026-10-02T14:00:00Z')
    ]);
    expect(store.rows).toHaveLength(2);

    const result = await broker.syncTrades(connection, { startDate: '2026-10-03' });

    expect(store.rows).toHaveLength(2);
    expect(store.rows.every(row => row.exit_time == null && row.broker_trade_id == null)).toBe(true);
    expect(store.rows.some(row => row.side === 'short')).toBe(false);
    expect(Trade.update).not.toHaveBeenCalled();
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/AAPL.*earlier version/)]));
  });
});

describe('cycle identity across syncs', () => {
  test('the short opened by a reversal is still imported when a later sync reaches it', async () => {
    // S1 sells 200: closes the 100 long and opens a 100 short closed by B2.
    const fills = [
      f('B1', 'buy', 100, 50, '2026-10-01T14:00:00Z'),
      f('S1', 'sell', 200, 55, '2026-10-02T14:00:00Z'),
      f('B2', 'buy', 100, 52, '2026-10-05T14:00:00Z')
    ];
    const broker = new FakeBroker().queue(fills);
    // The end date stores the first cycle and leaves the short (last fill
    // after the end date) for a later sync.
    await broker.syncTrades(connection, { endDate: '2026-10-02' });
    expect(tradesFor()).toHaveLength(1);

    const result = await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(2);
    const short = rows.find(row => row.side === 'short');
    expect(short).toEqual(expect.objectContaining({ quantity: 100, closed: true }));
    expect(short.pnl).toBeCloseTo(100 * 3, 8);
    expect(result.warnings.join(' ')).not.toMatch(/overlap fills already imported/);
  });

  test('without a start date, a closed trade overlapping the fetched fills is fed back so a new trade is not lost', async () => {
    // The broker's default window has moved past B1 by the second sync.
    const broker = new FakeBroker().queue(
      [f('B1', 'buy', 100, 50, '2026-09-01T14:00:00Z'), f('S1', 'sell', 100, 55, '2026-09-20T14:00:00Z')],
      [f('S1', 'sell', 100, 55, '2026-09-20T14:00:00Z'), f('B2', 'buy', 100, 60, '2026-10-05T14:00:00Z')]
    );
    await broker.syncTrades(connection, {});
    expect(tradesFor()).toHaveLength(1);

    const result = await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(2);
    expect(rows.some(row => row.side === 'short')).toBe(false);
    expect(rows[1]).toEqual(expect.objectContaining({ side: 'long', quantity: 100, closed: false }));
    expect(result.warnings.join(' ')).not.toMatch(/overlap fills already imported/);
  });

  test('a stored open trade still grows when an earlier fill now sorts ahead of its first fill', async () => {
    // An order still filling was timed by submission on sync 1 and by its
    // fill time on sync 2, so another order now comes first in the cycle.
    const broker = new FakeBroker().queue(
      [f('ORD1', 'buy', 50, 100, '2026-10-01T13:30:00Z', { executionId: 'ORD1' })],
      [
        f('ORD2', 'buy', 10, 101, '2026-10-01T14:05:00Z', { executionId: 'ORD2' }),
        f('ORD1', 'buy', 100, 100, '2026-10-01T14:10:00Z', { executionId: 'ORD1' })
      ]
    );
    await broker.syncTrades(connection, {});
    const result = await broker.syncTrades(connection, {});

    const rows = tradesFor();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ quantity: 110, closed: false }));
    expect(result).toEqual(expect.objectContaining({ updated: 1 }));
    expect(result.warnings.join(' ')).not.toMatch(/overlap fills already imported/);
  });

  test('fill times given as Date objects are stored and queried as ISO dates', async () => {
    const broker = new FakeBroker().queue([
      f('B1', 'buy', 10, 50, new Date('2026-10-01T14:00:00Z')),
      f('S1', 'sell', 10, 55, new Date('2026-10-02T14:00:00Z'))
    ]);
    await broker.syncTrades(connection, {});
    const [row] = tradesFor();
    expect(row.executions.map(execution => execution.datetime)).toEqual(['2026-10-01T14:00:00.000Z', '2026-10-02T14:00:00.000Z']);
    const unsynced = db.query.mock.calls.find(([sql]) => /broker_trade_id IS NULL AND trade_date/.test(sql));
    expect(unsynced[1].slice(1)).toEqual(['2026-09-30', '2026-10-03']);
  });
});

describe('instrument types reported by the broker', () => {
  const synced = service => ({
    async run(...batches) {
      const spies = [
        jest.spyOn(service, 'ensureValidToken').mockResolvedValue({ accessToken: 'token', needsReauth: false }),
        jest.spyOn(service, 'fetchExecutions')
      ];
      try {
        for (const batch of batches) {
          spies[1].mockResolvedValue(batch);
          await service.syncTrades(connection, { startDate: '2026-02-01' });
        }
      } finally {
        spies.forEach(spy => spy.mockRestore());
      }
      return store.rows;
    }
  });
  const alpaca = (id, side, symbol, asset_class, price, day) => ({
    id, side, symbol, asset_class, filled_qty: '2', filled_avg_price: String(price), filled_at: `2026-02-0${day}T15:00:00Z`
  });
  const tradestation = (OrderID, BuyOrSell, Symbol, AssetType, ExecutionPrice, day) => ({
    Symbol, BuyOrSell, AssetType, ExecutionPrice, Quantity: 2, ExecutionTime: `2026-02-0${day}T15:00:00Z`,
    _order: { OrderID }, _accountId: '123456'
  });

  test.each([
    ['AAPL260320C00200000', 'us_option', 'option', 300],
    ['AAPL260320C00200000', undefined, 'option', 300],
    ['BTC/USD', 'crypto', 'crypto', 3],
    ['BTCUSD', undefined, 'crypto', 3],
    ['AAPL', 'us_equity', 'stock', 3]
  ])('Alpaca %s (%s) is saved as %s', async (symbol, asset_class, instrument_type, pnl) => {
    const rows = await synced(alpacaService).run([
      alpaca('b', 'buy', symbol, asset_class, 2, 2), alpaca('s', 'sell', symbol, asset_class, 3.5, 3)
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ instrument_type, closed: true });
    expect(rows[0].pnl).toBeCloseTo(pnl, 8);
  });

  test.each([
    ['AAPL 260320C200', 'STOCKOPTION', 'option', 300],
    ['MESH26', 'FUTURE', 'future', 15],
    ['PAH3', 'STOCK', 'stock', 3]
  ])('TradeStation %s (%s) is saved as %s', async (symbol, asset_type, instrument_type, pnl) => {
    const rows = await synced(tradestationService).run([
      tradestation('b', 'Buy', symbol, asset_type, 2, 2), tradestation('s', 'Sell', symbol, asset_type, 3.5, 3)
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ instrument_type, closed: true });
    expect(rows[0].pnl).toBeCloseTo(pnl, 8);
  });

  test('contract details are passed on to the stored trade', () => {
    const [fill] = tradestationService.toCycleFills([tradestation('b', 'Buy', 'AAPL 260320C200', 'STOCKOPTION', 2, 2)]);
    expect(tradestationService.cycleToTrade({ symbol: fill.symbol, side: 'long', fills: [fill], openedAt: fill.time, closedAt: null }, 'UTC'))
      .toMatchObject({ instrumentType: 'option', underlyingSymbol: 'AAPL', strikePrice: 200, expirationDate: '2026-03-20', optionType: 'call' });
  });

  test('options on futures are left out, because their multiplier is unknown', async () => {
    const rows = await synced(tradestationService).run([tradestation('b', 'Buy', 'ESH26 C6000', 'FUTUREOPTION', 2, 2)]);
    expect(rows).toEqual([]);
  });

  test('an open option an earlier version saved as a stock closes in place and becomes an option', async () => {
    const symbol = 'AAPL260320C00200000';
    const buy = alpaca('b', 'buy', symbol, 'us_option', 2, 2);
    const run = synced(alpacaService).run;
    await run([buy]);
    Object.assign(store.rows[0], { instrument_type: 'stock', contract_size: null });

    // Unchanged: nothing is written and nothing is duplicated.
    await run([buy]);
    expect(store.rows).toHaveLength(1);
    expect(Trade.update).not.toHaveBeenCalled();

    await run([buy, alpaca('s', 'sell', symbol, 'us_option', 3.5, 3)]);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ side: 'long', closed: true, instrument_type: 'option' });
    expect(store.rows[0].pnl).toBeCloseTo(300, 8);
  });
});
