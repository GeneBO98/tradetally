const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const practice = require('../../src/services/practiceRewards');
const AchievementService = require('../../src/services/achievementService');

let id;
afterAll(async () => {
  if (id) await db.query('DELETE FROM users WHERE id=$1', [id]);
  await db.pool.end();
});

test('simultaneous collections award once, preserve XP and expose earned rows', async () => {
  const suffix = randomUUID().slice(0, 8);
  id = (
    await db.query(
      `INSERT INTO users(email,username,password_hash,timezone)
    VALUES ($1,$2,'test','UTC') RETURNING id`,
      [suffix + '@example.com', 'reward_' + suffix],
    )
  ).rows[0].id;
  const catalog = await AchievementService.getAvailableAchievements(id);
  expect(catalog.find((a) => a.key === 'hidden_reset').name).toBe('Secret badge');
  // An award granted at the former rate must remain worth its original XP.
  await db.query(
    `INSERT INTO user_achievements(user_id,achievement_id,points_awarded)
    SELECT $1,id,500 FROM achievements WHERE key='volume_king_iii'`,
    [id],
  );
  await db.query(
    `INSERT INTO user_gamification_stats(user_id,total_points,experience_points,achievement_count)
    VALUES($1,500,500,1) ON CONFLICT(user_id) DO UPDATE SET experience_points=500,total_points=500`,
    [id],
  );
  await db.query(
    `INSERT INTO diary_entries(user_id,entry_date,content,tags,lessons_learned)
    SELECT $1,(now() AT TIME ZONE 'UTC')::date-i,'Today I kept to my plan and reflected.',
    ARRAY['weekly-review','no-trade'],'Take time to reflect' FROM generate_series(0,35) i`,
    [id],
  );
  await Promise.all([practice.refresh(id), practice.refresh(id)]);
  const result = await practice.refresh(id);
  expect(result.metrics.patience_pays).toBe(35);
  expect(result.quests).toHaveLength(3);
  const rows = await AchievementService.getUserAchievements(id);
  expect(rows.some((a) => a.key === 'dear_diary')).toBe(true);
  expect(rows.some((a) => a.key === 'hidden_reset')).toBe(true);
  expect(rows.find((a) => a.key === 'volume_king_iii').points).toBe(500);
  const xp = rows.reduce((n, a) => n + a.points, 0);
  const stats = await AchievementService.getUserStats(id);
  expect(stats.experience_points).toBe(xp);
  expect(stats.level).toBe(AchievementService.calculateLevelFromXP(xp).level);
  expect(result.months[0].xp).toBe(xp);
  const updated = await AchievementService.getAvailableAchievements(id);
  expect(updated.find((a) => a.key === 'hidden_reset').name).toBe('Quiet Strength');
  expect(updated.find((a) => a.key === 'hidden_reflection').name).toBe('Secret badge');
});

test('a full week pays three quests and exactly one bonus even after retries', async () => {
  const suffix = randomUUID().slice(0, 8);
  const user = (
    await db.query(
      `INSERT INTO users(email,username,password_hash)
    VALUES ($1,$2,'test') RETURNING id`,
      [suffix + '@example.com', 'reward_' + suffix],
    )
  ).rows[0].id;
  try {
    const today = '2026-12-20';
    const diary = Array.from({ length: 7 }, (_, i) => ({
      date: practice.shift(today, i - 6),
      lesson: true,
      tags: ['weekly-review'],
    }));
    const report = () => practice.activity({ today, diary, trades: [], reviews: [], events: [] });
    await Promise.all([practice.collect(user, report()), practice.collect(user, report())]);
    const earned = (await AchievementService.getUserAchievements(user)).filter((a) =>
      a.key.startsWith('quest_'),
    );
    expect(earned).toHaveLength(4);
    expect(earned.filter((a) => a.key.endsWith('_bonus')).map((a) => a.points)).toEqual([100]);
    expect(earned.reduce((n, a) => n + a.points, 0)).toBe(
      100 + report().quests.reduce((n, q) => n + q.xp, 0),
    );
  } finally {
    await db.query('DELETE FROM users WHERE id=$1', [user]);
  }
});

test('two different users collecting the same brand-new weekly quest concurrently both succeed', async () => {
  const s1 = randomUUID().slice(0, 8);
  const s2 = randomUUID().slice(0, 8);
  const u1 = (
    await db.query(`INSERT INTO users(email,username,password_hash) VALUES ($1,$2,'test') RETURNING id`, [
      s1 + '@example.com',
      'race1_' + s1,
    ])
  ).rows[0].id;
  const u2 = (
    await db.query(`INSERT INTO users(email,username,password_hash) VALUES ($1,$2,'test') RETURNING id`, [
      s2 + '@example.com',
      'race2_' + s2,
    ])
  ).rows[0].id;
  // Use a unique future week so the quest catalog rows do not exist yet.
  const today = '2035-07-06';
  const makeReport = () =>
    practice.activity({
      today,
      diary: [{ date: today, lesson: true, tags: ['weekly-review'] }],
      trades: [],
      reviews: [],
      events: [],
    });
  try {
    await Promise.all([practice.collect(u1, makeReport()), practice.collect(u2, makeReport())]);
    const [e1, e2] = await Promise.all([
      AchievementService.getUserAchievements(u1),
      AchievementService.getUserAchievements(u2),
    ]);
    expect(e1.some((a) => a.key.startsWith('quest_2035-07-02_'))).toBe(true);
    expect(e2.some((a) => a.key.startsWith('quest_2035-07-02_'))).toBe(true);
  } finally {
    await db.query('DELETE FROM users WHERE id IN ($1, $2)', [u1, u2]);
    await db.query("DELETE FROM achievements WHERE key LIKE 'quest_2035-07-02_%'");
  }
});
