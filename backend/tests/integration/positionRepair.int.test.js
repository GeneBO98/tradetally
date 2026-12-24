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
const notices = async (type = 'trade_review') => (await db.query('SELECT * FROM notifications WHERE user_id = $1 AND type = $2', [user, type])).rows;

beforeEach(async () => {
  await db.query('TRUNCATE users, stock_splits, stock_split_history, historical_prices, job_queue CASCADE');
  // Profit repairs cover trades stored before this migration ran.
  await db.query("UPDATE migrations SET applied_at = '2098-01-01' WHERE filename = '964_profit_repairs.sql'");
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

describe('profits the fills do not support', () => {
  const saved = async (id, field) => (await db.query(`SELECT original->>'${field}' AS value FROM trade_repair_log WHERE trade_id = $1`, [id])).rows.map(row => row.value);
  const entry = (hour, more = {}) => fill('buy', 1, 1, `2026-06-19T${hour}:30:00Z`, more);

  test('an option bought after 16:00 UTC on its last day is counted, and an old exit date is corrected', async () => {
    const id = await option({ ...expired, exit_time: '2026-08-25T17:00:00Z', quantity: 2, entry_price: 1, pnl: -200, executions: [
      entry(15, { realized_pnl: null }), entry(17, { realized_pnl: null }),
      { ...fill('sell', 2, 0, '2026-06-19T16:00:00', { note: 'Option expired worthless', realized_pnl: -100, exit_date: '2026-06-19' }) }] });
    expect(await repair.revalueExpired(user)).toBe(1);
    const row = await load(id);
    expect(Number(row.pnl)).toBe(-200);
    expect(row.exit_time.toISOString()).toBe('2026-06-19T20:00:00.000Z');
    expect(row.executions.at(-1)).toMatchObject({ realized_pnl: -200, exit_date: '2026-06-19' });
    expect(await repair.revalueExpired(user)).toBe(0);
  });

  test('fills stamped hours after expiration still count', async () => {
    const executions = [fill('buy', 5, 2, '2026-06-20T00:12:00Z'), fill('sell', 2, 3, '2026-06-20T01:12:00Z')];
    const id = await option({ ...expired, quantity: 5, entry_price: 2, pnl: -1000, executions });
    expect(await repair.revalueExpired(user)).toBe(1);
    expect(Number((await load(id)).pnl)).toBe(-400);
  });

  test('contracts saved as shares are restored with a copy of the original', async () => {
    const future = await addTrade({ symbol: 'NQ JUN26', quantity: 1, entry_price: 27000, exit_price: 27010, exit_time: '2026-05-01T15:00:00Z', pnl: 10,
      executions: [{ side: 'long', quantity: 1, entryPrice: 27000, exitPrice: 27010, entryTime: '2026-05-01T14:30:00Z', exitTime: null, pnl: 196, commission: 4, fees: 0 }] });
    const call = await addTrade({ symbol: 'ACME_2026-06-19_C100', quantity: 2, entry_price: 1, exit_price: 3, exit_time: '2026-05-01T15:00:00Z', pnl: 4,
      executions: [fill('buy', 2, 1, '2026-05-01T14:30:00Z'), fill('sell', 2, 3, '2026-05-01T15:00:00Z')] });
    expect(await repair.repair(user)).toMatchObject({ correctProfits: 1, restoreOptions: 1 });
    const row = await load(future);
    expect(row).toMatchObject({ instrument_type: 'future', underlying_asset: 'NQ', contract_month: '06', contract_year: 2026, mae: null });
    expect([row.pnl, row.point_value, row.commission].map(Number)).toEqual([196, 20, 4]);
    expect(row.exit_time.toISOString()).toBe('2026-05-01T15:00:00.000Z');
    const contract = await load(call);
    expect(contract).toMatchObject({ instrument_type: 'option', symbol: 'ACME', option_type: 'call' });
    expect(Number(contract.pnl)).toBe(400);
    expect((await saved(future, 'pnl')).map(Number)).toEqual([10]);
    expect(await saved(call, 'symbol')).toEqual(['ACME_2026-06-19_C100']);
  });

  test('swapped shorts are corrected once, and trades imported later are left alone', async () => {
    const values = { side: 'short', entry_price: 102, exit_price: 99, exit_time: '2026-05-01T15:00:00Z', pnl: 30, stop_loss: 101,
      executions: [fill('sell', 10, 99, '2026-05-01T14:30:00Z'), fill('buy', 10, 102, '2026-05-01T15:00:00Z')] };
    const id = await addTrade(values);
    const later = await addTrade({ ...values, created_at: '2099-01-01T00:00:00Z' });
    expect(await repair.correctProfits(user)).toBe(1);
    const row = await load(id);
    expect([row.entry_price, row.exit_price, row.pnl, row.r_value].map(Number)).toEqual([99, 102, -30, -1.5]);
    expect(Number((await load(later)).pnl)).toBe(30);
    expect(await repair.correctProfits(user)).toBe(0);
  });

  test('a sale saved apart from its purchase is joined with it, keeping the notes on both', async () => {
    const closed = { broker: 'schwab', exit_price: 120, exit_time: '2026-05-01T15:00:00Z' };
    const kept = await addTrade({ ...closed, pnl: 200, notes: 'Plan', executions: [fill('buy', 10, 100, '2026-05-01T14:30:00Z', { orderId: '1' }), fill('sell', 6, 120, '2026-05-01T15:00:00Z', { orderId: '2' })] });
    const sale = await addTrade({ ...closed, entry_price: null, quantity: 4, pnl: 440, notes: 'Exit', executions: [fill('sell', 4, 110, '2026-05-01T04:00:00Z', { type: 'exit', orderId: '3' })] });
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ settleSales: 2, flagged: 0 });
    expect(await load(sale)).toBeUndefined();
    const row = await load(kept);
    expect(row).toMatchObject({ notes: 'Plan | Exit', side: 'long' });
    expect([row.pnl, row.quantity, row.exit_price].map(Number)).toEqual([160, 10, 116]);
    expect(await saved(sale, 'pnl')).toEqual(['440.000000']);
  });

  test('an owner with nothing to check is told once what was updated, and an unread notice stays in the inbox', async () => {
    const executions = [fill('sell', 10, 99, '2026-05-01T14:30:00Z'), fill('buy', 10, 102, '2026-05-01T15:00:00Z')];
    const id = await addTrade({ side: 'short', entry_price: 102, exit_price: 99, exit_time: '2026-05-01T15:00:00Z', pnl: 30, executions });
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ correctProfits: 1, flagged: 0 });
    await jobQueue.processPositionRepair(user);
    await scheduler.closeResolved();
    expect(await notices()).toEqual([]);
    const sent = await notices('trades_updated');
    expect(sent.map(row => row.data)).toEqual([expect.objectContaining({ title: 'Trades updated', trade_id: id,
      message: 'We applied our latest import rules to your older trades: 1 trade (ACME) now takes its profit directly from the fills. Your calendar and profit totals reflect these updates.' })]);
    expect(sent[0].data.resolved).toBeUndefined();
    await db.query("UPDATE notifications SET created_at = NOW() - INTERVAL '26 days'");
    await scheduler.renewUnread();
    expect(Date.now() - (await notices('trades_updated'))[0].created_at).toBeLessThan(60000);
  });

  test('a repair finished by the previous release during the upgrade runs again', async () => {
    await db.query("UPDATE migrations SET applied_at = '2026-06-20T12:00:00Z' WHERE filename IN ('964_profit_repairs.sql', '969_index_cfds_and_point_values.sql')");
    const add = (completed_at, result) => insert('job_queue', { type: 'position_repair', user_id: user, data: { userId: user }, status: 'completed', completed_at, result });
    const before = await add('2026-06-19T12:00:00Z', { flagged: 0 });
    const during = await add('2026-06-20T12:01:00Z', { flagged: 0 });
    const after = await add('2026-06-20T12:05:00Z', { correctProfits: 0, correctPointValues: 0, flagged: 0 });
    // Finished by a release that had 964's step but not 969's.
    const between = await add('2026-06-20T12:02:00Z', { correctProfits: 0, flagged: 0 });
    expect(await jobQueue.reclaimRepairs()).toBe(2);
    const { rows } = await db.query('SELECT id, status FROM job_queue');
    expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({ [before]: 'completed', [during]: 'pending', [between]: 'pending', [after]: 'completed' });
  });

  test('a sale without its purchase loses its profit, and the owner is asked once', async () => {
    const closed = { broker: 'schwab', exit_price: 120, exit_time: '2026-05-01T15:00:00Z' };
    const sale = await addTrade({ ...closed, entry_price: null, pnl: 1200, executions: [fill('sell', 10, 120, '2026-05-01T15:00:00Z', { type: 'exit' })] });
    const partial = await addTrade({ ...closed, symbol: 'OTHER', pnl: 200, executions: [fill('buy', 10, 100, '2026-05-01T14:30:00Z'), fill('sell', 6, 120, '2026-05-01T15:00:00Z')] });
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ settleSales: 1, flagged: 2 });
    expect(await load(sale)).toMatchObject({ pnl: null, import_warnings: [{ code: 'profit_unclear', message: expect.stringContaining('Add your entry price') }] });
    expect(await load(partial)).toMatchObject({ pnl: '200.000000', import_warnings: [{ code: 'profit_unclear', message: expect.stringContaining('10 shares bought and 6 sold') }] });
    const [notice] = await notices();
    expect(notice.data.message).toContain('ACME');
    expect(notice.data.message).toContain('OTHER');
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ settleSales: 0, flagged: 0 });
  });

  test('updates told together with a question are not announced again', async () => {
    const closed = { exit_time: '2026-05-01T15:00:00Z' };
    await addTrade({ ...closed, side: 'short', entry_price: 102, exit_price: 99, pnl: 30,
      executions: [fill('sell', 10, 99, '2026-05-01T14:30:00Z'), fill('buy', 10, 102, '2026-05-01T15:00:00Z')] });
    await addTrade({ ...closed, broker: 'schwab', symbol: 'OTHER', entry_price: null, exit_price: 120, pnl: 1200, executions: [fill('sell', 10, 120, '2026-05-01T15:00:00Z', { type: 'exit' })] });
    expect(await jobQueue.processPositionRepair(user)).toMatchObject({ correctProfits: 1, flagged: 1 });
    await jobQueue.processPositionRepair(user);
    const sent = await notices();
    expect(sent.map(row => row.data.message)).toEqual([expect.stringMatching(/^We applied .* 1 trade \(ACME\) now .* updates\. 1 trade \(OTHER\) came in/)]);
    expect(await notices('trades_updated')).toEqual([]);
  });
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
