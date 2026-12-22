const db = require('../../src/config/database');
const feed = require('../../src/utils/finnhub');
const yahoo = require('../../src/utils/yahooFinance');
const repair = require('../../src/services/positionRepair');
const review = require('../../src/services/tradeReview');
const splits = require('../../src/services/splitPositions');
const scheduler = require('../../src/services/inAppNotificationScheduler');
const jobQueue = require('../../src/utils/jobQueue');
const { lockImports } = require('../../src/utils/importLock');

jest.mock('../../src/services/notificationService', () => ({ sendSSENotification: jest.fn() }));

let user;
const fill = (action, quantity, price, datetime, more = {}) => ({ action, quantity, price, datetime, commission: 0, fees: 0, ...more });
async function insert(table, values) {
  const names = Object.keys(values);
  const { rows: [row] } = await db.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(values));
  return row.id;
}
const addTrade = ({ executions, ...values }) => insert('trades', { user_id: user, symbol: 'ACME', instrument_type: 'stock', side: 'long',
  broker: 'ibkr', quantity: 10, entry_price: 100, entry_time: '2026-05-01T14:30:00Z', trade_date: '2026-05-01',
  executions: JSON.stringify(executions), ...values });
const option = values => addTrade({ instrument_type: 'option', underlying_symbol: 'ACME', option_type: 'put', strike_price: 100,
  expiration_date: '2026-06-19', contract_size: 100, ...values });
const expired = { exit_price: 0, exit_time: '2026-06-19T20:00:00Z', auto_closed: true, notes: 'Auto-closed: Option expired worthless' };
const load = async id => (await db.query('SELECT * FROM trades WHERE id = $1', [id])).rows[0];
const count = async table => Number((await db.query(`SELECT COUNT(*) FROM ${table}`)).rows[0].count);
const notices = async () => (await db.query("SELECT * FROM notifications WHERE user_id = $1 AND type = 'trade_review'", [user])).rows;

beforeEach(async () => {
  await db.query('TRUNCATE users, stock_splits, stock_split_history, historical_prices, job_queue CASCADE');
  user = await insert('users', { email: 'repair@example.test', username: 'repair', password_hash: 'x' });
  jest.spyOn(feed, 'getStockCandles').mockResolvedValue([]);
  jest.spyOn(yahoo, 'getCandlesInWindow').mockResolvedValue([]);
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => db.pool.end());

describe('repeated trades', () => {
  test('one sync connection keeps a single copy, with what the user added to the other', async () => {
    const broker_connection_id = await insert('broker_connections', { user_id: user, broker_type: 'schwab' });
    const executions = [fill('buy', 10, 100, '2026-05-01T14:30:00Z', { orderId: '71' })];
    const first = await addTrade({ broker: 'schwab', broker_connection_id, executions });
    const second = await addTrade({ broker: 'schwab', broker_connection_id, executions });
    const other = await addTrade({ broker: 'schwab', broker_connection_id, executions: [fill('buy', 10, 100, '2026-05-01T14:30:00Z', { orderId: '72' })] });
    await db.query("UPDATE trades SET notes = 'My plan' WHERE id = $1", [second]);
    expect(await repair.removeDuplicates(user)).toBe(1);
    expect(await load(first)).toBeUndefined();
    expect(await load(second)).toMatchObject({ notes: 'My plan' });
    expect(await load(other)).toBeDefined();
    expect((await db.query('SELECT trade_id, kept_trade_id, reason FROM trade_repair_log')).rows)
      .toEqual([{ trade_id: first, kept_trade_id: second, reason: 'duplicate' }]);
    expect(await repair.removeDuplicates(user)).toBe(0);
  });

  test('a file uploaded twice at once is stored once, and repeats within it stay', async () => {
    const log = (created_at, completed_at) => insert('import_logs', { user_id: user, broker: 'auto', file_name: 'a.csv', status: 'completed', trades_imported: 2, created_at, completed_at });
    const imports = [await log('2026-05-02T10:00:00Z', '2026-05-02T10:05:00Z'), await log('2026-05-02T10:02:00Z', '2026-05-02T10:05:01Z')];
    const later = await log('2026-05-03T10:00:00Z', '2026-05-03T10:01:00Z');
    const executions = [fill('buy', 10, 100, '2026-05-01T14:30:07Z')];
    for (const import_id of [...imports, ...imports]) await addTrade({ import_id, executions });
    await addTrade({ import_id: later, executions });
    expect(await repair.removeRepeatedImports(user)).toBe(2);
    expect(await count('trades')).toBe(3);
  });

  test('imports wait for each other', async () => {
    const release = await lockImports(user);
    await expect(lockImports(user, { wait: 30, retry: 10 })).rejects.toThrow('Another import is still running');
    await release();
    await (await lockImports(user, { wait: 0 }))();
  });
});

describe('expired options', () => {
  test('a close imported after the expiry joins the position it closed', async () => {
    const opened = await option({ side: 'short', quantity: 2, entry_price: 3, entry_time: '2026-05-01T14:30:00Z', pnl: 600, ...expired,
      executions: [fill('sell', 2, 3, '2026-05-01T14:30:00Z'), fill('buy', 2, 0, '2026-06-19T20:00:00Z', { note: 'Option expired worthless' })] });
    const closed = await option({ side: 'long', quantity: 2, entry_price: 1, entry_time: '2026-05-20T14:30:00Z', pnl: -200, ...expired,
      executions: [fill('buy', 2, 1, '2026-05-20T14:30:00Z'), fill('sell', 2, 0, '2026-06-19T20:00:00Z', { note: 'Option expired worthless' })] });
    expect(await repair.mergeLateCloses(user)).toBe(1);
    expect(await load(closed)).toBeUndefined();
    const trade = await load(opened);
    expect(trade).toMatchObject({ side: 'short', auto_closed: false, notes: null });
    expect([trade.quantity, trade.entry_price, trade.exit_price, trade.pnl].map(Number)).toEqual([2, 3, 1, 400]);
    expect(trade.exit_time.toISOString()).toBe('2026-05-20T14:30:00.000Z');
    expect(trade.executions).toHaveLength(2);
  });

  test('pieces of a position that is also stored whole are joined and removed', async () => {
    const broker_connection_id = await insert('broker_connections', { user_id: user, broker_type: 'ibkr' });
    const buy = fill('buy', 1, 2, '2026-05-01T14:30:00Z', { orderId: '71' });
    const sell = fill('sell', 1, 5, '2026-06-10T14:30:00Z', { orderId: '72' });
    const expiry = action => fill(action, 1, 0, '2026-06-19T20:00:00Z', { note: 'Option expired worthless' });
    const shared = { broker_connection_id, quantity: 1 };
    await option({ ...shared, entry_price: 2, exit_price: 5, exit_time: sell.datetime, pnl: 300, executions: [buy, sell] });
    await option({ ...shared, ...expired, entry_price: 2, pnl: -200, executions: [buy, expiry('sell')] });
    await option({ ...shared, ...expired, side: 'short', entry_price: 5, entry_time: sell.datetime, pnl: 500, executions: [sell, expiry('buy')] });
    await repair.repair(user);
    const { rows } = await db.query('SELECT pnl FROM trades');
    expect(rows.map(row => Number(row.pnl))).toEqual([300]);
    expect(await repair.repair(user)).toMatchObject({ removeDuplicates: 0, mergeLateCloses: 0 });
  });

  test('contracts closed before the expiry count in the profit', async () => {
    const id = await option({ side: 'long', quantity: 4, entry_price: 3, pnl: -1200, ...expired,
      executions: [fill('buy', 4, 3, '2026-05-01T14:30:00Z'), fill('sell', 3, 5, '2026-05-20T14:30:00Z')] });
    expect(await repair.revalueExpired(user)).toBe(1);
    expect(Number((await load(id)).pnl)).toBe(300);
    expect(await repair.revalueExpired(user)).toBe(0);
  });
});

test('split rows stored as buys are taken out and earlier fills restated', async () => {
  await insert('stock_splits', { symbol: 'ACME', split_date: '2026-05-20', from_factor: 30, to_factor: 1, ratio: 1 / 30 });
  const import_id = await insert('import_logs', { user_id: user, broker: 'generic', file_name: 'a.csv', status: 'completed' });
  const id = await addTrade({ import_id, quantity: 6100, executions: [fill('buy', 3000, 0.1, '2026-05-12T14:30:00Z'),
    fill('buy', 3000, 0.11, '2026-05-20T08:00:00Z'), fill('buy', 100, 3.3, '2026-05-20T08:00:00Z'), fill('sell', 100, 4, '2026-05-21T14:30:00Z')] });
  expect(await repair.removeSplitRows(user)).toBe(1);
  const trade = await load(id);
  expect(Number(trade.quantity)).toBeCloseTo(100, 6);
  expect(Number(trade.pnl)).toBeCloseTo(100, 4);
  expect(trade.exit_time.toISOString()).toBe('2026-05-21T14:30:00.000Z');
});

describe('splits', () => {
  const restated = { executions: [fill('buy', 13.24, 75.53, '2026-05-01T14:30:00Z',
    { split: { events: [{ date: '2026-06-01', ratio: 1.324 }], original: { quantity: 10, price: 100 } } })], quantity: 13.24, entry_price: 75.53, split_adjusted: true };

  test('a spinoff that was applied as a split is given back, a listed stock dividend is not', async () => {
    const spun = await addTrade(restated);
    const dividend = await addTrade({ ...restated, symbol: 'MOVE' });
    for (const [id, symbol, split_date] of [[spun, 'ACME', '2026-06-01'], [dividend, 'MOVE', '2026-04-07']]) {
      const split_id = await insert('stock_splits', { symbol, split_date, from_factor: 1, to_factor: 1.324, ratio: 1.324 });
      await insert('trade_split_adjustments', { trade_id: id, split_id, original_quantity: 10, adjusted_quantity: 13.24, original_price: 100,
        adjusted_price: 75.53, adjustment_ratio: 1.324, fill_basis: 'restated' });
    }
    await splits.applyToTrades({ user_id: user });
    const trade = await load(spun);
    expect([trade.quantity, trade.entry_price].map(Number)).toEqual([10, 100]);
    expect(trade).toMatchObject({ split_adjusted: false });
    expect(trade.executions[0].split).toBeUndefined();
    expect(Number((await load(dividend)).quantity)).toBe(13.24);
  });

  test('a delisted symbol takes the reading the rest of the account proved', async () => {
    const broker_connection_id = await insert('broker_connections', { user_id: user, broker_type: 'webull' });
    const values = { broker: 'webull', broker_connection_id, quantity: 100, entry_price: 1, created_at: '2026-09-01T12:00:00Z',
      executions: [fill('buy', 100, 1, '2026-05-01T14:30:00Z')] };
    const symbols = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'];
    for (const symbol of [...symbols, 'GONE']) await insert('stock_splits', { symbol, split_date: '2026-06-10', from_factor: 10, to_factor: 1, ratio: 0.1 });
    yahoo.getCandlesInWindow.mockImplementation(async symbol => symbol === 'GONE' ? [] : [{ time: Date.parse('2026-05-01') / 1000, low: 9.5, high: 10.5, close: 10 }]);
    const gone = await addTrade({ ...values, symbol: 'GONE' });
    expect(await splits.applyToTrades({ user_id: user })).toMatchObject({ unresolved: 1, open: [{ id: gone }] });
    for (const symbol of symbols) await addTrade({ ...values, symbol });
    // An import that may not look prices up, or an outage, settles nothing by inference.
    expect(await splits.applyToTrades({ user_id: user, fetch: false })).toMatchObject({ adjusted: 0, unresolved: 6 });
    yahoo.getCandlesInWindow.mockImplementationOnce(async () => { throw Object.assign(new Error('busy'), { response: { status: 429 } }); });
    // The owner is not asked about it either: the job waits for another try.
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ flagged: 0, waiting: 2 });
    expect((await load(gone)).import_warnings).toBeNull();
    expect(await splits.applyToTrades({ user_id: user })).toMatchObject({ adjusted: 2, unresolved: 0 });
    const trade = await load(gone);
    expect([trade.quantity, trade.entry_price].map(Number)).toEqual([10, 10]);
  });
});

describe('what only the owner can settle', () => {
  const short = { side: 'short', quantity: 1, entry_price: 3, pnl: 300, ...expired,
    executions: [fill('sell', 1, 3, '2026-05-01T14:30:00Z'), fill('buy', 1, 0, '2026-06-19T20:00:00Z', { note: 'Option expired worthless' })] };
  beforeEach(() => yahoo.getCandlesInWindow.mockResolvedValue([{ time: Date.parse('2026-06-18') / 1000, open: 90, high: 91, low: 89, close: 90 },
    { time: Date.parse('2026-06-19') / 1000, open: 90, high: 91, low: 89, close: 90 }]));

  test('an in-the-money expiry is flagged and announced once, until the exit is corrected', async () => {
    const id = await option(short);
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ flagged: 1 });
    await jobQueue.processPositionRepair(user);
    const [notice, ...more] = await notices();
    expect(more).toEqual([]);
    expect(notice.data).toMatchObject({ title: 'Trades to check', trade_id: id, count: 1 });
    expect(notice.data.message).toContain('ACME $100 put (Jun 19, 2026)');
    expect((await load(id)).import_warnings).toMatchObject([{ code: 'expired_in_the_money', verdict: 'review', detail: expect.stringContaining('$10.00 per share') }]);

    await review.settleOnEdit(id, user, () => db.query("UPDATE trades SET notes = 'x' WHERE id = $1", [id]));
    await scheduler.closeResolved();
    expect((await notices())[0].read).toBe(false);
    await review.settleOnEdit(id, user, () => db.query('UPDATE trades SET exit_price = 10 WHERE id = $1', [id]));
    expect((await load(id)).import_warnings).toBeNull();
    await scheduler.closeResolved();
    expect((await notices())[0]).toMatchObject({ read: true, data: { resolved: true } });
  });

  test('a dismissed note stays dismissed, and a new problem is still announced', async () => {
    const id = await option(short);
    await jobQueue.processPositionRepair(user);
    await db.query('UPDATE trades SET import_warnings = NULL WHERE id = $1', [id]);
    await db.query('DELETE FROM notifications');
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ flagged: 0 });
    expect((await load(id)).import_warnings).toBeNull();
    await option({ ...short, strike_price: 95 });
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ flagged: 1 });
    const [notice, ...more] = await notices();
    expect(more).toEqual([]);
    expect(notice.data.message).toContain('ACME $95 put');
    expect(notice.data.message).not.toContain('$100');
  });

  test('a price nobody has is not waited for', async () => {
    await option(short);
    yahoo.getCandlesInWindow.mockRejectedValue(new Error('No Yahoo Finance candles available for ACME'));
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ flagged: 0, waiting: 0 });
  });

  test('a repair whose price source failed runs again the next day', async () => {
    const id = await option(short);
    yahoo.getCandlesInWindow.mockRejectedValue(Object.assign(new Error('busy'), { response: { status: 429 } }));
    const result = await jobQueue.processPositionRepair(user);
    expect(result).toMatchObject({ flagged: 0, waiting: 1 });
    expect((await load(id)).import_warnings).toBeNull();
    const add = (status, values) => insert('job_queue', { type: 'position_repair', user_id: user, data: { userId: user }, status, completed_at: '2026-06-20', ...values });
    const again = await add('completed', { result });
    const done = await add('completed', { result: { flagged: 0, waiting: 0 } });
    const tried = await add('failed', { retry_count: 5 });
    await require('../../src/services/stockSplitService').applySplits();
    const { rows } = await db.query('SELECT id, status FROM job_queue WHERE user_id = $1', [user]);
    expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({ [again]: 'pending', [done]: 'completed', [tried]: 'failed' });
  });

  test('shares delivered at the strike explain a zero exit', async () => {
    await option(short);
    await addTrade({ quantity: 100, executions: [fill('buy', 100, 100, '2026-06-22T04:00:00Z')] });
    expect(await review.review(user)).toEqual({ flagged: 0, waiting: 0 });
    expect(await notices()).toEqual([]);
  });

  test('sales without purchases ask for a new import, and an unread notice stays in the inbox', async () => {
    const import_id = await insert('import_logs', { user_id: user, broker: 'questrade', file_name: 'activity.csv', status: 'completed', created_at: '2026-06-01' });
    await addTrade({ import_id, broker: 'Questrade', side: 'short', executions: [{ side: 'sell', quantity: 10, exitPrice: 100, exitTime: '2026-05-01T00:00:00' }] });
    expect(await review.review(user)).toMatchObject({ flagged: 1, extra: { area: 'imports' }, message: expect.stringContaining('1 sale (ACME) shows as an open short') });
    await db.query("UPDATE notifications SET created_at = NOW() - INTERVAL '26 days'");
    await scheduler.renewUnread();
    expect(Date.now() - (await notices())[0].created_at).toBeLessThan(60000);
    await db.query('DELETE FROM trades WHERE import_id = $1', [import_id]);
    await scheduler.closeResolved();
    expect((await notices())[0].data.resolved).toBe(true);
  });
});
