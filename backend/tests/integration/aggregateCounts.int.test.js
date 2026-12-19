const { randomUUID } = require('crypto');

const db = require('../../src/config/database');

async function createTestUser() {
  const suffix = randomUUID().slice(0, 8);
  const result = await db.query(
    `INSERT INTO users (email, username, password_hash, is_verified, is_active, admin_approved, role)
     VALUES ($1, $2, 'integration-test-hash', true, true, true, 'user')
     RETURNING *`,
    [`int-analytics-${suffix}@example.com`, `int_metrics_${suffix}`]
  );
  const user = result.rows[0];
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
  return user;
}

let user;
beforeEach(async () => { user = await createTestUser(); });
afterEach(async () => { await db.query('DELETE FROM users WHERE id = $1', [user.id]); });
afterAll(async () => { await db.pool.end(); });

const User = require('../../src/models/User');
const Tier = require('../../src/services/tierService');
const trades = require('../../src/controllers/trade.controller');
const jobs = require('../../src/utils/jobQueue');
const scheduler = require('../../src/services/gamificationScheduler');

afterEach(() => jest.restoreAllMocks());

async function request(handler, options = {}, status = 200) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await handler({ user, query: {}, ...options }, res, error => { throw error; });
  expect(res.status.mock.calls[0]?.[0] ?? 200).toBe(status);
  expect(res.json).toHaveBeenCalledTimes(1);
  return res.json.mock.calls[0][0];
}

test('admin counts separate active users from registered users and filter before pagination', async () => {
  const active = await User.getUserCount();
  const admins = await User.getAdminCount();
  const owners = await User.getOwnerCount();
  expect((await Tier.getTierStats()).total).toBe(active);
  const filtered = await User.getAllUsers(1, 0, { search: user.email });
  expect(filtered.total).toBe(1);
  expect(filtered.users[0]).toMatchObject({ id: user.id, trade_count: 0, trades_imported_count: 0 });
  await db.query("UPDATE users SET role='admin' WHERE id=$1", [user.id]);
  expect(await User.getActiveAdminCount()).toBe(admins + 1);
  await db.query("UPDATE users SET is_active=false WHERE id=$1", [user.id]);
  expect(await User.getAdminCount()).toBe(admins);
  expect(Number((await User.getUserStatistics()).active_users)).toBe(active - 1);
  expect(await User.getOwnerCount()).toBe(owners);
});

test('admin health counts the applied migrations', async () => {
  const route = require('../../src/routes/admin.routes').stack.find(layer => layer.route?.path === '/database/health');
  const health = await request(route.route.stack.at(-1).handle);
  expect(Number(health.migrationsRun)).toBe((await db.query('SELECT * FROM migrations')).rowCount);
});

test('previous trial history is counted even if the override has expired', async () => {
  await db.query("INSERT INTO tier_overrides(user_id,tier,reason,expires_at) VALUES ($1,'pro','Free trial',now()-interval '1 day')", [user.id]);
  const result = await request(require('../../src/controllers/billing.controller').startTrial, {}, 400);
  expect(result.error).toBe('trial_already_used');
});

test('journal pagination, bias, adherence and usage share the same two entries', async () => {
  const Diary = require('../../src/models/Diary');
  await db.query(`INSERT INTO diary_entries(user_id,entry_date,market_bias,followed_plan) VALUES
    ($1,current_date,'bullish',true),($1,current_date-1,'neutral',false)`, [user.id]);
  expect((await Diary.findByUser(user.id, { limit: 1 })).total).toBe(2);
  expect(await Diary.getStats(user.id)).toMatchObject({ total_entries: 2, bullish_days: 1, neutral_days: 1, plan_followed: 1, plan_not_followed: 1 });
  await db.query("INSERT INTO diary_templates(user_id,name) VALUES ($1,'A'),($1,'B')", [user.id]);
  const templates = await require('../../src/models/DiaryTemplate').findByUser(user.id, { limit: 1 });
  expect(templates.templates).toHaveLength(1);
  expect(templates.total).toBeGreaterThanOrEqual(2);
  expect((await Tier.getUserUsageStats(user.id)).journalEntries.current).toBe(2);
});

test('watchlists count unique items even when multiple price alerts apply', async () => {
  const { rows: [list] } = await db.query("INSERT INTO watchlists(user_id,name) VALUES ($1,'counts') RETURNING id", [user.id]);
  await db.query("INSERT INTO watchlist_items(watchlist_id,symbol) VALUES ($1,'ABC')", [list.id]);
  await db.query(`INSERT INTO price_alerts(user_id,symbol,alert_type,target_price,is_active,browser_enabled)
    VALUES ($1,'ABC','above',20,true,true), ($1,'ABC','below',5,true,true), ($1,'ABC','below',4,false,true)`, [user.id]);
  const { data } = await request(require('../../src/controllers/watchlist.controller').getUserWatchlists);
  expect(data.find(item => item.id === list.id)).toMatchObject({ item_count: '1', alert_count: '2' });
  expect((await Tier.getUserUsageStats(user.id)).priceAlerts.current).toBe(2);
});

test('only unexpired, unrevoked tokens count as active across device views', async () => {
  const devices = require('../../src/services/device.service');
  const tokens = require('../../src/services/refreshToken.service');
  const before = await tokens.getTokenStats();
  const stats = await devices.getDeviceStats();
  const { rows: [device] } = await db.query("INSERT INTO devices(user_id,device_name,device_type) VALUES ($1,'Phone','ios') RETURNING id", [user.id]);
  await db.query(`INSERT INTO refresh_tokens(user_id,device_id,token_hash,family_id,expires_at,revoked_at)
    SELECT $1,$2,gen_random_uuid()::text,gen_random_uuid(),now()+n*interval '1 day',CASE WHEN n=2 THEN now() END
    FROM unnest(ARRAY[-1,1,2]) AS n`, [user.id, device.id]);
  expect(Number((await devices.getDeviceStats()).ios_devices)).toBe(Number(stats.ios_devices) + 1);
  expect(await devices.getUserDeviceCount(user.id)).toBe(1);
  expect((await devices.getUserDevices(user.id))[0].activeTokens).toBe(1);
  expect((await devices.getDevice(device.id, user.id)).activeTokens).toBe(1);
  expect(Number((await tokens.getTokenStats()).active_tokens)).toBe(Number(before.active_tokens) + 1);
});

test('empty webhook, delivery and mention lists have zero results', async () => {
  const Webhooks = require('../../src/models/WebhookSubscription');
  expect(await Webhooks.listByUserId(user.id)).toEqual({ total: 0, rows: [] });
  expect(await Webhooks.listDeliveriesForWebhook(user.id, randomUUID())).toEqual({ total: 0, rows: [] });
  expect(await require('../../src/services/webMentionService').listRules(user.id)).toEqual([]);
});

test('search favorites collapse multiple searches and toggle the symbol as a group', async () => {
  const investments = require('../../src/controllers/investments.controller');
  await db.query(`INSERT INTO screener_searches(user_id,symbol,company_name,is_favorite,searched_at)
    VALUES ($1,'ABC','Company',true,now()-interval '1 day'),($1,'ABC',null,false,now()),($1,'DEF',null,false,now())`, [user.id]);
  const options = { query: { favorites: 'true' } };
  expect(await request(investments.getSearchHistory, options)).toEqual([expect.objectContaining({ symbol: 'ABC', companyName: 'Company', isFavorite: true })]);
  await request(investments.toggleFavorite, { body: { symbol: 'abc' } });
  expect(await request(investments.getSearchHistory, options)).toEqual([]);
});

test('read notifications are excluded from the combined unread count', async () => {
  await db.query("INSERT INTO notifications(user_id,type,data,read) VALUES ($1,'test','{}',true),($1,'test','{}',false)", [user.id]);
  expect((await request(require('../../src/controllers/notifications.controller').getUnreadCount)).unread_count).toBe(1);
});

test('cache counts reconcile both globally and for one user, including expired data', async () => {
  const analytics = require('../../src/services/analyticsCache');
  await db.query(`INSERT INTO analytics_cache(user_id,cache_key,data,expires_at)
    VALUES ($1,$2,'{}',now()-interval '1 hour'),($1,$3,'{}',now()+interval '1 hour')`, [user.id, randomUUID(), randomUUID()]);
  expect(await analytics.getStats(user.id)).toMatchObject({ total_entries: '2', active_entries: '1', expired_entries: '1' });
  for (const stats of [
    await analytics.getStats(),
    await require('../../src/services/enrichmentCacheService').getCacheStats(),
    await require('../../src/services/globalEnrichmentCacheService').getCacheStats()
  ]) {
    expect(Number(stats.active_entries) + Number(stats.expired_entries)).toBe(Number(stats.total_entries));
  }
});

test('completed trades and checked news exclude open positions and include zero exits', async () => {
  const news = require('../../src/services/newsEnrichmentService');
  await db.query(`INSERT INTO trades(user_id,symbol,side,exit_price,exit_time,has_news,news_checked_at)
    VALUES ($1,'ABC','long',0,now(),true,now()),($1,'ABC','long',12,now(),false,null),
      ($1,'DEF','long',null,null,false,null)`, [user.id]);
  expect((await news.getStats(user.id)).trades).toEqual({
    total_completed_trades: '2', trades_with_news: '1', trades_checked: '1', symbols_traded: '1'
  });
  const { cache } = await news.getStats(user.id, true);
  expect(Number(cache.entries_with_news)).toBeLessThanOrEqual(Number(cache.cached_entries));
  const symbols = await require('../../src/utils/symbolCategories').getStats();
  expect(Number(symbols.categorized_symbols) + Number(symbols.uncategorized_symbols)).toBe(Number(symbols.total_symbols));
});

test('trade counts deduplicate repeated tags and distinguish CUSIPs from occurrences', async () => {
  const cusips = require('../../src/controllers/cusipMappings.controller');
  const symbol = randomUUID().slice(0, 8).toUpperCase() + '1';
  await db.query("INSERT INTO tags(user_id,name) VALUES ($1,'setup')", [user.id]);
  await db.query(`INSERT INTO trades(user_id,symbol,side,tags,enrichment_status)
    VALUES ($1,$2,'long','{setup,setup}','pending'),($1,$2,'short','{setup}','completed')`, [user.id, symbol]);
  expect((await request(cusips.getUnmappedCusips)).data[0]).toMatchObject({ cusip: symbol, trade_count: '2' });
  expect((await request(cusips.getCusipMappingsForReview)).data).toEqual([]);
  expect((await request(trades.getEnrichmentStatus)).data).toMatchObject({ unresolvedCusips: 1, totalTrades: 2, completionPercentage: 50 });
  expect((await request(require('../../src/controllers/tags.controller').getAllTags)).tags[0].count).toBe(2);
});

test('news-only, quality-only and overlapping trades contribute once each to the total', async () => {
  jest.spyOn(jobs, 'addJob').mockResolvedValue(1);
  const users = require('../../src/controllers/user.controller');
  expect((await request(users.enrichTrades)).tradesQueued).toBe(0);
  await db.query(`INSERT INTO trades(user_id,symbol,side,instrument_type,has_news,news_checked_at,contract_month,contract_year,underlying_asset)
    VALUES ($1,'ES','long','future',false,null,'Z',2026,'ES'),($1,'ABC','long','stock',true,now(),null,null,null),
      ($1,'DEF','long','stock',false,null,null,null,null)`, [user.id]);
  expect(await request(users.enrichTrades)).toMatchObject({ tradesQueued: 3, newsTradesQueued: 2, qualityTradesQueued: 2 });
  expect(jobs.addJob).toHaveBeenCalledTimes(2);
});

test('pending jobs prevent completion and queue totals reflect duration and status', async () => {
  const { rows: [trade] } = await db.query("INSERT INTO trades(user_id,symbol,side,enrichment_status) VALUES ($1,'ABC','long','pending') RETURNING id", [user.id]);
  const type = randomUUID();
  try {
    await db.query(`INSERT INTO job_queue(user_id,type,data,status,started_at,completed_at)
      VALUES ($1,$2,$3,'pending',null,null),($1,$2,'{}','completed',now()-interval '5 seconds',now()),
      ($1,$2,'{}','completed',now()-interval '2 seconds',now())`, [user.id, type, { tradeIds: [trade.id] }]);
    await jobs.checkAndUpdateTradeEnrichmentStatus(trade.id);
    expect((await request(trades.getEnrichmentStatus)).data.pendingTrades).toBe(1);
    const counts = await jobs.getQueueStatus();
    expect(Number(counts.find(row => row.status === 'pending').count)).toBeGreaterThanOrEqual(1);
    const stats = await require('../../src/utils/parallelJobQueue').getStats();
    const completed = stats.find(row => row.type === type && row.status === 'completed');
    expect(Number(completed.avg_duration_seconds)).toBe(3.5);
    expect(Number(completed.count)).toBe(2);
  } finally {
    await db.query('DELETE FROM job_queue WHERE user_id=$1', [user.id]);
  }
});

test('force complete reports zero for a user with no trades', async () => {
  expect((await request(trades.forceCompleteEnrichment)).data.statistics).toEqual({
    totalTrades: 0, enrichedTrades: 0, pendingTrades: 0, failedTrades: 0
  });
});

test('CUSIP queue averages attempts across entries with the same status', async () => {
  const keys = [randomUUID().slice(0, 8) + '1', randomUUID().slice(0, 8) + '2'];
  const queue = require('../../src/utils/cusipQueue');
  const failures = async () => (await queue.getQueueStats()).find(row => row.status === 'failed');
  const before = await failures();
  const count = Number(before?.count || 0);
  try {
    await db.query("INSERT INTO cusip_lookup_queue(cusip,status,attempts) VALUES ($1,'failed',2),($2,'failed',3)", keys);
    const after = await failures();
    expect(Number(after.count)).toBe(count + 2);
    expect(Number(after.avg_attempts)).toBeCloseTo((Number(before?.avg_attempts || 0) * count + 5) / (count + 2));
  } finally {
    await db.query('DELETE FROM cusip_lookup_queue WHERE cusip IN ($1,$2)', keys);
  }
});

test('a weekly completion increments participant and completion counts exactly once', async () => {
  const challenges = require('../../src/services/challengeService');
  jest.spyOn(challenges, 'ensureCurrentChallenges').mockResolvedValue();
  const before = await scheduler.generateWeeklyReport();
  const { rows: [challenge] } = await db.query(`INSERT INTO challenges(key,name,description,category,criteria,start_date,end_date)
    VALUES ($1,'Week','Week','performance','{}',now()-interval '1 day',now()+interval '1 day') RETURNING id`, [randomUUID()]);
  try {
    await db.query("INSERT INTO user_challenges(user_id,challenge_id,status,started_at,completed_at) VALUES ($1,$2,'completed',now(),now())", [user.id, challenge.id]);
    const active = await challenges.getActiveChallenges(user.id);
    expect(active.find(row => row.id === challenge.id)).toMatchObject({ participant_count: 1, completed_count: 1 });
    const after = await scheduler.generateWeeklyReport();
    expect(after.challenges_completed).toBe(before.challenges_completed + 1);
    expect(after.active_participants).toBe(before.active_participants + 1);
  } finally {
    await db.query('DELETE FROM user_challenges WHERE challenge_id=$1', [challenge.id]);
    await db.query('DELETE FROM challenges WHERE id=$1', [challenge.id]);
  }
});
