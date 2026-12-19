const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../../src/config/database');

const migration = fs.readFileSync(path.join(__dirname, '../../migrations/946_personality_peer_comparison_daily.sql'), 'utf8');
afterAll(async () => { await db.pool.end(); });

test.each([false, true])('daily peer index upgrades safely with duplicates = %s', async duplicates => {
  await db.withTransaction(async client => {
    // Shadow the live table on this connection without inheriting its indexes.
    await client.query(`CREATE TEMP TABLE personality_peer_comparison
      (LIKE personality_peer_comparison) ON COMMIT DROP`);
    await client.query(`INSERT INTO personality_peer_comparison
      (id, user_id, personality_type, comparison_date, created_at) VALUES
      (1, $1, 'swing', CURRENT_DATE, '2026-01-03'),
      (2, $1, 'swing', CURRENT_DATE - 1, '2026-01-02'),
      (3, $1, 'other', CURRENT_DATE, '2026-01-03'),
      (4, $2, 'swing', CURRENT_DATE, '2026-01-03')`, [randomUUID(), randomUUID()]);
    if (duplicates) {
      await client.query(`INSERT INTO personality_peer_comparison
        (id, user_id, personality_type, comparison_date, created_at)
        SELECT n, user_id, personality_type, comparison_date, stamp
        FROM personality_peer_comparison CROSS JOIN (VALUES
          (5, '2026-01-03'::timestamp), (6, '2026-01-01'), (7, NULL)) AS extra(n, stamp)
        WHERE id = 1`);
    }
    await client.query(migration);
    await client.query(migration);
    const { rows } = await client.query('SELECT id FROM personality_peer_comparison ORDER BY id');
    expect(rows.map(row => row.id)).toEqual(duplicates ? [2, 3, 4, 5] : [1, 2, 3, 4]);
    const result = await client.query(`INSERT INTO personality_peer_comparison
      (id, user_id, personality_type, comparison_date)
      SELECT 99, user_id, personality_type, comparison_date FROM personality_peer_comparison WHERE id = 2
      ON CONFLICT (user_id, personality_type, comparison_date) DO UPDATE SET peer_group_size = 12
      RETURNING id, peer_group_size`);
    expect(result.rows).toEqual([{ id: 2, peer_group_size: 12 }]);
  });
});
