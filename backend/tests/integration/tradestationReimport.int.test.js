// Daily and overlapping TradeStation files against real Postgres: a fill that
// is already stored must never be added again, whichever file it comes back in.
const request = require('supertest');
const { randomUUID } = require('crypto');

const db = require('../../src/config/database');
const { app } = require('../../src/server');
const { generateToken } = require('../../src/middleware/auth');

const HEADER = 'Account,T/D,S/D,Currency,Type,Side,Symbol,Qty,Price,Exec Time,Comm,SEC,TAF,NSCC,Nasdaq,ECN Remove,ECN Add,Gross Proceeds,Net Proceeds,Clr Broker,Liq,Note';
const fill = (side, qty, price, time, { day = '4/30/26', symbol = 'AAPL', type = 2, account = '12345' } = {}) =>
  `${account},${day},${day},USD,${type},${side},${symbol},${qty},${price},${time},1,0,0,0,0,0,0,0,0,X,1,`;

const users = [];
async function newUser(timezone) {
  const suffix = randomUUID().slice(0, 8);
  const { rows: [user] } = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role, timezone)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user', $3) RETURNING *`,
    [`int-ts-${suffix}@example.com`, `int_ts_${suffix}`, timezone]);
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  users.push(user.id);
  return user;
}

async function upload(user, ...rows) {
  const res = await request(app).post('/api/trades/import')
    .set('Authorization', `Bearer ${generateToken(user)}`)
    .field('broker', 'tradestation')
    .attach('file', Buffer.from([HEADER, ...rows].join('\n')), 'trades.csv');
  expect(res.status).toBe(202);
  for (let i = 0; i < 300; i++) {
    const { rows: [log] } = await db.query('SELECT * FROM import_logs WHERE id = $1', [res.body.importId]);
    if (log.status !== 'processing') {
      expect(log.status).toBe('completed');
      return log;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('import did not finish');
}

async function trades(user) {
  const { rows } = await db.query(
    `SELECT symbol, instrument_type AS type, side, quantity::float AS qty, exit_price::float AS exit, pnl::float AS pnl,
            jsonb_array_length(executions) AS fills
     FROM trades WHERE user_id = $1 ORDER BY entry_time, symbol, instrument_type`, [user.id]);
  return rows;
}

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await db.pool.end();
});

describe.each(['UTC', 'America/New_York', 'Asia/Tokyo'])('TradeStation files for a user in %s', timezone => {
  let user;
  beforeEach(async () => { user = await newUser(timezone); });

  const closed = { side: 'long', qty: 100, exit: 25, pnl: 498, fills: 2 };

  test.each(['4/30/26', '4/28/26'])('closes a position opened on %s, once', async day => {
    const open = fill('B', 100, 20, '7:05:00', { day });
    const close = fill('S', 100, 25, '9:05:00');
    await upload(user, open);
    await upload(user, open);
    expect(await trades(user)).toMatchObject([{ side: 'long', qty: 100, exit: null, fills: 1 }]);
    await upload(user, close);
    expect(await trades(user)).toMatchObject([closed]);
    const again = await upload(user, close);
    expect(again.error_details.diagnostics.duplicateExecutions).toBe(1);
    await upload(user, open, close);
    expect(await trades(user)).toMatchObject([closed]);
  });

  test('a longer export of the same day adds only the new fills', async () => {
    const rows = [fill('B', 100, 20, '9:31:00'), fill('S', 50, 22, '9:40:00'), fill('S', 50, 24, '9:50:00'),
      fill('B', 10, 20, '10:00:00'), fill('S', 10, 21, '10:05:00')];
    await upload(user, ...rows.slice(0, 2));
    await upload(user, ...rows);
    const expected = [{ side: 'long', qty: 100, exit: 23, pnl: 297, fills: 3 }, { side: 'long', qty: 10, exit: 21, pnl: 8, fills: 2 }];
    expect(await trades(user)).toMatchObject(expected);
    await upload(user, ...rows);
    expect(await trades(user)).toMatchObject(expected);
  });

  test('a reversal stored as two trades is recognised', async () => {
    const reversal = fill('S', 150, 25, '9:05:00');
    await upload(user, fill('B', 100, 20, '7:05:00', { day: '4/28/26' }));
    await upload(user, reversal);
    const expected = [{ side: 'long', qty: 100, exit: 25 }, { side: 'short', qty: 50, exit: null }];
    expect(await trades(user)).toMatchObject(expected);
    await upload(user, reversal);
    expect(await trades(user)).toMatchObject(expected);
  });

  // The stored fills and the file disagree about the exit. The file must not
  // turn its own version of that exit into a new trade.
  test.each([
    ['closed by hand without an exit fill', 'executions - 1'],
    ['with an edited exit', `jsonb_set(jsonb_set(executions, '{1,price}', '26'), '{1,datetime}', '"2026-04-30T23:00:00Z"')`],
    ['with an exit moved earlier', `jsonb_set(executions, '{1,datetime}', to_jsonb(entry_time + interval '1 minute'))`]
  ])('a trade %s stays one trade', async (_, executions) => {
    const rows = [fill('B', 100, 20, '9:31:00'), fill('S', 100, 25, '9:40:00')];
    await upload(user, ...rows);
    await db.query(`UPDATE trades SET executions = ${executions} WHERE user_id = $1`, [user.id]);
    await upload(user, ...rows);
    expect(await trades(user)).toMatchObject([{ side: 'long', qty: 100 }]);
  });

  test('repeating a file that closes a position and trades again changes nothing', async () => {
    const day = [fill('S', 100, 25, '9:31:00'), fill('B', 50, 24, '9:40:00'), fill('B', 50, 24.5, '9:41:00'), fill('S', 100, 26, '9:50:00')];
    await upload(user, fill('B', 100, 20, '9:31:00', { day: '4/28/26' }));
    await upload(user, ...day);
    const before = await trades(user);
    expect(before).toMatchObject([{ qty: 100, exit: 25 }, { qty: 100, exit: 26 }]);
    await upload(user, ...day);
    expect(await trades(user)).toEqual(before);
    await upload(user, ...day, fill('SS', 5, 27, '10:00:00'));
    expect(await trades(user)).toMatchObject([...before, { side: 'short', qty: 5, exit: null }]);
  });

  test('options and shares of one ticker stay apart', async () => {
    const option = { symbol: 'AAPL 260619C200', type: 'O' };
    await upload(user, fill('B', 100, 20, '9:31:00', { day: '4/28/26' }), fill('B', 2, 5, '9:32:00', { ...option, day: '4/28/26' }));
    await upload(user, fill('S', 2, 7, '9:33:00', option));
    expect(await trades(user)).toMatchObject([
      { type: 'stock', qty: 100, exit: null, fills: 1 }, { type: 'option', side: 'long', qty: 2, exit: 7, fills: 2 }]);
  });

  test('the same fill in another account is a trade of its own', async () => {
    const trip = account => [fill('B', 10, 20, '9:31:00', { account }), fill('S', 10, 21, '9:32:00', { account })];
    await upload(user, ...trip('111'));
    await upload(user, ...trip('222'));
    expect(await trades(user)).toHaveLength(2);
  });
});
