const { realTradeSql, SAMPLE_DIARY_TITLE, SAMPLE_DIARY_CONTENT_START } = require('../utils/sampleDataSql');
const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');

const day = 86400000;
const shift = (date, n) => new Date(Date.parse(date) + n * day).toISOString().slice(0, 10);
const monday = (date) => shift(date, -((new Date(date).getUTCDay() + 6) % 7));
const distinct = (rows) => new Set(rows.map((r) => r.date)).size;
const local = (column) => `(${column} AT TIME ZONE z.tz)::date::text`;
const tradeDay = (column) => `CASE WHEN (${column} AT TIME ZONE 'UTC')::time = '00:00'
  THEN (${column} AT TIME ZONE 'UTC')::date::text ELSE ${local(column)} END`;

// Keep journal text, account balances and review notes out of the response.
async function readActivity(userId) {
  const query = async (sql, params = []) =>
    (
      await db.query(
        `WITH z AS (
    SELECT COALESCE(NULLIF(timezone,''),'UTC') tz FROM users WHERE id=$1
  ) ${sql}`,
        [userId, ...params],
      )
    ).rows;
  const [[clock], diary, reviews, tradeDays, accountDays, [riskRow], events] = await Promise.all([
    query(`SELECT ${local('now()')} AS today,
      (((date_trunc('week', (now() AT TIME ZONE z.tz)::date) + interval '7 days')::timestamp) AT TIME ZONE z.tz) AS resets_at
      FROM z`),
    query(`SELECT entry_date::text AS date, tags, length(btrim(coalesce(lessons_learned,''), E' \\t\\r\\n')) >= 10 AS lesson
      FROM diary_entries WHERE user_id=$1 AND entry_type='diary'
      AND ('sample' = ANY(tags) AND title = $2 AND content LIKE $3) IS NOT TRUE
      AND length(coalesce(content,'')) >= 20
      AND length(btrim(regexp_replace(content,'<[^>]*>','','g'), E' \\t\\r\\n')) >= 20 ORDER BY entry_date`,
      [SAMPLE_DIARY_TITLE, `${SAMPLE_DIARY_CONTENT_START}%`]),
    query(`SELECT ${local('r.reviewed_at')} AS date, r.followed_plan AS followed,
      length(trim(coalesce(r.review_notes,''))) >= 20 AS notes, t.pnl < 0 AS loss,
      r.playbook_id AS book, p.name AS setup
      FROM trade_playbook_reviews r JOIN trades t ON t.id=r.trade_id AND t.user_id=r.user_id
      JOIN playbooks p ON p.id=r.playbook_id AND p.user_id=r.user_id CROSS JOIN z
      WHERE ${realTradeSql('t')} AND r.user_id=$1 AND r.review_type='adherence' AND t.exit_time <= now()
      AND r.reviewed_at <= now() ORDER BY r.reviewed_at DESC,r.id`),
    query(`, base AS (
        SELECT ${tradeDay('t.entry_time')} AS opened, ${tradeDay('t.exit_time')} AS closed,
          ${fxUsd('pnl', 't')}::float8 AS pnl,
          coalesce(greatest(t.created_at,t.updated_at,t.entry_time) <= s.revenge_analysis_at, false) AS analyzed
        FROM trades t CROSS JOIN z LEFT JOIN user_gamification_stats s ON s.user_id=t.user_id
        WHERE ${realTradeSql('t')} AND t.user_id=$1
      )
      SELECT opened AS date, true AS is_entry, bool_and(analyzed) AS analyzed, NULL::float8 AS pnl
      FROM base WHERE opened IS NOT NULL GROUP BY opened
      UNION ALL
      SELECT closed AS date, false AS is_entry, true AS analyzed, SUM(pnl)::float8 AS pnl
      FROM base WHERE closed IS NOT NULL GROUP BY closed`),
    query(`SELECT a.id AS account, ${tradeDay('t.exit_time')} AS closed,
        a.max_daily_loss::float8 AS cap,
        CASE WHEN bool_or(t.pnl IS NULL) THEN NULL ELSE SUM(${fxUsd('pnl', 't')})::float8 END AS total
      FROM trades t CROSS JOIN z
      JOIN account_rule_profiles a ON a.user_id=t.user_id AND a.account_identifier=t.account_identifier
        AND a.is_active AND a.max_daily_loss>0
      WHERE ${realTradeSql('t')} AND t.user_id=$1 AND t.exit_time IS NOT NULL
        AND ${tradeDay('t.exit_time')} >= a.start_date::text
        AND ${tradeDay('t.exit_time')} < ${local('now()')}
      GROUP BY a.id, a.max_daily_loss, ${tradeDay('t.exit_time')}
      ORDER BY a.id, closed`),
    query(`, ordered AS (
        SELECT (stop_loss IS NOT NULL) AS has_stop,
          row_number() OVER (ORDER BY exit_time, id) AS rn,
          row_number() OVER (PARTITION BY (stop_loss IS NOT NULL) ORDER BY exit_time, id) AS grp_rn
        FROM trades
        WHERE ${realTradeSql()} AND user_id=$1 AND exit_time IS NOT NULL AND exit_time <= now()
      )
      SELECT COALESCE(MAX(run), 0)::int AS risk_first
      FROM (SELECT COUNT(*) AS run FROM ordered WHERE has_stop GROUP BY rn - grp_rn) s`),
    query(
      `SELECT ${tradeDay('trigger_timestamp')} AS date FROM revenge_trading_events CROSS JOIN z WHERE user_id=$1`,
    ),
  ]);
  const today = clock?.today || new Date().toISOString().slice(0, 10);
  const resetsAt = clock?.resets_at ? new Date(clock.resets_at).toISOString() : null;
  return {
    today,
    resetsAt,
    diary: diary.filter((d) => d.date <= today),
    reviews,
    tradeDays,
    accountDays,
    riskFirst: riskRow?.risk_first ?? 0,
    events,
  };
}

function questsForWeek(weekStart, weekEnd, { diary, weekly, reflected, reviews }) {
  const inWindow = (rows) => rows.filter((r) => r.date >= weekStart && r.date <= weekEnd);
  const rotation = Math.floor(Date.parse(weekStart) / day / 7) % 3;
  const pool = [
    ['weekly', 'Tag a diary entry weekly-review', inWindow(weekly).length, 1, 50],
    ['journal', 'Journal on three days', distinct(inWindow(diary)), 3, 75],
    [
      'reviews',
      'Review five closed trades or journal on five days',
      Math.max(inWindow(reviews).length, distinct(inWindow(diary))),
      5,
      100,
    ],
    ['lessons', 'Record lessons of 10+ characters on two diary days', distinct(inWindow(reflected)), 2, 75],
    [
      'notes',
      'Add 20+ character notes to three reviews or record lessons on three diary days',
      Math.max(inWindow(reviews).filter((r) => r.notes).length, distinct(inWindow(reflected))),
      3,
      100,
    ],
  ];
  return [
    [0, 1, 2],
    [3, 0, 4],
    [1, 3, 2],
  ][rotation].map((i) => {
    const [key, name, value, goal, xp] = pool[i];
    return { key: 'quest_' + weekStart + '_' + key, name, value: Math.min(value, goal), goal, xp };
  });
}

function activity(data) {
  const { today, diary, reviews, trades = [], tradeDays, accountDays, riskFirst, events } = data;
  const tagged = (d, key) => d.tags?.some((tag) => tag.toLowerCase().replace(/^#/, '') === key);
  const active = new Set();
  const dailyPnl = new Map();
  if (tradeDays) {
    for (const row of tradeDays) {
      if (!row.date) continue;
      active.add(row.date);
      if (!row.is_entry && typeof row.pnl === 'number') {
        dailyPnl.set(row.date, (dailyPnl.get(row.date) || 0) + row.pnl);
      }
    }
  } else {
    for (const t of trades) {
      if (t.opened) active.add(t.opened);
      if (t.closed) {
        active.add(t.closed);
        if (typeof t.pnl === 'number') {
          dailyPnl.set(t.closed, (dailyPnl.get(t.closed) || 0) + t.pnl);
        }
      }
    }
  }
  const quiet = diary.filter((d) => d.date < today && tagged(d, 'no-trade') && !active.has(d.date));
  const weekly = diary.filter((d) => tagged(d, 'weekly-review'));
  const reflected = diary.filter((d) => d.lesson);
  const reviewDates = new Set(reviews.map((r) => r.date));
  const last = reviews.slice(0, 100);
  const followedLast = last.filter((r) => r.followed).length;
  const discipline =
    last.length >= 100 && followedLast >= 95
      ? 100
      : followedLast === 0
        ? 0
        : Math.min(last.length, followedLast);
  let computedRiskFirst = riskFirst ?? 0;
  if (riskFirst == null) {
    let run = 0;
    for (const t of trades) {
      if (!t.closed) continue;
      run = t.hasStop ? run + 1 : 0;
      computedRiskFirst = Math.max(computedRiskFirst, run);
    }
  }
  const losingDays = new Set();
  for (const [date, pnl] of dailyPnl) {
    if (pnl < 0) losingDays.add(date);
  }
  const chronologicalReviews = [...reviews].reverse();
  let bounceBack = 0;
  for (const d of reflected) {
    if (!losingDays.has(d.date)) continue;
    const nextReview = chronologicalReviews.find((r) => r.date > d.date);
    if (nextReview?.followed) {
      bounceBack = 1;
      break;
    }
  }
  const metrics = {
    dear_diary: diary.length,
    patience_pays: distinct(quiet),
    capital_protector: 0,
    self_aware: reviews.filter((r) => r.loss && r.notes).length,
    student_game: new Set(weekly.map((d) => monday(d.date))).size,
    process_profit: reviews.filter((r) => r.loss && r.followed).length,
    consistency_key: 0,
    ice_cold: 0,
    know_edge: 0,
    discipline_100: discipline,
    hidden_reflection: Number(reflected.some((d) => reviewDates.has(d.date))),
    hidden_reset: Number(quiet.some((d) => d.lesson)),
    risk_first: computedRiskFirst,
    bounce_back: bounceBack,
    all_four_seasons: 0,
  };
  const books = new Map();
  for (const r of reviews) {
    books.set(r.book, (books.get(r.book) || 0) + 1);
    metrics.know_edge = Math.max(metrics.know_edge, books.get(r.book));
  }
  const seasons = new Map();
  let previous,
    streak = 0;
  for (const date of new Set(diary.map((d) => d.date))) {
    const month = Number(date.slice(5, 7));
    const key = 'season_' + ['winter', 'spring', 'summer', 'fall'][Math.floor((month % 12) / 3)];
    const season = key + (Number(date.slice(0, 4)) + Number(month === 12));
    seasons.set(season, (seasons.get(season) || 0) + 1);
    metrics[key] = Math.max(metrics[key] || 0, seasons.get(season));
    const weekday = new Date(date).getUTCDay();
    if (!weekday || weekday === 6) continue;
    streak = previous === shift(date, weekday === 1 ? -3 : -1) ? streak + 1 : 1;
    metrics.consistency_key = Math.max(metrics.consistency_key, streak);
    previous = date;
  }
  metrics.all_four_seasons = ['season_winter', 'season_spring', 'season_summer', 'season_fall'].filter(
    (k) => (metrics[k] || 0) >= 10,
  ).length;
  const accounts = new Map();
  const blocked = new Set(events.map((e) => e.date));
  const entryDates = new Set();
  if (tradeDays) {
    for (const row of tradeDays) {
      if (!row.is_entry || !row.date) continue;
      if (!row.analyzed) blocked.add(row.date);
      if (row.date < today) entryDates.add(row.date);
    }
    for (const row of accountDays || []) {
      if (!row.account || !row.closed || row.closed >= today) continue;
      if (!accounts.has(row.account)) accounts.set(row.account, new Map());
      accounts.get(row.account).set(row.closed, { total: row.total ?? NaN, cap: row.cap });
    }
  } else {
    for (const t of trades) {
      if (!t.analyzed) blocked.add(t.opened);
      if (t.opened && t.opened < today) entryDates.add(t.opened);
      if (!t.account || !t.closed || t.closed >= today || t.closed < t.since) continue;
      if (!accounts.has(t.account)) accounts.set(t.account, new Map());
      const days = accounts.get(t.account);
      const total = (days.get(t.closed)?.total ?? 0) + (t.pnl ?? NaN);
      days.set(t.closed, { total, cap: t.cap });
    }
  }
  for (const days of accounts.values()) {
    let run = 0;
    for (const date of [...days.keys()].sort()) {
      const { total, cap } = days.get(date);
      run = Math.round(total * 100) >= -Math.round(cap * 100) ? run + 1 : 0;
      metrics.capital_protector = Math.max(metrics.capital_protector, run);
    }
  }
  let clean = 0;
  for (const date of [...entryDates].sort()) {
    clean = blocked.has(date) ? 0 : clean + 1;
    metrics.ice_cold = Math.max(metrics.ice_cold, clean);
  }
  const week = monday(today);
  const previousWeek = shift(week, -7);
  const questContext = { diary, weekly, reflected, reviews };
  const quests = questsForWeek(week, today, questContext);
  const previousQuests = questsForWeek(previousWeek, shift(week, -1), questContext);
  return { week, previousWeek, metrics, quests, previousQuests };
}

function recap(data, month) {
  const inMonth = (rows) => rows.filter((r) => r.date.startsWith(month));
  const reviews = inMonth(data.reviews),
    awards = inMonth(data.awards);
  const counts = new Map();
  for (const r of reviews) counts.set(r.setup, (counts.get(r.setup) || 0) + 1);
  const days = distinct(inMonth(data.diary));
  const earlier = data.diary.filter((d) => d.date.slice(0, 7) < month);
  const prior = new Map();
  for (const date of new Set(earlier.map((d) => d.date))) {
    const key = date.slice(0, 7);
    prior.set(key, (prior.get(key) || 0) + 1);
  }
  return {
    month,
    days,
    reviews: reviews.length,
    followed: reviews.filter((r) => r.followed).length,
    setup: [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
    badges: awards.map((a) => a.name),
    xp: awards.reduce((n, a) => n + a.xp, 0),
    record: prior.size > 0 && days > Math.max(...prior.values()),
    change: days - (prior.get(shift(month + '-01', -1).slice(0, 7)) || 0),
  };
}

// Weekly awards use the existing XP ledger. Inactive catalog rows keep past
// weeks out of the unlock list and still participate in stats rebuilds.
// Also evaluates the immediately preceding week as a grace window so completed
// Sunday work isn't lost if Achievements is opened on Monday.
async function collect(userId, { week, previousWeek, metrics, quests, previousQuests = [] }) {
  const AchievementService = require('./achievementService');
  const prevWeek = previousWeek || shift(week, -7);
  await db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [String(userId)]);
    const paid = new Set(
      (
        await client.query(
          `SELECT key FROM achievements a JOIN user_achievements ua
      ON ua.achievement_id=a.id WHERE ua.user_id=$1 AND ua.earned_at IS NOT NULL
      AND (key LIKE $2 OR key LIKE $3 OR a.criteria->>'type'='practice')`,
          [userId, 'quest_' + week + '_%', 'quest_' + prevWeek + '_%'],
        )
      ).rows.map((a) => a.key),
    );
    const bonus = { key: 'quest_' + week + '_bonus', name: 'Weekly sweep', xp: 100, goal: 3, value: 0, weekLabel: week };
    const prevBonus = {
      key: 'quest_' + prevWeek + '_bonus',
      name: 'Weekly sweep',
      xp: 100,
      goal: 3,
      value: 0,
      weekLabel: prevWeek,
    };
    const currentItems = quests.map((q) => {
      q.weekLabel = week;
      return q;
    });
    const prevItems = previousQuests.map((q) => {
      q.weekLabel = prevWeek;
      return q;
    });
    const candidates = (
      await client.query(`SELECT id,key,name,points AS xp,max_progress AS goal
      FROM achievements WHERE is_active AND criteria->>'type'='practice' ORDER BY key`)
    ).rows;
    let points = 0,
      count = 0;
    const allItems = [
      ...(prevItems.length ? [...prevItems, prevBonus] : []),
      ...currentItems,
      bonus,
      ...candidates,
    ];
    for (const item of allItems) {
      if (item === bonus) bonus.value = quests.filter((q) => q.paid).length;
      if (item === prevBonus) prevBonus.value = previousQuests.filter((q) => q.paid).length;
      if (paid.has(item.key)) {
        item.value = item.goal;
        item.paid = true;
        continue;
      }
      if ((item.value ?? metrics[item.key] ?? 0) < item.goal) continue;
      let id = item.id;
      if (!id) {
        // Two separate statements are required under PostgreSQL READ COMMITTED:
        // a single CTE shares one snapshot, so a concurrent insert by another
        // user can conflict and still be invisible to a UNION ALL SELECT.
        const inserted = await client.query(
          `INSERT INTO achievements(key,name,description,category,difficulty,points,criteria,is_active)
          VALUES ($1,$2,$3,'learning','silver',$4,'{"type":"weekly_quest"}',false)
          ON CONFLICT(key) DO NOTHING RETURNING id`,
          [item.key, item.name, 'Week of ' + (item.weekLabel || week), item.xp],
        );
        id = inserted.rows[0]?.id;
        if (!id) {
          id = (await client.query('SELECT id FROM achievements WHERE key=$1', [item.key])).rows[0].id;
        }
      }
      const result = await client.query(
        `INSERT INTO user_achievements(user_id,achievement_id,earned_at,points_awarded)
        VALUES ($1,$2,now(),$3) ON CONFLICT(user_id,achievement_id) DO NOTHING RETURNING id`,
        [userId, id, item.xp],
      );
      item.paid = true;
      if (result.rowCount) {
        points += item.xp;
        count++;
      }
    }
    if (points) {
      const xp = (
        await client.query(
          `INSERT INTO user_gamification_stats(user_id,total_points,experience_points,achievement_count,last_achievement_date)
          VALUES($1,$2,$2,$3,now()) ON CONFLICT(user_id) DO UPDATE SET
          total_points=user_gamification_stats.total_points+$2,experience_points=user_gamification_stats.experience_points+$2,
          achievement_count=user_gamification_stats.achievement_count+$3,last_achievement_date=now(),updated_at=now()
          RETURNING experience_points`,
          [userId, points, count],
        )
      ).rows[0].experience_points;
      await client.query('UPDATE user_gamification_stats SET level=$2 WHERE user_id=$1', [
        userId,
        AchievementService.calculateLevelFromXP(xp).level,
      ]);
    }
  });
}

function recentMonths(data, count = 12) {
  const months = [];
  let cursor = data.today.slice(0, 7);
  for (let i = 0; i < count; i++) {
    const summary = recap(data, cursor);
    const hasActivity = summary.days > 0 || summary.reviews > 0 || summary.badges.length > 0 || summary.xp > 0;
    if (i < 2 || hasActivity) {
      months.push(summary);
    }
    cursor = shift(cursor + '-01', -1).slice(0, 7);
  }
  return months;
}

async function refresh(userId) {
  const data = await readActivity(userId);
  const { week, previousWeek, metrics, quests, previousQuests } = activity(data);
  await collect(userId, { week, previousWeek, metrics, quests, previousQuests });
  data.awards = (
    await db.query(
      `SELECT (ua.earned_at AT TIME ZONE coalesce(nullif(u.timezone,''),'UTC'))::date::text AS date,
      a.name,coalesce(ua.points_awarded,a.points) AS xp FROM user_achievements ua JOIN users u ON u.id=ua.user_id
      JOIN achievements a ON a.id=ua.achievement_id
      WHERE ua.user_id=$1 AND ua.earned_at IS NOT NULL AND ua.earned_at >= now() - interval '370 days'
      ORDER BY ua.earned_at DESC`,
      [userId],
    )
  ).rows;
  return {
    week,
    resetsAt: data.resetsAt || null,
    metrics,
    quests: quests.map(({ weekLabel: _unused, ...q }) => ({ ...q, paid: !!q.paid })),
    months: recentMonths(data, 12),
  };
}
module.exports = { activity, readActivity, recap, recentMonths, shift, refresh, collect };
