// The repair migrations, run against real rows and run twice: a second pass
// must change nothing.
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../../src/config/database');

const sql = number => {
  const dir = path.join(__dirname, '../../migrations');
  return fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => name.startsWith(`${number}_`))), 'utf8');
};

let user;
beforeEach(async () => {
  const id = randomUUID().slice(0, 8);
  ({ rows: [user] } = await db.query(`INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
    VALUES ($1, $2, 'x', true, true, true, 'user') RETURNING *`, [`repair-${id}@example.com`, `repair_${id}`]));
});
afterEach(async () => {
  jest.restoreAllMocks();
  await db.query('DELETE FROM job_queue WHERE user_id = $1', [user.id]);
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
});
afterAll(async () => { await db.pool.end(); });

const defaults = { symbol: 'ABC', side: 'long', quantity: 1, entry_price: 100, exit_price: 110, instrument_type: 'stock',
  trade_date: '2026-03-02', entry_time: '2026-03-02T15:00:00Z', exit_time: '2026-03-02T16:00:00Z', commission: 0, fees: 0 };
const option = { symbol: 'ABC', underlying_symbol: 'ABC', instrument_type: 'option', contract_size: 100, strike_price: 100, option_type: 'call', expiration_date: '2026-03-20' };
const future = { symbol: 'MNQH6', instrument_type: 'future', underlying_asset: 'MNQ', contract_month: 'H', contract_year: 2026, point_value: 2 };

async function insert(row) {
  const values = { user_id: user.id, ...defaults, ...row };
  if (values.executions) values.executions = JSON.stringify(values.executions);
  const names = Object.keys(values);
  const { rows } = await db.query(`INSERT INTO trades (${names.join(',')})
    VALUES (${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(values));
  return rows[0].id;
}
const read = async id => {
  const { rows: [row] } = await db.query('SELECT * FROM trades WHERE id = $1', [id]);
  for (const key of ['pnl', 'pnl_percent', 'mae', 'mfe', 'post_exit_mae', 'post_exit_mfe', 'point_value', 'r_value']) {
    if (row[key] !== null) row[key] = Number(row[key]);
  }
  return row;
};
const jobs = async () => (await db.query('SELECT type, data FROM job_queue WHERE user_id = $1 ORDER BY type', [user.id])).rows;
async function twice(number) {
  await db.query(sql(number));
  const { rows: before } = await db.query('SELECT * FROM trades WHERE user_id = $1 ORDER BY id', [user.id]);
  const queued = await jobs();
  await db.query(sql(number));
  const { rows: after } = await db.query('SELECT * FROM trades WHERE user_id = $1 ORDER BY id', [user.id]);
  expect(after).toEqual(before);
  expect(await jobs()).toEqual(queued);
}

test('950 deducts recorded costs from gross P&L and leaves net P&L alone', async () => {
  const expired = await insert({ ...option, quantity: 3, entry_price: 5.08, exit_price: 0, commission: 1.05, fees: 0.49, pnl: -1524, pnl_percent: -100,
    executions: [{ side: 'long', price: 5.08, quantity: 3, realized_pnl: null, exit_date: null }, { action: 'sell', price: 0, quantity: 3, realized_pnl: -1524, exit_date: '2026-03-20' }] });
  const short = await insert({ side: 'short', quantity: 10, entry_price: 50, exit_price: 45, commission: 2, pnl: 50, pnl_percent: 10 });
  const net = await insert({ commission: 1, fees: 0.5, pnl: 8.5, pnl_percent: 8.5 });
  const free = await insert({ pnl: 10, pnl_percent: 10 });
  const futures = await insert({ ...future, commission: 1, pnl: 20, pnl_percent: 10 });
  await twice(950);
  const fixed = await read(expired);
  expect(fixed.pnl).toBeCloseTo(-1525.54);
  expect(fixed.pnl_percent).toBeCloseTo(-100.10105, 4);
  expect(fixed.executions).toEqual([{ side: 'long', price: 5.08, quantity: 3 }, { action: 'sell', price: 0, quantity: 3 }]);
  expect(await read(short)).toMatchObject({ pnl: 48, pnl_percent: 9.6 });
  expect((await read(net)).pnl).toBe(8.5);
  expect((await read(free)).pnl).toBe(10);
  expect((await read(futures)).pnl).toBe(20);
});

test('951 reprices Micro Bitcoin at ten cents a point', async () => {
  const micro = { ...future, symbol: 'MBTG6', underlying_asset: 'MBT', point_value: 50, entry_price: 70000, exit_price: 70525 };
  const wrong = await insert({ ...micro, quantity: 2, commission: 1, pnl: 52499, pnl_percent: 0.75, stop_loss: 69000, r_value: 0.52, mae: 500, mfe: 60000 });
  const right = await insert({ ...micro, quantity: 2, commission: 1, pnl: 104, pnl_percent: 0.74 });
  const other = await insert({ ...future, symbol: 'ESH6', underlying_asset: 'ES', point_value: 50, pnl: 500 });
  await twice(951);
  expect(await read(wrong)).toMatchObject({ point_value: 0.1, pnl: 104, r_value: null, mae: null, mfe: null });
  expect((await read(wrong)).pnl_percent).toBeCloseTo(0.742857, 5);
  expect(await read(right)).toMatchObject({ point_value: 0.1, pnl: 104, pnl_percent: 0.74 });
  expect(await read(other)).toMatchObject({ point_value: 50, pnl: 500 });
  const queued = await jobs();
  expect(queued.map(job => job.type)).toEqual(['mae_recalc', 'r_value_backfill']);
  expect(queued[0].data.tradeIds.sort()).toEqual([wrong, right].sort());
});

test('952 clears option excursions measured on the underlying and keeps plausible ones', async () => {
  const long = await insert({ ...option, entry_price: 2, exit_price: 3, pnl: 100, mae: 0, mfe: 9800, post_exit_mae: 0, post_exit_mfe: 9900 });
  const short = await insert({ ...option, side: 'short', entry_price: 2, exit_price: 1, pnl: 100, mae: 9800, mfe: 0 });
  const impossible = await insert({ ...option, entry_price: 2, exit_price: 3, pnl: 100, mae: 20, mfe: 50 });
  const typed = await insert({ ...option, entry_price: 2, exit_price: 3, pnl: 100, mae: 40, mfe: 130 });
  const stock = await insert({ pnl: 10, mae: 0, mfe: 500 });
  await twice(952);
  for (const id of [long, short, impossible]) {
    expect(await read(id)).toMatchObject({ mae: null, mfe: null, post_exit_mae: null, post_exit_mfe: null });
  }
  expect(await read(typed)).toMatchObject({ mae: 40, mfe: 130 });
  expect(await read(stock)).toMatchObject({ mae: 0, mfe: 500 });
  expect(await jobs()).toEqual([]);
});

test('953 requeues impossible stock values and calculated futures values by trade', async () => {
  const impossible = await insert({ quantity: 10, pnl: 100, mae: 5, mfe: 60, post_exit_mfe: 70, post_exit_mae: 5 });
  const loss = await insert({ side: 'short', quantity: 10, pnl: -100, mae: 90, mfe: 10 });
  const fine = await insert({ quantity: 10, pnl: 100, mae: 5, mfe: 100 });
  const sample = await insert({ quantity: 10, pnl: 100, mae: 5, mfe: 60, broker: 'Sample', tags: ['sample'] });
  const calculated = await insert({ ...future, broker: 'tradovate', pnl: 20, mae: 0, mfe: 900 });
  const supplied = await insert({ ...future, broker: 'ninjatrader', pnl: 20, mae: 4, mfe: 26 });
  await twice(953);
  for (const id of [impossible, loss, calculated]) {
    expect(await read(id)).toMatchObject({ mae: null, mfe: null, post_exit_mae: null, post_exit_mfe: null });
  }
  expect(await read(fine)).toMatchObject({ mae: 5, mfe: 100 });
  expect(await read(sample)).toMatchObject({ mae: 5, mfe: 60 });
  expect(await read(supplied)).toMatchObject({ mae: 4, mfe: 26 });
  const [job, ...rest] = await jobs();
  expect(rest).toEqual([]);
  expect(job).toMatchObject({ type: 'mae_recalc', data: { userId: user.id, includePostExit: true } });
  expect(job.data.tradeIds.sort()).toEqual([impossible, loss, calculated].sort());
});

test('954 restores contracts that were stored as shares', async () => {
  const fills = quantity => [{ action: 'buy', price: 2, quantity, datetime: '2026-03-02T15:00:00', commission: 0, fees: 1.32, realized_pnl: null, exit_date: null },
    { action: 'sell', price: 3.5, quantity, datetime: '2026-03-02T16:00:00', commission: 0, fees: 1.32, realized_pnl: 0.36, exit_date: '2026-03-02' }];
  const schwab = { symbol: 'AAPL 03/20/2026 200.00 C', broker: 'schwab', quantity: 2, entry_price: 2, exit_price: 3.5, fees: 2.64, pnl: 0.36, pnl_percent: 9 };
  const closed = await insert({ ...schwab, stop_loss: 1, r_value: 0.18, executions: fills(2) });
  const open = await insert({ ...schwab, symbol: 'MRVL 03/20/2026 90.00 P', side: 'short', exit_price: null, exit_time: null, pnl: null, pnl_percent: null, executions: fills(2).slice(0, 1) });
  const futures = await insert({ ...schwab, broker: 'generic', symbol: 'MNQ 260612P29640', quantity: 1, entry_price: 197, exit_price: 205, fees: 2.54, pnl: 5.46 });
  const unbalanced = await insert({ ...schwab, pnl: 297.36 });
  const company = await insert({ ...schwab, symbol: 'GLOBAL X S&P 500 COVERED CALL' });
  await db.query(sql(954));
  await db.query(sql(954));
  expect((await jobs()).map(job => job.type)).toEqual(['option_reclassification']);

  const service = require('../../src/services/optionReclassification');
  expect(await service.reclassify(user.id)).toEqual({ updated: 3, skipped: 1 });
  expect(await service.reclassify(user.id)).toEqual({ updated: 0, skipped: 1 });
  const fixed = await read(closed);
  expect(fixed).toMatchObject({ instrument_type: 'option', symbol: 'AAPL', underlying_symbol: 'AAPL', option_type: 'call', contract_size: 100 });
  expect(Number(fixed.strike_price)).toBe(200);
  expect(fixed.pnl).toBeCloseTo(297.36);
  // $1 of risk on 2 contracts is $200.
  expect(fixed.r_value).toBeCloseTo(1.49, 2);
  expect(fixed.pnl_percent).toBeCloseTo(74.34);
  expect(fixed.executions[1].realized_pnl).toBeUndefined();
  expect(await read(open)).toMatchObject({ instrument_type: 'option', option_type: 'put', pnl: null });
  expect(await read(futures)).toMatchObject({ contract_size: 2 });
  expect((await read(futures)).pnl).toBeCloseTo(13.46);
  expect((await read(unbalanced)).instrument_type).toBe('stock');
  expect((await read(company)).instrument_type).toBe('stock');
});

test('954 keeps P&L when the file already counted contracts as shares', async () => {
  const row = { broker: 'schwab', quantity: 100, entry_price: 7.2, exit_price: 9.88, fees: 1.32, pnl: 266.68, pnl_percent: 37.04 };
  const ids = [];
  for (const strike of [70, 75, 80]) ids.push(await insert({ ...row, symbol: `IREN 12/19/2025 ${strike}.00 C`,
    executions: [{ action: 'buy', price: 7.2, quantity: 100, fees: 0.66 }, { action: 'sell', price: 9.88, quantity: 100, fees: 0.66 }] }));
  await require('../../src/services/optionReclassification').reclassify(user.id);
  for (const id of ids) {
    const trade = await read(id);
    expect(trade.pnl).toBeCloseTo(266.68);
    expect([Number(trade.quantity), trade.executions[0].quantity, trade.contract_size]).toEqual([1, 1, 100]);
  }
});

const leg = (entryTime, exitTime, entryPrice, exitPrice, quantity = 1) => ({ side: 'long', entryTime: `2026-03-30T${entryTime}`, exitTime: `2026-03-30T${exitTime}`,
  entryPrice, exitPrice, quantity, commission: 0, fees: 0, realized_pnl: (exitPrice - entryPrice) * quantity * 2, exit_date: '2026-03-30' });
const reversedShort = () => ({ ...future, broker: 'tradingview', quantity: 2, entry_price: 25410, exit_price: 25397.25, pnl: -51, pnl_percent: -0.05,
  entry_time: '2026-03-30T13:25:53Z', exit_time: '2026-03-30T10:37:54Z', trade_date: '2026-03-30', mae: 5, mfe: 5,
  executions: [leg('13:25:53', '10:37:54', 25410, 25397.25, 2)] });

test('955 turns reversed TradingView longs into shorts without changing P&L', async () => {
  const short = await insert({ ...reversedShort(), stop_loss: 25422.75, r_value: -1 });
  const both = await insert({ ...reversedShort(), quantity: 3, entry_price: 25100, exit_price: 25110, pnl: 60, notes: 'keep me',
    entry_time: '2026-03-30T09:00:00Z', exit_time: '2026-03-30T12:00:00Z',
    executions: [leg('09:00:00', '09:30:00', 25000, 25040), leg('12:00:00', '11:00:00', 25150, 25145, 2)] });
  const long = await insert({ ...reversedShort(), side: 'long', entry_time: '2026-03-30T09:00:00Z', exit_time: '2026-03-30T09:30:00Z', quantity: 1, pnl: 80,
    executions: [leg('09:00:00', '09:30:00', 25000, 25040)] });
  const wrongTotal = await insert({ ...reversedShort(), pnl: 999 });
  await db.query(sql(955));
  await db.query(sql(955));
  expect((await jobs()).map(job => job.type)).toEqual(['tradingview_side_repair']);

  await db.query("UPDATE trades SET created_at = '2026-04-02T00:00:00Z' WHERE id = $1", [both]);
  const service = require('../../src/services/tradingViewSideRepair');
  expect(await service.repair(user.id)).toEqual({ flipped: 1, separated: 1, skipped: 1 });
  expect(await service.repair(user.id)).toEqual({ flipped: 0, separated: 0, skipped: 1 });

  const flipped = await read(short);
  // 25.5 points of risk, 12.75 points lost.
  expect(flipped).toMatchObject({ side: 'short', pnl: -51, r_value: -0.5, mae: null, mfe: null });
  expect([Number(flipped.entry_price), Number(flipped.exit_price)]).toEqual([25397.25, 25410]);
  expect(flipped.entry_time.toISOString()).toBe('2026-03-30T10:37:54.000Z');
  expect(flipped.exit_time.toISOString()).toBe('2026-03-30T13:25:53.000Z');
  expect(flipped.executions[0]).toMatchObject({ side: 'short', entryPrice: 25397.25, exitPrice: 25410, realized_pnl: -51 });

  const kept = await read(both);
  expect(kept).toMatchObject({ side: 'long', pnl: 80, notes: 'keep me' });
  expect(Number(kept.quantity)).toBe(1);
  const { rows: [added] } = await db.query('SELECT * FROM trades WHERE user_id = $1 AND NOT (id = ANY($2::uuid[]))', [user.id, [short, both, long, wrongTotal]]);
  expect(added).toMatchObject({ side: 'short', symbol: 'MNQH6', broker: 'tradingview' });
  // Later repairs only look at trades imported before their release.
  expect(added.created_at).toEqual((await read(both)).created_at);
  expect([Number(added.quantity), Number(added.pnl), Number(added.entry_price), Number(added.exit_price)]).toEqual([2, -20, 25145, 25150]);
  expect((await read(long)).pnl).toBe(80);
  expect((await read(wrongTotal)).side).toBe('long');
});

test('956 records the quote currency of TradingView pairs that were priced as dollars', async () => {
  const pair = { broker: 'tradingview', quantity: 1000, entry_price: 150, exit_price: 151, pnl: 1000 };
  const yen = await insert({ ...pair, symbol: 'FX:USDJPY' });
  const dollar = await insert({ ...pair, symbol: 'FX:EURUSD' });
  const reported = await insert({ ...pair, symbol: 'FX:USDJPY', pnl: 6.6 });
  const other = await insert({ ...pair, symbol: 'FX:USDJPY', broker: 'generic' });
  await twice(956);
  expect(await read(yen)).toMatchObject({ instrument_type: 'forex', original_currency: 'JPY', pnl: 1000 });
  for (const id of [dollar, reported, other]) expect((await read(id)).instrument_type).toBe('stock');
});

test('the queued job recalculates only the trades it names', async () => {
  const named = await insert({ pnl: 10 });
  const other = await insert({ pnl: 10 });
  const estimator = require('../../src/utils/maeEstimator');
  const calculate = jest.spyOn(estimator, 'calculateFromCandleData').mockResolvedValue({ mae: 3, mfe: 12 });
  jest.spyOn(estimator, 'calculatePostExitFromCandleData').mockResolvedValue({ post_exit_mae: 4, post_exit_mfe: 14 });
  jest.spyOn(require('../../src/services/tierService'), 'isProUser').mockResolvedValue(true);
  await require('../../src/utils/jobQueue').processMAERecalc({ userId: user.id, tradeIds: [named], includePostExit: true });
  expect(calculate).toHaveBeenCalledTimes(1);
  expect(await read(named)).toMatchObject({ mae: 3, mfe: 12 });
  expect(await read(other)).toMatchObject({ mae: null, mfe: null });
});

test('957 regrades old setup quality page by page and keeps a grade when market data is missing', async () => {
  const graded = { quality_grade: 'B', quality_score: 3.5 };
  const metrics = (calculationVersion, missingMetrics = []) => JSON.stringify({ calculationVersion, missingMetrics });
  const old = await insert({ ...graded, symbol: 'OLD', quality_metrics: metrics(2) });
  const outage = await insert({ ...graded, symbol: 'OUT', trade_date: '2026-03-01', quality_metrics: metrics(2) });
  const current = await insert({ ...graded, symbol: 'NEW', quality_metrics: metrics(4) });
  const ungraded = await insert({ symbol: 'NONE' });
  await insert({ ...future, ...graded, quality_metrics: metrics(2) });
  await twice(957);
  const [job] = await jobs();
  expect(job).toEqual({ type: 'quality_backfill_page', data: { userId: user.id, regradeOnly: true } });

  const quality = require('../../src/services/tradeQuality.service');
  const calculate = jest.spyOn(quality, 'calculateQuality').mockImplementation(async symbol => symbol === 'OUT'
    ? { grade: 'D', score: 1, metrics: { calculationVersion: 4, missingMetrics: ['Gap'] } }
    : { grade: 'A', score: 4.5, metrics: { calculationVersion: 4, missingMetrics: [] } });
  const queue = require('../../src/utils/jobQueue');
  await queue.processQualityBackfill(job.data);
  expect(calculate.mock.calls.map(([symbol]) => symbol)).toEqual(['OLD', 'OUT']);
  expect((await read(old)).quality_grade).toBe('A');
  expect((await read(outage)).quality_grade).toBe('B');
  expect((await read(current)).quality_grade).toBe('B');
  expect((await read(ungraded)).quality_grade).toBeNull();
});

test('a long quality backfill continues where the previous page stopped', async () => {
  await db.query(`INSERT INTO trades (user_id, symbol, side, quantity, entry_price, trade_date, entry_time)
    SELECT $1, 'S' || n, 'long', 1, 10, DATE '2026-03-02' - n / 40, TIMESTAMPTZ '2026-03-02T15:00Z' FROM generate_series(1, 150) n`, [user.id]);
  const seen = [];
  jest.spyOn(require('../../src/services/tradeQuality.service'), 'calculateQuality').mockImplementation(async symbol => { seen.push(symbol); return null; });
  const queue = require('../../src/utils/jobQueue');
  jest.spyOn(queue, 'startProcessing').mockImplementation(() => {});
  await queue.processQualityBackfill({ userId: user.id, batchSize: 100 });
  expect(seen).toHaveLength(100);
  const [page] = await jobs();
  expect(page.type).toBe('quality_backfill_page');
  await queue.processQualityBackfill(page.data);
  expect(await jobs()).toHaveLength(1);
  expect(new Set(seen).size).toBe(150);
});

test('958 queues a new revenge analysis for old events and skips users without access', async () => {
  const event = version => db.query(`INSERT INTO revenge_trading_events (user_id, trigger_trade_id, trigger_loss_amount, trigger_timestamp, time_window_minutes, calculation_version)
    VALUES ($1, $2, 10, '2026-03-02T16:00:00Z', 60, $3)`, [user.id, trade, version]);
  const trade = await insert({ pnl: -10 });
  await event('2026-12-comparable-size-v5');
  await twice(958);
  expect(await jobs()).toEqual([]);
  await event('2026-07-risk-v4');
  await twice(958);
  expect(await jobs()).toEqual([{ type: 'revenge_analysis', data: { userId: user.id } }]);
  jest.spyOn(require('../../src/services/tierService'), 'hasFeatureAccess').mockResolvedValue(false);
  await expect(require('../../src/utils/jobQueue').processRevengeAnalysis({ userId: user.id })).resolves.toMatchObject({ skipped: true });
});

test('959 clears only stored management R that left out costs', async () => {
  const gross = await insert({ manual_target_hit_first: 'take_profit', commission: 2, management_r: 1.5 });
  const free = await insert({ manual_target_hit_first: 'take_profit', management_r: 1.5 });
  const automatic = await insert({ commission: 2, management_r: 1.5 });
  await twice(959);
  expect((await read(gross)).management_r).toBeNull();
  for (const id of [free, automatic]) expect(Number((await read(id)).management_r)).toBe(1.5);
});

test('960 clears grades from futures only', async () => {
  const graded = { quality_grade: 'D', quality_score: 2, quality_metrics: '{"gapScore":0.5}' };
  const contract = await insert({ ...future, ...graded });
  const stock = await insert(graded);
  await twice(960);
  expect(await read(contract)).toMatchObject({ quality_grade: null, quality_score: null, quality_metrics: null });
  expect((await read(stock)).quality_grade).toBe('D');
});

test('970 clears stops and targets of zero and queues the missing R values', async () => {
  const empty = await insert({ stop_loss: 0, take_profit: 0, pnl: 10 });
  const target = await insert({ ...option, side: 'short', entry_price: 2, exit_price: 0, stop_loss: 4, take_profit: 0, pnl: 200, commission: 0 });
  await twice(970);
  expect(await read(empty)).toMatchObject({ stop_loss: null, take_profit: null, r_value: null });
  expect(Number((await read(target)).take_profit)).toBe(0);
  expect((await jobs()).map(job => job.type)).toEqual(['r_value_backfill']);
  await require('../../src/services/rValueBackfillService').runBatch(user.id);
  expect((await read(target)).r_value).toBe(1);
});
