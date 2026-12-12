// Schwab vertical spread lifecycle against real Postgres: open legs sync,
// the close attaches to the stored legs in place (keeping the journal),
// mis-read close-only leftovers are reconciled away, deleted synced trades
// stay deleted, and a close-only trade can be edited without an entry price.
jest.mock('../../src/utils/symbolCategories', () => ({ getSymbolCategory: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue([]),
  updateTradingStreak: jest.fn().mockResolvedValue(null)
}));

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const BrokerConnection = require('../../src/models/BrokerConnection');
const Trade = require('../../src/models/Trade');
const { schemas } = require('../../src/middleware/validation');
const schwab = require('../../src/services/brokerSync/schwabService');
const { app } = require('../../src/server');
const { generateToken } = require('../../src/middleware/auth');

const ACCOUNT_NUMBER = '99991234';
const ACCOUNT = '****1234';
const LONG_PUT = { symbol: 'CCL   270115P00022000', strike: 22 };
const SHORT_PUT = { symbol: 'CCL   270115P00020000', strike: 20 };
const NCLH_CALL = { symbol: 'NCLH  270115C00025000', strike: 25, underlying: 'NCLH', putCall: 'CALL' };

function optionItem(leg, { price, amount, positionEffect }) {
  return {
    instrument: {
      assetType: 'OPTION',
      symbol: leg.symbol,
      putCall: leg.putCall || 'PUT',
      strikePrice: leg.strike,
      expirationDate: '2027-01-15',
      underlyingSymbol: leg.underlying || 'CCL'
    },
    price, amount, cost: -(price * amount * 100), positionEffect
  };
}
const commission = cost => ({ instrument: { assetType: 'CURRENCY', symbol: 'USD' }, feeType: 'COMMISSION', cost: -cost });
const tx = ({ orderId, activityId, time, items, netAmount }) =>
  ({ activityId, type: 'TRADE', orderId, time, tradeDate: time, netAmount, transferItems: items });

const opens = [
  tx({ orderId: 5001, activityId: 1, time: '2026-11-02T15:00:00+0000', netAmount: -221.3,
    items: [optionItem(LONG_PUT, { price: 1.10, amount: 2, positionEffect: 'OPENING' }), commission(1.3)] }),
  tx({ orderId: 5001, activityId: 2, time: '2026-11-02T15:00:00+0000', netAmount: 78.7,
    items: [optionItem(SHORT_PUT, { price: 0.40, amount: -2, positionEffect: 'OPENING' }), commission(1.3)] })
];
const closeLegs = () => [
  optionItem(LONG_PUT, { price: 0.35, amount: -2, positionEffect: 'CLOSING' }),
  optionItem(SHORT_PUT, { price: 0.07, amount: 2, positionEffect: 'CLOSING' })
];
// One transaction per leg, each listing both legs (the shape that produced
// "two identical sells @ .35").
const closes = [
  tx({ orderId: 6001, activityId: 3, time: '2026-12-01T16:00:00+0000', netAmount: 68.7, items: [...closeLegs(), commission(1.3)] }),
  tx({ orderId: 6001, activityId: 4, time: '2026-12-01T16:00:00+0000', netAmount: -15.3, items: [...closeLegs(), commission(1.3)] })
];
// A close whose open predates everything Schwab returns.
const orphanClose = tx({ orderId: 7001, activityId: 5, time: '2026-12-02T16:00:00+0000', netAmount: 48.7,
  items: [optionItem(NCLH_CALL, { price: 0.25, amount: -2, positionEffect: 'CLOSING' }), commission(1.3)] });

let user_id;
let token;
let connection;
let fetched;

async function rows() {
  return (await db.query(
    `SELECT * FROM trades WHERE user_id = $1 ORDER BY symbol, strike_price DESC NULLS LAST, exit_time NULLS FIRST, created_at`,
    [user_id]
  )).rows;
}

async function sync(transactions, startDate) {
  fetched = transactions;
  return schwab.syncTrades(connection, { startDate });
}

beforeAll(async () => {
  user_id = randomUUID();
  await db.query(`INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test-only')`,
    [user_id, `schwab-${user_id}@example.com`, `schwab_${user_id.slice(0, 8)}`]);
  jest.spyOn(Trade, 'checkNewsForTrade').mockResolvedValue({});
  token = generateToken((await db.query('SELECT * FROM users WHERE id = $1', [user_id])).rows[0]);
  const created = await BrokerConnection.create(user_id, {
    brokerType: 'schwab', schwabAccessToken: 'test-only', schwabRefreshToken: 'test-only', autoSyncEnabled: false
  });
  connection = await BrokerConnection.findById(created.id, true);
  jest.spyOn(schwab, 'ensureValidToken').mockResolvedValue({ accessToken: 'test-only', needsReauth: false });
  jest.spyOn(schwab, 'getAccountNumbers').mockResolvedValue([{ accountNumber: ACCOUNT_NUMBER, hashValue: 'hash' }]);
  jest.spyOn(schwab, 'getTransactions').mockImplementation(async () => fetched);
});

beforeEach(async () => {
  await db.query('DELETE FROM trades WHERE user_id = $1', [user_id]);
  await db.query('DELETE FROM broker_trade_exclusions WHERE user_id = $1', [user_id]);
  await db.query('DELETE FROM job_queue WHERE user_id = $1', [user_id]);
});

afterAll(async () => {
  try { await db.query('DELETE FROM users WHERE id = $1', [user_id]); }
  finally { await db.pool.end(); }
});

test('a spread close attaches to the stored legs in place and keeps the journal', async () => {
  expect((await sync(opens)).imported).toBe(2);
  const [longOpen, shortOpen] = await rows();
  expect(longOpen).toMatchObject({ side: 'long', exit_price: null });
  await Trade.update(longOpen.id, user_id, { strategy: 'bear_put_spread', notes: 'Thesis: cruise lines roll over', tags: ['spread'] });

  // Incremental window: only the close is fetched; the opens live in the DB.
  const result = await sync(closes, '2026-12-01');
  expect(result).toMatchObject({ imported: 0, updated: 2, failed: 0 });

  const after = await rows();
  expect(after).toHaveLength(2);
  const [longLeg, shortLeg] = after;
  expect(longLeg.id).toBe(longOpen.id);
  expect(shortLeg.id).toBe(shortOpen.id);
  expect(longLeg).toMatchObject({ strategy: 'bear_put_spread', notes: 'Thesis: cruise lines roll over', tags: ['spread'] });
  expect(Number(longLeg.exit_price)).toBeCloseTo(0.35, 8);
  expect(Number(shortLeg.exit_price)).toBeCloseTo(0.07, 8);
  expect(longLeg.executions.find(e => e.type === 'exit')).toMatchObject({ action: 'sell', price: 0.35 });
  expect(shortLeg.executions.find(e => e.type === 'exit')).toMatchObject({ action: 'buy', price: 0.07 });
  // Gross -150 and +66; spread realized = -84 before costs.
  const gross = after.reduce((sum, row) => sum + Number(row.pnl) + Number(row.commission) + Number(row.fees), 0);
  expect(gross).toBeCloseTo(-84, 2);

  // A full-history re-sync changes nothing.
  const again = await sync([...opens, ...closes]);
  expect(again).toMatchObject({ imported: 0, updated: 0, failed: 0 });
  expect(await rows()).toHaveLength(2);
});

test('close-only leftovers from the old leg parser are reconciled away, annotated ones kept', async () => {
  await sync([...opens, ...closes]);
  const legs = await rows();
  expect(legs).toHaveLength(2);

  // What the old parser stored for the second leg: a close-only copy of the
  // first leg's sell at .35.
  const phantom = await Trade.create(user_id, {
    symbol: 'CCL', side: 'long', quantity: 2, entryPrice: null, exitPrice: 0.35, entryTime: null,
    exitTime: '2026-12-01T16:00:00Z', tradeDate: '2026-12-01', instrumentType: 'option', optionType: 'put',
    strikePrice: 22, expirationDate: '2027-01-15', underlyingSymbol: 'CCL', accountIdentifier: ACCOUNT,
    brokerConnectionId: connection.id, broker: 'schwab',
    executionData: [{ datetime: '2026-12-01T16:00:00+0000', price: 0.35, quantity: 2, side: 'short', action: 'sell', type: 'exit', orderId: '6001' }]
  }, { skipApiCalls: true, skipAchievements: true, skipOptionGrouping: true });
  const annotated = await Trade.create(user_id, {
    symbol: 'CCL', side: 'long', quantity: 2, entryPrice: null, exitPrice: 0.35, entryTime: null,
    exitTime: '2026-12-01T16:00:00Z', tradeDate: '2026-12-01', instrumentType: 'option', optionType: 'put',
    strikePrice: 22, expirationDate: '2027-01-15', underlyingSymbol: 'CCL', accountIdentifier: ACCOUNT,
    brokerConnectionId: connection.id, broker: 'schwab', notes: 'my notes',
    executionData: [{ datetime: '2026-12-01T16:00:00+0000', price: 0.35, quantity: 2, side: 'short', action: 'sell', type: 'exit', orderId: '6001' }]
  }, { skipApiCalls: true, skipAchievements: true, skipOptionGrouping: true });

  const result = await sync([...opens, ...closes]);
  expect(result.removed).toBe(1);
  const ids = (await rows()).map(row => row.id);
  expect(ids).not.toContain(phantom.id);
  expect(ids).toContain(annotated.id);
  // Reconciliation is not a user deletion: nothing is tombstoned.
  const tombstones = await db.query('SELECT 1 FROM broker_trade_exclusions WHERE user_id = $1', [user_id]);
  expect(tombstones.rows).toHaveLength(0);
});

test('a genuine close-only trade has no guessed strategy, can be edited, and stays deleted', async () => {
  await sync([orphanClose]);
  const [closeOnly] = await rows();
  expect(closeOnly.entry_price).toBeNull();
  expect(closeOnly.strategy || '').toBe('');

  // What the edit form now sends: no entry price, the user's strategy.
  const payload = { entryPrice: null, strategy: 'bear_call_spread', tags: ['spread'], quantity: 2 };
  expect(schemas.updateTrade.validate(payload).error).toBeUndefined();
  const edited = await Trade.update(closeOnly.id, user_id, { ...payload });
  expect(edited.entry_price).toBeNull();
  expect(edited).toMatchObject({ strategy: 'bear_call_spread', manual_override: true });

  await Trade.delete(closeOnly.id, user_id);
  const tombstone = await db.query('SELECT broker_type FROM broker_trade_exclusions WHERE user_id = $1', [user_id]);
  expect(tombstone.rows).toEqual([{ broker_type: 'schwab' }]);

  const result = await sync([orphanClose]);
  expect(result).toMatchObject({ imported: 0, skipped: 1 });
  expect(await rows()).toHaveLength(0);
});

test('a lot the user closed by hand does not get a second synced close', async () => {
  await sync(opens);
  const [longOpen] = await rows();
  await Trade.update(longOpen.id, user_id, {
    executions: [
      ...longOpen.executions,
      { datetime: '2026-12-01T16:00:00.000Z', price: 0.35, quantity: 2, action: 'sell', type: 'exit' }
    ]
  });

  await sync(closes, '2026-12-01');
  const after = await rows();
  expect(after).toHaveLength(2);
  expect(after.find(row => row.id === longOpen.id).executions.filter(e => e.type === 'exit')).toHaveLength(1);
});

test('migration 937 clears guessed strategies on close-only trades only', async () => {
  const insert = async (entryPrice, strategy, manual) => (await db.query(`
    INSERT INTO trades (user_id, symbol, side, quantity, entry_price, exit_price, entry_time, exit_time, trade_date,
                        strategy, manual_override, classification_method)
    VALUES ($1, 'XYZ', 'long', 1, $2, 5, '2026-12-01T09:30:00Z', '2026-12-01T16:00:00Z', '2026-12-01', $3, $4, 'basic_import')
    RETURNING id`, [user_id, entryPrice, strategy, manual])).rows[0].id;
  const guessed = await insert(null, 'day_trading', false);
  const chosen = await insert(null, 'swing', true);
  const complete = await insert(4, 'day_trading', false);

  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/937_clear_guessed_strategy_on_close_only_trades.sql'), 'utf8');
  await db.query(sql);
  await db.query(sql);

  const strategy = async id => (await db.query('SELECT strategy FROM trades WHERE id = $1', [id])).rows[0].strategy;
  expect(await strategy(guessed)).toBe('');
  expect(await strategy(chosen)).toBe('swing');
  expect(await strategy(complete)).toBe('day_trading');
});

test('attaching keeps the stop and targets set on the open leg and queues metric recalcs', async () => {
  await sync(opens);
  const [longOpen] = await rows();
  await Trade.update(longOpen.id, user_id, { stopLoss: 0.5, takeProfitTargets: [{ price: 2, shares: 2 }] });

  const result = await sync(closes, '2026-12-01');
  expect(result.updated).toBe(2);
  const longLeg = (await rows()).find(row => row.id === longOpen.id);
  expect(Number(longLeg.stop_loss)).toBeCloseTo(0.5, 8);
  expect(longLeg.take_profit_targets).toEqual([{ price: 2, shares: 2 }]);
  expect(longLeg.mae).toBeNull();
  expect(longLeg.trade_date).toBe('2026-12-01');

  const jobs = await db.query(
    `SELECT type FROM job_queue WHERE user_id = $1 AND status = 'pending' AND type IN ('mae_recalc', 'quality_backfill')`,
    [user_id]
  );
  expect(jobs.rows.map(job => job.type).sort()).toEqual(['mae_recalc', 'quality_backfill']);
});

test('deleting one partial exit does not block a later exit of the same lot', async () => {
  const buy = tx({ orderId: 8001, activityId: 21, time: '2026-11-02T15:00:00+0000', netAmount: -220,
    items: [optionItem(LONG_PUT, { price: 1.10, amount: 2, positionEffect: 'OPENING' })] });
  const sell = (orderId, activityId, time, price) => tx({ orderId, activityId, time, netAmount: price * 100,
    items: [optionItem(LONG_PUT, { price, amount: -1, positionEffect: 'CLOSING' })] });
  const firstSale = sell(8002, 22, '2026-11-10T15:00:00+0000', 0.9);

  await sync([buy, firstSale]);
  const firstExit = (await rows()).find(row => row.exit_price !== null);
  await Trade.delete(firstExit.id, user_id);

  // The same lot's second contract sells at the same size later.
  const result = await sync([buy, firstSale, sell(8003, 23, '2026-11-20T15:00:00+0000', 0.6)]);
  expect(result.skipped).toBe(1);
  const closed = (await rows()).filter(row => row.exit_price !== null);
  expect(closed).toHaveLength(1);
  expect(Number(closed[0].exit_price)).toBeCloseTo(0.6, 8);
});

test('the edit form payload for a close-only trade saves through PUT /api/trades/:id', async () => {
  await sync([orphanClose]);
  const [closeOnly] = await rows();
  const exit = closeOnly.executions[0];

  // Shape captured from TradeFormView's submit for a synced close-only trade.
  const payload = {
    symbol: 'NCLH', side: closeOnly.side, instrumentType: 'option', originalCurrency: 'USD',
    entryTime: new Date(exit.datetime).toISOString(), exitTime: new Date(exit.datetime).toISOString(),
    entryPrice: null, exitPrice: 0.25, quantity: 2,
    commission: exit.commission, fees: exit.fees || 0,
    mae: null, mfe: null, postExitMae: null, postExitMfe: null, postExitWindowOverrideMinutes: null,
    confidence: 5, broker: 'schwab', account_identifier: ACCOUNT,
    strategy: 'bear_call_spread', setup: '', notes: '', isPublic: false, tags: ['spread'],
    stopLoss: null, takeProfit: null, takeProfitTargets: [], manualTargetHitFirst: null,
    underlyingSymbol: 'NCLH', optionType: 'call', strikePrice: 25, expirationDate: '2027-01-15', contractSize: 100,
    underlyingAsset: null, contractMonth: null, contractYear: null, tickSize: null, pointValue: null,
    executions: [{
      datetime: new Date(exit.datetime).toISOString(), price: exit.price, quantity: exit.quantity,
      action: exit.action, type: 'exit', orderId: exit.orderId, commission: exit.commission, fees: exit.fees || 0,
      pnl: null, stopLoss: null, takeProfit: null, takeProfitQty: null, takeProfitTargets: []
    }]
  };
  expect(schemas.updateTrade.validate(payload, { abortEarly: false }).error).toBeUndefined();

  const response = await request(app)
    .put(`/api/trades/${closeOnly.id}`)
    .set('Authorization', `Bearer ${token}`)
    .send(payload);
  expect(response.status).toBe(200);

  const saved = (await db.query('SELECT * FROM trades WHERE id = $1', [closeOnly.id])).rows[0];
  expect(saved.entry_price).toBeNull();
  expect(Number(saved.quantity)).toBe(2);
  expect(Number(saved.exit_price)).toBeCloseTo(0.25, 8);
  expect(new Date(saved.exit_time).toISOString()).toBe(new Date(exit.datetime).toISOString());
  expect(saved.pnl).toBe(closeOnly.pnl);
  expect(saved.pnl).toBeNull();
  expect(saved).toMatchObject({ strategy: 'bear_call_spread', manual_override: true, tags: ['spread'] });

  // A re-sync neither duplicates nor removes the edited row.
  const again = await sync([orphanClose]);
  expect(again).toMatchObject({ imported: 0, removed: 0 });
  expect((await rows()).map(row => row.id)).toEqual([closeOnly.id]);
});
