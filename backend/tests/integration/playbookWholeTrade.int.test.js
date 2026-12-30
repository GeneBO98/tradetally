// Real-Postgres check that a playbook review on one leg of a multi-leg trade
// stands for the whole trade when whole-trade grouping is on, and that nothing
// changes for users who keep per-leg analytics.
const { randomUUID } = require('crypto');

const { legacy_playbook_spread } = require('../../../tests/fixtures/trading-calculation-contracts.json');
const db = require('../../src/config/database');
const Playbook = require('../../src/models/Playbook');
const TradeQueries = require('../../src/services/tradeQueries');
const settingsCache = require('../../src/services/settingsCache');

let user;
let playbook;

async function setGrouping(enabled) {
  await db.query('UPDATE user_settings SET analytics_position_grouping = $2 WHERE user_id = $1', [user.id, enabled]);
  settingsCache.invalidate(user.id);
}

beforeEach(async () => {
  const suffix = randomUUID().slice(0, 8);
  ({ rows: [user] } = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user') RETURNING *`,
    [`int-playbook-${suffix}@example.com`, `int_playbook_${suffix}`]
  ));
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  await setGrouping(true);
  ({ rows: [playbook] } = await db.query(
    "INSERT INTO playbooks (user_id, name) VALUES ($1, 'Spreads') RETURNING id", [user.id]
  ));
});
afterEach(async () => { await db.query('DELETE FROM users WHERE id = $1', [user.id]); });
afterAll(async () => { await db.pool.end(); });

// Inserts one position; pnl null leaves that leg open. Returns the leg ids.
async function insertSpread(symbol, pnls, account = 'A') {
  const { rows: [group] } = await db.query(
    `INSERT INTO trade_position_groups (user_id, account_identifier, underlying_symbol, leg_count)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [user.id, account, symbol, pnls.length]
  );
  const ids = [];
  for (const [index, pnl] of pnls.entries()) {
    const { rows: [trade] } = await db.query(
      `INSERT INTO trades (user_id, symbol, underlying_symbol, instrument_type, option_type, strike_price,
         expiration_date, contract_size, side, quantity, entry_price, entry_time, trade_date,
         exit_price, exit_time, pnl, account_identifier, position_group_id)
       VALUES ($1, $2, $2, 'option', 'put', $3, '2026-03-20', 100, $4, 1, 2, '2026-03-02T15:00:00Z', '2026-03-02',
         CASE WHEN $5::numeric IS NOT NULL THEN 1 END,
         CASE WHEN $5::numeric IS NOT NULL THEN '2026-03-03T15:00:00Z'::timestamptz END,
         $5, $6, $7)
       RETURNING id`,
      [user.id, symbol, 100 + index * 5, index % 2 ? 'long' : 'short', pnl, account, group.id]
    );
    ids.push(trade.id);
  }
  return ids;
}

async function review(tradeId, score, { followed = true, minutesAgo = 0 } = {}) {
  await db.query(
    `INSERT INTO trade_playbook_reviews
       (user_id, trade_id, playbook_id, adherence_score, checklist_score, review_type, followed_plan, reviewed_at)
     VALUES ($1, $2, $3, $4, $4, 'adherence', $5, now() - $6 * interval '1 minute')`,
    [user.id, tradeId, playbook.id, score, followed, minutesAgo]
  );
}

const listIds = async playbook_review =>
  (await TradeQueries.findByUser(user.id, { playbook_review })).map(trade => trade.id).sort();

test('one reviewed leg reports the P&L of the whole position', async () => {
  // Leg P&L alone would say one win of 600 and one loss of 2000.
  const winner = await insertSpread('AAA', [300, 600]);
  const loser = await insertSpread('BBB', [1500, -2000]);
  await review(winner[1], 60);
  await review(loser[1], 80, { followed: false });

  const { overview, playbooks: [stats], recentTrades } = await Playbook.getAnalytics(user.id);
  expect(stats).toMatchObject({ reviewed_trade_count: 2, followed_count: 1, broken_count: 1 });
  for (const [key, value] of Object.entries({
    adherence_average: 70, avg_pnl: 200, win_rate: 50, profit_factor: 1.8, followed_avg_pnl: 900, broken_avg_pnl: -500
  })) expect(Number(stats[key])).toBe(value);
  expect(overview).toMatchObject({ reviewed_trade_count: 2, followed_trade_count: 1, broken_trade_count: 1 });
  expect(Object.fromEntries(recentTrades.map(row => [row.symbol, Number(row.pnl)]))).toEqual({ AAA: 900, BBB: -500 });
});

test('several reviewed legs count once, using the newest review', async () => {
  const [first, second] = await insertSpread('AAA', [300, 600]);
  await review(first, 40, { followed: false, minutesAgo: 10 });
  await review(second, 90);

  const { overview, playbooks: [stats], recentTrades } = await Playbook.getAnalytics(user.id);
  expect(stats).toMatchObject({ reviewed_trade_count: 1, followed_count: 1, broken_count: 0 });
  expect([stats.adherence_average, stats.avg_pnl].map(Number)).toEqual([90, 900]);
  expect(overview).toMatchObject({ reviewed_trade_count: 1, followed_trade_count: 1, broken_trade_count: 0 });
  expect(recentTrades).toHaveLength(1);
});

test('a position with an open leg keeps its score but has no P&L yet', async () => {
  const [closed] = await insertSpread('AAA', [50, null]);
  await review(closed, 100);

  const { overview, playbooks: [stats], recentTrades } = await Playbook.getAnalytics(user.id);
  expect(stats.reviewed_trade_count).toBe(0);
  expect(Number(stats.adherence_average)).toBe(100);
  expect(overview.reviewed_trade_count).toBe(1);
  expect(recentTrades[0].pnl).toBeNull();
});

test('the account filter still selects positions', async () => {
  const [a] = await insertSpread('AAA', [300, 600], 'A');
  const [b] = await insertSpread('BBB', [10, 20], 'B');
  await review(a, 50);
  await review(b, 100);
  const { overview, playbooks: [stats] } = await Playbook.getAnalytics(user.id, ['B']);
  expect(overview.reviewed_trade_count).toBe(1);
  expect(Number(stats.avg_pnl)).toBe(30);
});

test('the trade list column and filter cover every leg of a reviewed position', async () => {
  const reviewed = await insertSpread('AAA', [300, 600]);
  const unreviewed = await insertSpread('BBB', [10, 20]);
  await review(reviewed[0], 60, { minutesAgo: 10 });

  expect(await listIds('reviewed')).toEqual([...reviewed].sort());
  expect(await listIds('unreviewed')).toEqual([...unreviewed].sort());
  const scores = async () => Object.fromEntries(
    (await Playbook.getTradeReviewSummaries(user.id, [...reviewed, ...unreviewed]))
      .map(row => [row.trade_id, Number(row.adherence_score)])
  );
  expect(await scores()).toEqual({ [reviewed[0]]: 60, [reviewed[1]]: 60 });

  // A leg's own review wins over a sibling's.
  await review(reviewed[1], 90);
  expect(await scores()).toEqual({ [reviewed[0]]: 60, [reviewed[1]]: 90 });
});

test('legacy legs share a review only within the same analytics position', async () => {
  const { symbol, leg_pnls, position_pnl, adherence_score } = legacy_playbook_spread;
  const legs = await insertSpread(symbol, leg_pnls);
  const other_account = await insertSpread(symbol, [10, 20], 'B');
  const [ordered, later] = await insertSpread(symbol, [30, 40]);
  await db.query('UPDATE trades SET position_group_id = NULL WHERE user_id = $1', [user.id]);
  await db.query('UPDATE trades SET executions = $1 WHERE id = $2', [
    JSON.stringify([{ brokerage_order_id: 'separate-order' }]), ordered
  ]);
  await db.query("UPDATE trades SET entry_time = entry_time + interval '1 second' WHERE id = $1", [later]);
  await review(legs[0], adherence_score);

  const { playbooks: [stats] } = await Playbook.getAnalytics(user.id);
  expect(Number(stats.avg_pnl)).toBe(position_pnl);
  const unrelated = [...other_account, ordered, later];
  expect(await listIds('reviewed')).toEqual([...legs].sort());
  expect(await listIds('unreviewed')).toEqual([...unrelated].sort());
  const summaries = await Playbook.getTradeReviewSummaries(user.id, [legs[1], ...unrelated]);
  expect(summaries.map(row => [row.trade_id, Number(row.adherence_score)])).toEqual([[legs[1], adherence_score]]);

  await setGrouping(false);
  expect(await listIds('reviewed')).toEqual([legs[0]]);
  expect(await Playbook.getTradeReviewSummaries(user.id, [legs[1]])).toEqual([]);
});

test('per-leg analytics are unchanged when grouping is off', async () => {
  await setGrouping(false);
  const [first, second] = await insertSpread('AAA', [300, -100]);
  await review(first, 60);

  let { overview, playbooks: [stats] } = await Playbook.getAnalytics(user.id);
  expect(overview.reviewed_trade_count).toBe(1);
  expect(Number(stats.avg_pnl)).toBe(300);
  expect(await listIds('reviewed')).toEqual([first]);
  expect(await listIds('unreviewed')).toEqual([second]);
  expect(await Playbook.getTradeReviewSummaries(user.id, [first, second])).toHaveLength(1);

  await review(second, 80);
  ({ overview, playbooks: [stats] } = await Playbook.getAnalytics(user.id));
  expect(overview.reviewed_trade_count).toBe(2);
  expect([stats.adherence_average, stats.avg_pnl].map(Number)).toEqual([70, 100]);
});
