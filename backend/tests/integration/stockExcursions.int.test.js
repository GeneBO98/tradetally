const { readFileSync } = require('fs');
const path = require('path');
const db = require('../../src/config/database');

const migration = name => readFileSync(path.join(__dirname, '../../migrations', name), 'utf8');
const clear = '944_clear_coarse_yahoo_mae_mfe.sql';

afterAll(() => db.pool.end());

test('upgrades preserve recorded excursions on old, recently edited short-duration trades', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [user] } = await client.query(`
      INSERT INTO users (email, username, password_hash)
      VALUES ('excursions@example.test', 'excursions_test', 'test') RETURNING id`);
    await client.query(`
      INSERT INTO trades (user_id, symbol, broker, instrument_type, side, entry_time, exit_time,
                          entry_price, exit_price, quantity, pnl, trade_date, mae, mfe, updated_at)
      SELECT $1, symbol, broker, 'stock', 'long', '2026-09-01 14:00Z', '2026-09-01 14:30Z',
             100, 101, 10, 10, '2026-09-01', mae, mfe, '2026-12-19 12:00Z'
      FROM (VALUES ('AAPL', 'Manual', 5, 15), ('MSFT', 'IBKR', 0, NULL)) v(symbol, broker, mae, mfe)
    `, [user.id]);
    await client.query(migration('943_enqueue_mae_mfe_backfill.sql'));
    await client.query(migration(clear));
    const snapshot = await client.query(`
      SELECT symbol, mae::float, mfe::float FROM trades WHERE user_id = $1 ORDER BY symbol`, [user.id]);
    expect(snapshot.rows).toEqual([
      { symbol: 'AAPL', mae: 5, mfe: 15 },
      { symbol: 'MSFT', mae: 0, mfe: null }
    ]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('a nightly upgrade requeues only users with still-missing excursions cleared by 944', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // Match the transaction timestamp written by the original UPDATE trigger.
    await client.query(`
      UPDATE migrations SET applied_at = NOW(),
        checksum = '25d66eb5b88dd9338a780dc1a30cabb46e5dd3c52a9fc48b896050259e1e3c32'
      WHERE filename = $1`, [clear]);
    const { rows } = await client.query(`
      INSERT INTO users (email, username, password_hash)
      SELECT name || '@example.test', name, 'test'
      FROM unnest(ARRAY['cleared', 'restored', 'unrelated']) AS name RETURNING id, username`);
    for (const user of rows) {
      await client.query(`
        INSERT INTO trades (user_id, symbol, instrument_type, side, entry_time, exit_time,
                            entry_price, exit_price, quantity, pnl, trade_date, mae, mfe, updated_at)
        SELECT $1, symbol, 'stock', 'long', NOW() - INTERVAL '90 days',
               NOW() - INTERVAL '90 days' + INTERVAL '20 minutes', 100, 101, 10, 10,
               CURRENT_DATE - 90, CASE WHEN $2 = 'restored' THEN 5 END, NULL,
               CASE WHEN $2 = 'unrelated' THEN NOW() - INTERVAL '1 day' ELSE NOW() END
        FROM unnest(ARRAY['AAPL', 'MSFT']) AS symbol`, [user.id, user.username]);
    }
    const recover = migration('947_requeue_cleared_stock_excursions.sql');
    await client.query(recover);
    await client.query(recover);
    const jobs = await client.query(`
      SELECT user_id, data FROM job_queue WHERE type = 'mae_recalc'
        AND status = 'pending' AND user_id = ANY($1::uuid[])`, [rows.map(user => user.id)]);
    const affected = rows.find(user => user.username === 'cleared');
    expect(jobs.rows).toEqual([{ user_id: affected.id, data: { userId: affected.id } }]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
