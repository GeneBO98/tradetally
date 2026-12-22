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

const Portfolio = require('../../src/services/portfolioService');
const Holdings = require('../../src/services/holdingsService');
const Peer = require('../../src/services/peerGroupService');
const { remaining_quantity } = require('../../src/services/pnlEngine');
const { open_lots } = require('../../../tests/fixtures/trading-calculation-contracts.json');

let user;
beforeEach(async () => { user = await createTestUser(); });
afterEach(async () => { await db.query('DELETE FROM users WHERE id = $1', [user.id]); });
afterAll(async () => { await db.pool.end(); });

async function insert({ symbol = 'XYZ', quantity, entry_price, executions = [], account = 'A',
  instrument_type = 'stock', side = 'long', pnl = null }) {
  await db.query(`INSERT INTO trades (user_id, symbol, side, trade_date, entry_time, quantity,
      entry_price, executions, account_identifier, instrument_type, exit_time, exit_price, pnl, contract_month, contract_year, underlying_asset)
    VALUES ($1,$2,$3,current_date,now()-interval '1 hour',$4,$5,$6,$7,$8,
      CASE WHEN $9::numeric IS NOT NULL THEN now() END,
      CASE WHEN $9::numeric IS NOT NULL THEN $5::numeric + 1 END,$9, 'Z', 2026, CASE WHEN $8::varchar = 'future' THEN 'ES' END)`,
  [user.id, symbol, side, quantity, entry_price, JSON.stringify(executions), account, instrument_type, pnl]);
}

test('holdings, price history and account filters agree with remaining fill quantities', async () => {
  for (const lot of open_lots) {
    expect(remaining_quantity({ ...lot, side: 'long' })).toBe(lot.remaining);
    await insert(lot);
  }
  await insert({ quantity: 2, entry_price: 5000, symbol: 'ESZ26', instrument_type: 'future', account: 'B' });
  const holdings = await Holdings.getHoldings(user.id);
  expect(holdings.find(h => h.symbol === 'XYZ')).toMatchObject({
    totalShares: 6, averageCostBasis: 25, totalCostBasis: 150, totalSharesTraded: 23
  });
  const future = holdings.find(h => h.symbol === 'ESZ26');
  Holdings._applyPriceToHolding(future, 5001);
  expect(future).toMatchObject({ totalCostBasis: 500000, currentValue: 500100, unrealizedPnl: 100 });
  expect(await Portfolio._getTradePositions(user.id, ['A'])).toEqual([
    expect.objectContaining({ symbol: 'XYZ', totalShares: 6, totalCostBasis: 150 })
  ]);
  const components = await Portfolio._getOpenTradeComponents(user.id, []);
  expect(components.filter(c => c.symbol === 'XYZ').map(c => c.shares)).toEqual([3, 3]);
  expect(components.find(c => c.symbol === 'ESZ26')).toMatchObject({ shares: 2, valueMultiplier: 50 });
});

test('peer statistics use position direction and per-contract exposure', async () => {
  await insert({ quantity: 2, entry_price: 5000, symbol: 'ESZ26', instrument_type: 'future', pnl: 100 });
  await insert({ quantity: 10, entry_price: 10, side: 'short', pnl: -10 });
  const stats = await Peer.getUserTradingStats(user.id);
  expect(Number(stats.long_bias_pct)).toBe(50);
  expect(Number(stats.avg_position_size)).toBe(250050);
  expect(Number(stats.win_rate)).toBe(50);
});

const Wrapped = require('../../src/services/yearWrappedService');

test('annual metrics reconcile with monthly totals, ordering realized drawdown by close', async () => {
  // Two losses opened before the winner, but the winner closed between them.
  await db.query(`INSERT INTO trades (user_id, symbol, side, trade_date, entry_time, exit_time,
      quantity, entry_price, exit_price, pnl, commission, fees)
    SELECT $1, symbol, 'long', opened::date, opened::date + time '12:00',
      closed::date + time '13:00', 1, 100, price, pnl, CASE WHEN pnl = 0 THEN 0 ELSE 1 END, 0
    FROM (VALUES
      ('PREV','2024-02-02','2024-02-02',111,10),
      ('LOSS1','2025-01-06','2025-01-06',81,-20),
      ('LOSS2','2025-01-07','2025-01-13',71,-30),
      ('WIN','2025-01-08','2025-01-08',201,100),
      ('FLAT','2025-02-03','2025-02-03',100,0),
      ('UNPRICED','2025-02-04','2025-02-04',102,NULL),
      ('OPEN','2025-02-05',NULL,NULL,NULL)
    ) AS lots(symbol, opened, closed, price, pnl)`, [user.id]);
  const report = await Wrapped.generateYearWrapped(user.id, 2025);
  expect(report).toMatchObject({
    totalTrades: 4, winningTrades: 1, losingTrades: 2, breakevenTrades: 1, winRate: 25,
    totalPnL: 50, avgPnL: 12.5, profitFactor: 2, payoffRatio: 4, maxDrawdown: 30,
    bestTrade: { symbol: 'WIN', pnl: 100 }, worstTrade: { symbol: 'LOSS2', pnl: -30 },
    streaks: { longestLossStreak: 1, longestWinStreak: 1, tradingDaysTotal: 4 },
    comparison: { pnlGrowthPercent: 400, tradeGrowthPercent: 300, winRateChange: -75 }
  });
  expect(report.monthlyBreakdown).toHaveLength(12);
  expect(report.monthlyBreakdown[0]).toMatchObject({ trades: 3, wins: 1, losses: 2, pnl: 50 });
  expect(report.monthlyBreakdown[1]).toMatchObject({ trades: 1, pnl: 0 });
  expect(report.monthlyBreakdown.reduce((sum, month) => sum + month.pnl, 0)).toBe(report.totalPnL);
  expect(report.breakdown.instruments).toEqual([expect.objectContaining({ trades: 4, sharePercent: 100, totalPnL: 50 })]);
});

test('retirement account counts omit flat histories and recognize both typed and explicit fills', async () => {
  await insert({ quantity: 2, entry_price: 10, executions: [
    { action: 'BUY', quantity: 2 }, { action: 'SELL', entry_price: 10, exit_price: 0, quantity: 2 }
  ] });
  await insert({ account: 'B', quantity: 3, entry_price: 10, executions: [
    { type: 'entry', quantity: '0.3' }, { type: 'exit', quantity: '0.2' }
  ] });
  expect(await Portfolio.getRetirementAccountBreakdown(user.id)).toEqual([
    expect.objectContaining({ account_identifier: 'B', source_record_count: 1 })
  ]);
  expect(await Portfolio._getTradePositions(user.id, [])).toEqual([
    expect.objectContaining({ totalShares: 0.1, totalCostBasis: 1 })
  ]);
});

test('account estimate uses the full futures exposure', async () => {
  const RevengeDetection = require('../../src/services/revengeDetectionService');
  const RevengeRule = require('../../src/services/revengeRule');
  for (let i = 0; i < 5; i++) {
    await insert({ quantity: 1, entry_price: 5000, symbol: 'ESZ26', instrument_type: 'future', pnl: 50 });
  }
  const { positions } = await RevengeDetection.loadInputs(user.id, { sensitivity: 'medium' });
  expect(RevengeRule.estimateAccountSize(positions)).toBe(2500000);
});

test('Finnhub milliseconds retain distinct subsecond prices after PostgreSQL caching', async () => {
  const provider = require('../../src/utils/finnhubClient');
  const ticks = require('../../src/services/tickDataService');
  const symbol = randomUUID().slice(0, 8).toUpperCase();
  const event = Date.parse('2026-02-12T15:00:00.500Z');
  const fetch = jest.spyOn(provider, 'getTicks').mockResolvedValue({
    t: [event + 60001, event + 1, event, event - 1],
    p: [999, 111, 101, 100], v: [999, 8, 4, 0], total: 4
  });
  try {
    const first = await ticks.getTicksAroundTime(symbol, event, 1);
    expect(first.p).toEqual([100, 101, 111]);
    expect(first.t).toEqual([(event - 1) / 1000, event / 1000, (event + 1) / 1000]);
    expect(await ticks.isTickDataCached(symbol, '2026-02-12', event - 60000, event + 60000)).toBe(true);
    const second = await ticks.getTicksAroundTime(symbol, event, 1);
    expect(second).toMatchObject({ t: first.t, p: first.p, v: first.v });
    expect(await ticks.performTickAnalysis(second, null, event)).toMatchObject({
      price_at_entry: 101, price_before_entry: 100, pre_trade_ticks: 1, post_trade_ticks: 2
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
    await db.query('DELETE FROM tick_data_cache WHERE symbol = $1', [symbol]);
    await db.query('DELETE FROM tick_data WHERE symbol = $1', [symbol]);
  }
});

test('news timing uses the most recent published event before entry, and price direction for shorts', async () => {
  const service = require('../../src/services/newsCorrelationService');
  const articles = ['14:00', '15:30', '16:15'].map(time => ({ datetime: `2026-02-12T${time}:00.000Z` }));
  await db.query(`INSERT INTO trades (user_id, symbol, side, trade_date, entry_time, exit_time, quantity,
      entry_price, exit_price, pnl, has_news, news_sentiment, news_events)
    SELECT $1, 'ABC', 'short', '2026-02-12', opened::timestamptz, '2026-02-12 18:00+00', 1,
      100, price, 100-price, true, 'negative', $2::jsonb
    FROM (VALUES ('2026-02-12 16:00+00',90), ('2026-02-12 13:00+00',95),
      ('2026-02-12 17:45+00',105)) AS lots(opened,price)`, [user.id, JSON.stringify(articles)]);
  const enabled = jest.spyOn(service, 'isNewsCorrelationEnabled').mockResolvedValue(true);
  const result = await service.getNewsCorrelationAnalytics(user.id).finally(() => enabled.mockRestore());
  expect(result.timing_analysis.negative_short).toMatchObject({
    total_trades: 2, avg_hours_after_news: 1, median_hours_after_news: 1,
    immediate_reaction_rate: 50, same_day_reaction_rate: 100
  });
  expect(result.overall_performance.by_sentiment.negative).toMatchObject({ total_trades: 3, total_pnl: 10, win_rate: 66.67 });
  expect(result.sentiment_accuracy.negative_short).toMatchObject({ aligned_trades: 2, alignment_percentage: 66.67 });
});

test('legacy futures and decimal rounding agree across historical and current valuation', async () => {
  await insert({ symbol: 'ESZ26', quantity: 1, entry_price: 5000 });
  const fills = [{ action: 'buy_to_open', quantity: '0.100000004' },
    { action: 'sell_to_close', quantity: '0.09999999' }, { quantity: 'bad' }];
  await insert({ quantity: 1, entry_price: 100, executions: fills });
  const positions = await Portfolio._getTradePositions(user.id, []);
  const future = positions.find(p => p.symbol === 'ESZ26');
  expect(future).toMatchObject({ instrumentType: 'future', pointValue: 50, totalCostBasis: 250000 });
  const shares = remaining_quantity({ side: 'long', quantity: 1, executions: fills });
  expect(shares).toBe(0.00000001);
  expect(positions.find(p => p.symbol === 'XYZ').totalShares).toBe(shares);
  const holding = (await Holdings.getHoldings(user.id)).find(p => p.symbol === 'ESZ26');
  Holdings._applyPriceToHolding(holding, 5001);
  expect(holding.unrealizedPnl).toBe(50);
});

const analytics = require('../../src/controllers/analytics.controller');
const rankings = require('../../src/services/leaderboardService');
const { report_series } = require('../../../tests/fixtures/trading-calculation-contracts.json');

async function seedReports() {
  await db.query(`INSERT INTO trades (user_id, symbol, trade_date, entry_time, exit_time,
    side, quantity, entry_price, exit_price, pnl, tags, strategy, account_identifier,
    stop_loss, r_value, mae, mfe, post_exit_mfe)
    SELECT $1, 'ABC', day, day + time '15:00', day + time '16:00',
    'long', 10, 100, 100 + gain/10, gain, ARRAY['setup'], 'swing', 'A', 99, gain/10, 5, 25, 30
    FROM (SELECT gain, date '2025-01-06' + n::int - 1 AS day
          FROM unnest($2::numeric[]) WITH ORDINALITY AS t(gain,n)) series`, [user.id, report_series.pnl]);
}

async function report(method, query = {}) {
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await analytics[method]({ user, insightWarmup: true, query: { accounts: 'A', ...query } }, res, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return res.json.mock.calls[0][0];
}

test.each([false, true])('report totals reconcile by symbol, strategy, time and tag with grouping %s', async grouped => {
  await seedReports();
  await insert({ entry_price: 50, quantity: 50, pnl: 50, account: 'B' });
  await db.query('UPDATE user_settings SET analytics_position_grouping = $2 WHERE user_id = $1', [user.id, grouped]);
  for (const [method, key] of [['getSymbolStats','symbols'], ['getStrategyStats','strategies'],
    ['getTagStats','tags'], ['getHourOfDayStats','hours'], ['getSectorPerformance','sectors'],
    ['refreshSectorPerformance','sectors']]) {
    const rows = (await report(method))[key];
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].total_pnl)).toBe(report_series.total_pnl);
    expect(Number(rows[0].total_trades)).toBe(4);
    if (key === 'hours') {
      expect(Number(rows[0].pnl_stddev)).toBeGreaterThanOrEqual(0);
      expect(rows[0]).toHaveProperty('r_stddev');
      for (const field of ['median_pnl', 'max_pnl', 'min_pnl', 'median_r', 'max_r', 'min_r']) {
        expect(rows[0]).toHaveProperty(field);
      }
      expect(Number(rows[0].min_pnl)).toBeLessThanOrEqual(Number(rows[0].median_pnl));
      expect(Number(rows[0].median_pnl)).toBeLessThanOrEqual(Number(rows[0].max_pnl));
      for (const field of ['avg_win_pnl', 'avg_loss_pnl', 'top2_pnl', 'avg_win_r', 'avg_loss_r', 'top2_r']) {
        expect(rows[0]).toHaveProperty(field);
      }
      // with at most two rows an hour's top-2 sum equals its total
      if (Number(rows[0].total_trades) <= 2) {
        expect(Number(rows[0].top2_pnl)).toBeCloseTo(Number(rows[0].total_pnl), 6);
      }
      if (rows[0].avg_win_pnl !== null) expect(Number(rows[0].avg_win_pnl)).toBeGreaterThan(0);
      if (rows[0].avg_loss_pnl !== null) expect(Number(rows[0].avg_loss_pnl)).toBeLessThan(0);
      expect(Number(rows[0].top2_pnl)).toBeGreaterThanOrEqual(Number(rows[0].max_pnl));
    }
    for (const field of ['avg_pnl', 'winning_trades', ...(key === 'sectors'
      ? ['win_rate'] : ['losing_trades', 'breakeven_trades'])]) {
      expect(Number(rows[0][field])).toBe(report_series[field]);
    }
  }
  for (const period of ['daily', 'weekly', 'monthly']) {
    const { performance } = await report('getPerformance', { period });
    expect(performance.map(row => Number(row.pnl))).toEqual(period === 'daily' ? report_series.pnl : [30]);
    expect(Number(performance.at(-1).cumulative_pnl)).toBe(30);
  }
  const { overview } = await report('getOverview');
  expect(overview.position_grouping).toBe(grouped);
  expect(Number(overview.total_pnl)).toBe(30);
});

test('chart buckets preserve trade count, net P&L and R', async () => {
  await seedReports();
  const chart = await report('getChartData');
  const total = values => values.reduce((sum, value) => sum + Number(value), 0);
  expect(total(chart.tradeDistribution)).toBe(4);
  for (const dimension of ['Price', 'Volume', 'PositionSize', 'HoldTime']) {
    const key = 'performanceBy' + dimension;
    expect(total(chart[key])).toBe(30);
    expect(total(chart[key + 'R'])).toBe(3);
    expect(total(chart[key + 'Counts'])).toBe(4);
  }
});

test('calendar, close contributions and running drawdown use the same realized series', async () => {
  await seedReports();
  const { calendar } = await report('getCalendarData', { year: '2025' });
  expect(calendar.map(day => day.daily_pnl)).toEqual(report_series.pnl);
  const { contributions } = await report('getCalendarDayDetail', { date: '2025-01-06' });
  expect(contributions).toEqual([expect.objectContaining({ pnl: 20, r_value: 2, risk_amount: 10 })]);
  const { drawdown } = await report('getDrawdownAnalysis');
  expect(drawdown.map(day => Number(day.drawdown))).toEqual([0, -5, -5, 0]);
  expect(drawdown.map(day => Number(day.r_value_drawdown))).toEqual([0, -0.5, -0.5, 0]);
});

test('excursion report averages winners separately and includes post-exit gains', async () => {
  await seedReports();
  const { stats } = await report('getMAEMFETrades');
  expect(stats).toMatchObject({ trades_with_data: 4, winners_avg_mae: 5, losers_avg_mfe: 25,
    avg_profit_left: 12.5, avg_post_exit_mfe_delta: 5, avg_exit_efficiency: 58.33 });
});

test('leaderboard scores reflect only the requested period and realized trades', async () => {
  await seedReports();
  await insert({ quantity: 1, entry_price: 1, pnl: 100 });
  const period = { period_type: 'custom', period_start: '2025-01-01', period_end: '2025-01-31' };
  await db.query('INSERT INTO gamification_privacy (user_id, show_on_leaderboards) VALUES ($1, true) ON CONFLICT (user_id) DO UPDATE SET show_on_leaderboards = true', [user.id]);
  const score = async method => (await rankings[method](period)).find(row => row.user_id === user.id);
  expect((await score('calculatePnLScores')).metadata).toEqual({ total_pnl: 30, avg_trade: 7.5, trade_count: 4, win_rate: 50 });
  expect((await score('calculateConsistencyScores')).metadata).toMatchObject({ trading_days: 4, profitable_days_pct: 50 });
  expect((await score('calculateRiskAdherenceScores')).metadata).toMatchObject({ total_trades: 4, within_risk_trades: 4, avg_position_size: 1000 });
  expect(Number((await score('calculateWorstTrades')).score)).toBe(-5);
  const best = await score('calculateBestTrades');
  expect(Number(best.score)).toBe(20);
  expect(best.metadata).toMatchObject({ best_trade_symbol: 'ABC', best_trade_date: expect.stringMatching(/^2025-01-06/) });
  expect(await score('calculateTradingConsistency')).toBeUndefined();
  await insert({ instrument_type: 'future', symbol: 'ESZ26', quantity: 2, entry_price: 5000, pnl: 500 });
  const all = (await rankings.calculateRiskAdherenceScores({})).find(row => row.user_id === user.id);
  expect(all.metadata).toMatchObject({ avg_position_size: 84000.17, within_risk_trades: 6 });
});

test('drift and peer percentiles use distinct users and replace the same daily snapshot', async () => {
  const profiles = require('../../src/services/tradingPersonalityService');
  const peers = [];
  const add = (id, days, score, frequency) => db.query(`
    INSERT INTO trading_personality_profiles (user_id, primary_personality, personality_confidence,
      avg_hold_time_minutes, avg_trade_frequency_per_day, position_sizing_consistency,
      personality_performance_score, total_trades_analyzed, analysis_start_date, analysis_end_date)
    VALUES ($1, 'swing', 0.8, $4 * 10, $4, $5, $3, 20, current_date - 40, current_date - $2::int)`,
  [id, days, score, frequency, id === user.id ? 0.25 : 0.9]);
  try {
    await add(user.id, 7, 0.4, 0);
    await add(user.id, 0, 0.55, 4);
    const drift = await profiles.analyzeBehavioralDrift(user.id);
    expect(drift.driftMetrics).toMatchObject({ holdTimeDrift: 100, frequencyDrift: 100 });
    expect(JSON.stringify(drift.recommendations)).not.toMatch(/NaN|Infinity/);
    for (const score of [0.2, 0.3, 0.5, 0.7, 0.9]) {
      const peer = await createTestUser();
      peers.push(peer.id);
      await add(peer.id, 7, 0.1, 9);
      await add(peer.id, 0, score, 1);
    }
    for (let i = 0; i < 2; i++) {
      const comparison = await profiles.getPeerComparison(user.id, 'swing');
      expect(comparison).toMatchObject({ peerGroupSize: 5, userPercentile: 60,
        performanceComparison: { peers: '0.520', median: '0.500', top25: '0.700' } });
      expect(comparison.recommendations.map(r => r.type)).toEqual(expect.arrayContaining(['hold_time', 'frequency', 'consistency']));
      expect(comparison.recommendations.find(r => r.type === 'consistency').message).toContain('(0.25)');
      expect(comparison.behaviorComparison.consistency).toEqual({ user: '0.25', peers: '0.90', optimal: '0.90' });
    }
    const { rows } = await db.query('SELECT * FROM personality_peer_comparison WHERE user_id = $1', [user.id]);
    expect(rows).toEqual([expect.objectContaining({ return_percentile: 60, peer_data_quality: '0.10',
      user_sharpe_ratio: null, peer_avg_win_rate: null })]);
  } finally {
    await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [peers]);
  }
});

test.each([false, true])('recommendation metrics use total profits and losses and preserve median settings (%s)', async grouped => {
  await seedReports();
  await db.query("UPDATE user_settings SET statistics_calculation='median', analytics_position_grouping=$2 WHERE user_id=$1", [user.id, grouped]);
  const ai = require('../../src/utils/aiService');
  const dossier = require('../../src/services/aiTraderContext');
  jest.spyOn(require('../../src/services/tierService'), 'isProUser').mockResolvedValue(true);
  jest.spyOn(ai, 'getUserSettings').mockResolvedValue({});
  jest.spyOn(ai, 'isProviderConfigured').mockReturnValue(true);
  jest.spyOn(dossier, 'render').mockResolvedValue('');
  const generate = jest.spyOn(ai, 'generateResponse').mockResolvedValue('Report');
  try {
    const { overview } = await report('getOverview');
    expect(Number(overview.avg_win)).toBe(17.5);
    expect(Number(overview.avg_pnl)).toBe(7.5);
    expect(Number(overview.profit_factor)).toBe(7);
    expect((await report('getRecommendations')).tradesAnalyzed).toBe(4);
    expect(generate.mock.calls[0][1]).toContain('Profit Factor: 7.00');
    expect(generate.mock.calls[0][1]).toContain('Win Rate: 50.00%');
    const window = await analytics.loadEdgeWindow([user.id], '', { isNot: 'pnl <> 0', is: 'pnl = 0' });
    expect(window.overall).toMatchObject({ n: 4, pnl: 30 });
  } finally {
    jest.restoreAllMocks();
  }
});

test.each(['long', 'short'])('news and earnings use remaining %s size and the journal date', async side => {
  const action = side === 'long' ? 'buy' : 'sell';
  await insert({ symbol: 'ABC', side, quantity: 10, entry_price: 20, executions: [
    { action, quantity: 10 }, { action: action === 'buy' ? 'sell' : 'buy', quantity: 7 }
  ] });
  await insert({ symbol: 'ABC', side, quantity: 1, entry_price: 40 });
  await insert({ symbol: 'ABC', side, quantity: 2, entry_price: 30, pnl: 2 });
  const Context = require('../../src/services/aiTraderContext');
  const observed = await Context.loadObserved(user.id);
  expect(observed).toMatchObject({ trades: 1, trades_per_week: 7, avg_hold_minutes: 60 });
  expect(Context.formatMinutes(90)).toBe('1.5 h');
  const today = await require('../../src/utils/timezone').getUserLocalDate(user.id);
  jest.spyOn(require('../../src/services/earningsService'), 'getEarningsForSymbols')
    .mockResolvedValue([{ symbol: 'ABC', date: today, revenueEstimate: 1500000000, epsEstimate: 0 }]);
  const now = Math.floor(Date.now() / 1000);
  jest.spyOn(require('../../src/services/newsService'), 'getNewsForSymbols').mockResolvedValue([
    { symbol: 'ABC', datetime: now - 3600, headline: 'Current update' },
    { symbol: 'ABC', datetime: now + 3600, headline: 'Future update' }
  ]);
  try {
    const insights = await analytics.computeOpenPositionInsights(user.id);
    const earnings = insights.find(i => i.type === 'earnings');
    expect(earnings.headline).toContain('today');
    expect(earnings.body).toContain('4 sh @ $25.00 avg.');
    expect(earnings.body).toContain('$1.50B');
    expect(insights.find(i => i.type === 'news').headline).toContain('Current update');
  } finally {
    jest.restoreAllMocks();
  }
});

const { split_closed_fills, split_currency } = require('../../../tests/fixtures/trading-calculation-contracts.json');

async function seedSplit(converted = false, strategy = 'swing') {
  const seeded = await db.query(`INSERT INTO trades (user_id, symbol, side, entry_time, exit_time, trade_date,
    entry_price, exit_price, quantity, commission, fees, pnl, executions, strategy, original_currency, exchange_rate,
    original_entry_price_currency, original_exit_price_currency, original_commission_currency,
    original_fees_currency, original_pnl_currency)
    VALUES ($1, 'ABC', 'long', '2025-01-06T14:30Z', '2025-01-08T15:30Z', '2025-01-06',
      106, 114, 5, 2, 6, 32, $2, $10, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
  [user.id, JSON.stringify(split_closed_fills), split_currency.original_currency, split_currency.exchange_rate,
    ...(converted ? [84.8, 91.2, 1.6, 4.8, 25.6] : [null, null, null, null, null]), strategy]);
  return seeded.rows[0].id;
}

async function requestSplit(id, index, actor = user) {
  const controller = require('../../src/controllers/trade.controller');
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  const req = { user: actor, params: { id }, body: { execution_indices: index == null ? [] : [index] }, skipTradeEvents: true };
  await controller.splitTrade(req, res, error => { throw error; });
  return res;
}

describe('trade split', () => {
  beforeEach(() => {
    jest.spyOn(require('../../src/services/achievementService'), 'checkAndAwardAchievements').mockResolvedValue([]);
    jest.spyOn(require('../../src/services/achievementService'), 'updateTradingStreak').mockResolvedValue();
  });
  afterEach(() => jest.restoreAllMocks());

  test.each([[0, false], [1, false], [null, false], [0, true], [1, true], [null, true]])(
    'entry %s preserves FIFO, costs and daily P&L with converted = %s', async (index, converted) => {
      const id = await seedSplit(converted);
      const res = await requestSplit(id, index);
      expect(res.json.mock.calls[0][0]).toMatchObject({ original_trade_updated: index != null, trades_created: index == null ? 2 : 1 });
      const { rows } = await db.query('SELECT * FROM trades WHERE user_id = $1 ORDER BY entry_price', [user.id]);
      for (const [i, row] of rows.entries()) {
        expect(row.original_currency).toBe(split_currency.original_currency);
        expect(Number(row.exchange_rate)).toBe(split_currency.exchange_rate);
        for (const [field, expected] of Object.entries(split_currency.original_amounts[i])) {
          const value = row[`original_${field}_currency`];
          if (converted) expect(Number(value)).toBeCloseTo(expected, 8);
          else expect(value).toBeNull();
        }
      }
      expect(rows.map(r => [r.quantity, r.entry_price, r.exit_price, r.commission, r.fees, r.pnl].map(Number)))
        .toEqual([[2, 100, 120, 1, 2, 37], [3, 110, 110, 1, 4, -5]]);
      const profits = {};
      for (const row of rows) {
        for (const fill of row.executions) {
          if (fill.exit_date) profits[fill.exit_date] = (profits[fill.exit_date] ?? 0) + fill.realized_pnl;
        }
      }
      expect(Object.keys(profits).sort()).toEqual(['2025-01-07', '2025-01-08']);
      expect(profits['2025-01-07']).toBeCloseTo(53 + 2 / 3, 10);
      expect(profits['2025-01-08']).toBeCloseTo(-21 - 2 / 3, 10);
    }
  );

  test('two requests for a full split create only one set of replacement trades', async () => {
    const id = await seedSplit();
    const responses = await Promise.all([requestSplit(id), requestSplit(id)]);
    const statuses = responses.map(res => res.status.mock.calls[0]?.[0] ?? 200);
    expect(statuses.sort()).toEqual([200, 404]);
    const { rows } = await db.query('SELECT pnl::float AS pnl FROM trades WHERE user_id = $1 ORDER BY entry_price', [user.id]);
    expect(rows).toEqual([{ pnl: 37 }, { pnl: -5 }]);
  });

  test('a public trade cannot be split by a different user', async () => {
    const id = await seedSplit();
    const other = await createTestUser();
    try {
      await db.query('UPDATE trades SET is_public = true WHERE id = $1', [id]);
      const res = await requestSplit(id, null, other);
      expect(res.status).toHaveBeenCalledWith(404);
      const { rows } = await db.query('SELECT id FROM trades WHERE user_id IN ($1, $2)', [user.id, other.id]);
      expect(rows).toEqual([{ id }]);
    } finally {
      await db.query('DELETE FROM users WHERE id = $1', [other.id]);
    }
  });

  test('a missing conversion rate rejects the split without changing the source', async () => {
    const id = await seedSplit(true);
    await db.query('UPDATE trades SET exchange_rate = 0 WHERE id = $1', [id]);
    expect((await requestSplit(id)).status).toHaveBeenCalledWith(400);
    const { rows } = await db.query('SELECT id FROM trades WHERE user_id = $1', [user.id]);
    expect(rows).toEqual([{ id }]);
  });

  test('classification jobs can see the committed trades before they run', async () => {
    const id = await seedSplit(false, null);
    const visible = [];
    const queue = require('../../src/utils/jobQueue');
    jest.spyOn(queue, 'addJob').mockImplementation(async (type, data) => {
      if (type !== 'strategy_classification') return;
      const { rows } = await db.query('SELECT id FROM trades WHERE user_id = $1', [user.id]);
      visible.push(rows.length === 2 && rows.some(row => row.id === data.tradeId) && rows.every(row => row.id !== id));
    });
    await requestSplit(id);
    expect(visible).toEqual([true, true]);
  });

  test.each(['create', 'update', 'delete'])('rolls back all rows if %s fails mid-split', async operation => {
    const id = await seedSplit(false, null);
    const Trade = require('../../src/models/Trade');
    const jobs = jest.spyOn(require('../../src/utils/jobQueue'), 'addJob').mockResolvedValue(1);
    await db.query("UPDATE trades SET broker = 'ibkr' WHERE id = $1", [id]);
    const original = Trade[operation].bind(Trade);
    const fail = jest.spyOn(Trade, operation);
    if (operation === 'create') fail.mockImplementationOnce(original);
    fail.mockImplementationOnce(async (...args) => {
      if (operation !== 'create') await original(...args);
      throw new Error('simulated write failure');
    });
    const read = async () => (await db.query('SELECT * FROM trades WHERE user_id = $1', [user.id])).rows;
    const before = await read();
    await expect(requestSplit(id, operation === 'update' ? 0 : null)).rejects.toThrow('simulated write failure');
    expect(await read()).toEqual(before);
    expect(jobs).not.toHaveBeenCalled();
    const exclusions = await db.query('SELECT id FROM broker_trade_exclusions WHERE source_trade_id = $1', [id]);
    expect(exclusions.rows).toEqual([]);
    expect(require('../../src/services/achievementService').checkAndAwardAchievements).not.toHaveBeenCalled();
  });
});

test('filtered leaderboard uses futures exposure, preserves rank order and counts both participants', async () => {
  const other = await createTestUser();
  try {
    for (const [id, rank] of [[user.id, 2], [other.id, 1]]) {
      await db.query(`INSERT INTO leaderboard_entries (leaderboard_id, user_id, rank, score)
        SELECT id, $1, $2, $3 FROM leaderboards WHERE key = 'worst_trade'`, [id, rank, rank === 1 ? -50 : -10]);
      await db.query(`INSERT INTO trades (user_id, symbol, strategy, side, quantity, entry_price, exit_price,
        entry_time, exit_time, trade_date, instrument_type, point_value, pnl, contract_month, contract_year, underlying_asset)
        SELECT $1,'ESZ26','swing','long',2,5000,5001,now()-interval '1 hour',now(),current_date,'future',50,100,'Z',2026,'ES'
        FROM generate_series(1,5)`, [id]);
    }
    const filters = { strategy: 'swing', minVolume: 499999, maxVolume: 500001, minPnl: 99, maxPnl: 101 };
    const result = (await rankings.getFilteredRankings(user.id, filters)).find(r => r.key === 'worst_trade');
    expect(Number(result.rank)).toBe(2);
    expect(Number(result.total_participants)).toBe(2);
    expect(await rankings.getFilteredUserIds({ ...filters, maxVolume: 499999 })).not.toContain(user.id);
    expect(await rankings.getUserRankings(user.id)).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'worst_trade' })]));
    const options = await rankings.getRankingFilterOptions();
    expect(options.volumeRanges.max).toBeGreaterThanOrEqual(500000);
    expect(options.pnlRanges.max).toBeGreaterThanOrEqual(100);
  } finally {
    await db.query('DELETE FROM users WHERE id=$1', [other.id]);
  }
});

test('manual lot averages weight shares and trade dividend yields use remaining basis', async () => {
  const { rows: [{ id }] } = await db.query("INSERT INTO investment_holdings(user_id,symbol) VALUES ($1,'ABC') RETURNING id", [user.id]);
  await db.query(`INSERT INTO investment_lots(user_id,holding_id,shares,cost_per_share,total_cost,purchase_date)
    VALUES ($1,$2,1,12,12,current_date),($1,$2,3,16,48,current_date)`, [user.id, id]);
  await db.query(`INSERT INTO investment_dividends(user_id,holding_id,symbol,shares_held,dividend_per_share,total_amount,payment_date)
    VALUES ($1,$2,'ABC',4,0.75,3,current_date)`, [user.id, id]);
  await Holdings.recalculateHolding(user.id, id, { refreshPrice: false });
  await Holdings.updateDividendTotals(user.id, id);
  expect((await Portfolio._getManualPositions(user.id))[0]).toMatchObject({ totalShares: 4, averageCostBasis: 15, lotCount: 2 });
  expect(await Holdings.getHolding(user.id, id)).toMatchObject({ totalShares: 4, totalCostBasis: 60, averageCostBasis: 15,
    totalDividendsReceived: 3, dividendYieldOnCost: 5 });
  await insert({ quantity: 4, entry_price: 25 });
  await db.query(`INSERT INTO trade_dividends(user_id,symbol,shares_held,dividend_per_share,total_amount,ex_dividend_date,payment_date)
    VALUES ($1,'XYZ',4,0.5,2,current_date-2,current_date-1), ($1,'XYZ',4,0.25,1,current_date-1,current_date)`, [user.id]);
  expect((await Portfolio._getTradeDividendsBySymbol(user.id)).XYZ.totalAmount).toBe(3);
  const dividends = require('../../src/services/dividendService');
  expect(await dividends.getSymbolDividends(user.id, 'xyz')).toMatchObject({ totalAmount: 3, count: 2 });
  expect((await Holdings.getHoldings(user.id)).find(h => h.symbol === 'XYZ')).toMatchObject({ totalDividendsReceived: 3, dividendYieldOnCost: 3 });
  const price = jest.spyOn(Holdings, 'refreshHoldingPrice').mockResolvedValue();
  try {
    const lots = await Holdings.getLots(user.id, id);
    await Holdings.deleteLot(user.id, lots.find(lot => Number(lot.shares) === 1).id);
    expect(await Holdings.getHolding(user.id, id)).toMatchObject({ totalShares: 3, averageCostBasis: 16, totalCostBasis: 48 });
    await Holdings.deleteLot(user.id, lots.find(lot => Number(lot.shares) === 3).id);
    expect(await Holdings.getHolding(user.id, id)).toBeNull();
  } finally {
    price.mockRestore();
  }
});

test('playbook performance counts only reviews of trades in the selected account', async () => {
  await seedReports();
  await db.query(`WITH book AS (INSERT INTO playbooks(user_id,name) VALUES ($1,'Sizing') RETURNING id)
    INSERT INTO trade_playbook_reviews (user_id,trade_id,playbook_id,review_type,adherence_score,followed_plan)
    SELECT $1,t.id,book.id,'adherence',CASE WHEN pnl>0 THEN 100 ELSE 50 END,pnl>0
    FROM trades t CROSS JOIN book WHERE t.user_id=$1`, [user.id]);
  const Playbook = require('../../src/models/Playbook');
  const { playbooks: [stats] } = await Playbook.getAnalytics(user.id, ['A']);
  expect(stats).toMatchObject({ reviewed_trade_count: 4, followed_count: 2, broken_count: 2 });
  for (const [key, value] of Object.entries({ avg_pnl: 7.5, avg_r: 0.75, win_rate: 50, profit_factor: 7,
    adherence_average: 75, followed_avg_pnl: 17.5, broken_avg_pnl: -2.5 })) expect(Number(stats[key])).toBe(value);
  expect((await Playbook.getAnalytics(user.id, ['B'])).playbooks[0].reviewed_trade_count).toBe(0);
});

test('medians and grouped dashboard summaries use realized positions', async () => {
  await seedReports();
  await insert({ entry_price: 10, quantity: 1, pnl: 1000 });
  await db.query("UPDATE user_settings SET statistics_calculation='median', analytics_position_grouping=true WHERE user_id=$1", [user.id]);
  const trades = require('../../src/services/tradeQueries');
  expect((await trades.getAnalytics(user.id, { accounts: ['A'] })).summary).toMatchObject({ avgPnL: 15, avgWin: 20, avgLoss: -5 });
  expect((await report('getRecommendationSummary')).tradesAnalyzed).toBe(5);
});

test('risk signals compare option notional with historical stock value and last loss with mean loss', async () => {
  await db.query(`INSERT INTO trades (user_id,symbol,trade_date,entry_time,exit_time,side,quantity,entry_price,exit_price,pnl)
    SELECT $1,'XYZ',current_date-40,now()-interval '40 days',now()-interval '39 days','long',1,100,90,-10
    FROM generate_series(1,9)`, [user.id]);
  await db.query(`INSERT INTO trades (user_id,symbol,trade_date,entry_time,exit_time,side,quantity,entry_price,exit_price,pnl,
    instrument_type,contract_size,strike_price,option_type,expiration_date,underlying_symbol)
    VALUES ($1,'XYZ',current_date,now()-interval '1 hour',now(),'long',1,50,49,-100,'option',100,100,'call',current_date+10,'XYZ')`, [user.id]);
  const behavioral = require('../../src/controllers/behavioralAnalytics.controller');
  const { signals } = await behavioral.computeDerivedRiskSignals(user.id);
  expect(signals).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'size_drift_up', value: '8.47x' }),
    expect.objectContaining({ key: 'oversize_loss', value: '5.3x' })
  ]));
});

test('zero exit, quantity change and reopening recalculate the entire round trip', async () => {
  const Trade = require('../../src/models/Trade');
  const { round_trip } = require('../../../tests/fixtures/trading-calculation-contracts.json');
  const trade = await Trade.createRoundTrip(user.id, round_trip);
  expect(trade.is_completed).toBe(true);
  expect(Number(trade.total_pnl)).toBe(-25);
  expect(Number(trade.pnl_percent)).toBe(-100);
  const adjusted = await Trade.updateRoundTrip(trade.id, user.id, { total_quantity: 2 });
  expect(Number(adjusted.total_pnl)).toBe(-20);
  await Trade.updateRoundTrip(trade.id, user.id, { exit_price: null, exit_time: null });
  expect(await Trade.findRoundTripById(trade.id, user.id)).toMatchObject({ exit_price: null, is_completed: false, pnl: null, pnl_percent: null });
  expect(await Trade.getRoundTripTradeCount(user.id, { symbol: 'XYZ' })).toBe(1);
  expect((await Trade.getRoundTripTrades(user.id))[0]).toMatchObject({ exit_price: null, pnl: null });
  const closed = await Trade.updateRoundTrip(trade.id, user.id, { exit_price: 15, exit_time: round_trip.exit_time });
  expect(closed.is_completed).toBe(true);
  expect(Number(closed.total_pnl)).toBe(10);
  expect(Number(closed.pnl_percent)).toBe(50);
  const short = await Trade.createRoundTrip(user.id, { ...round_trip, side: 'short', exit_price: 8, total_commission: 0.75, total_fees: 0.25 });
  expect(Number(short.total_pnl)).toBe(4);
  expect(Number(short.pnl_percent)).toBe(16);
  const resized = await Trade.updateRoundTrip(short.id, user.id, { total_quantity: 5 });
  expect(Number(resized.total_pnl)).toBe(9);
  expect(Number(resized.pnl_percent)).toBe(18);
});

test('dashboard news outcomes, weekly aggregates and setup counts reconcile to the same trades', async () => {
  await seedReports();
  const Trade = require('../../src/models/Trade');
  await db.query(`UPDATE trades SET has_news=true, news_sentiment=CASE WHEN pnl>0 THEN 'positive' ELSE 'negative' END,
    setup='breakout' WHERE user_id=$1`, [user.id]);
  await db.query(`INSERT INTO trades(user_id,symbol,trade_date,entry_time,exit_time,exit_price,quantity,side,has_news,news_sentiment)
    VALUES ($1,'UNK',current_date,now(),now(),10,1,'long',true,'positive')`, [user.id]);
  const news = require('../../src/services/newsCorrelationService');
  const enabled = jest.spyOn(news, 'isNewsCorrelationEnabled').mockResolvedValue(true);
  try {
    expect(await news.getNewsCorrelationSummary(user.id)).toMatchObject({
      total_trades_with_news: 4, overall_win_rate: 50, avg_pnl: 7.5,
      performance_by_sentiment: { positive_win_rate: 100, negative_win_rate: 0 }
    });
  } finally {
    enabled.mockRestore();
  }
  const weekly = require('../../src/services/weeklyDigest/insights');
  const rows = await weekly.fetchWeeklyAggregates('2025-01-06', '2025-01-12', { bypassMarketingConsent: true });
  expect(rows.find(r => r.userId === user.id)).toMatchObject({ totalPnL: 30, winCount: 2, lossCount: 1,
    grossWins: 35, grossLosses: -5, avgHoldMinutes: 60, bestTradePnL: 20, worstTradePnL: -5 });
  const edge = require('../../src/services/edgeReportService');
  expect(await edge.findMostRecentActiveWeek(user.id)).toEqual(edge.getWeekBoundsForDate('2025-01-09'));
  expect(await Trade.getSetupList(user.id)).toContainEqual({ name: 'breakout', count: 4 });
  expect(await Trade.getStrategyList(user.id)).toContainEqual({ name: 'swing', count: 4 });
});

test('pattern confidence averages all severities for an account', async () => {
  await seedReports();
  await db.query(`INSERT INTO behavioral_patterns(user_id,pattern_type,detected_at,severity,confidence_score,trigger_trade_id)
    SELECT user_id,'loss_aversion',entry_time,CASE WHEN pnl>0 THEN 'high' ELSE 'low' END,
      CASE WHEN pnl>0 THEN 0.9 ELSE 0.5 END,id FROM trades WHERE user_id=$1`, [user.id]);
  const behavior = require('../../src/services/behavioralAnalyticsService');
  const { patterns: [pattern] } = await behavior.getBehavioralOverview(user.id, { accounts: ['A'] });
  expect(Number(pattern.total_occurrences)).toBe(4);
  expect(Number(pattern.avg_confidence)).toBeCloseTo(0.7);
  expect(Number(pattern.high_severity_count)).toBe(2);
});

test('size after wins reaches the AI context live, and rows saved by the old detector count nowhere', async () => {
  // Fifteen rounds of three wins and then a loss at three times the size, one an hour.
  const start = Date.now() - 80 * 60 * 60 * 1000;
  await db.query(`INSERT INTO trades (user_id, symbol, side, trade_date, entry_time, exit_time, quantity, entry_price, exit_price, pnl)
    SELECT $1, 'S' || i, 'long', at::date, at, at + interval '30 minutes', CASE WHEN i % 4 = 3 THEN 30 ELSE 10 END, 100, 101,
      CASE WHEN i % 4 = 3 THEN -50 ELSE 20 END + i % 3
    FROM generate_series(0, 59) i, LATERAL (SELECT $2::timestamptz + i * interval '1 hour' AS at) x`, [user.id, new Date(start)]);
  await db.query(`INSERT INTO behavioral_patterns (user_id, pattern_type, detected_at, severity, confidence_score)
    VALUES ($1, 'overconfidence_bias', now(), 'high', 0.9)`, [user.id]);

  const access = jest.spyOn(require('../../src/services/tierService'), 'hasFeatureAccess').mockResolvedValue(true);
  try {
    const behavior = await require('../../src/services/aiTraderContext').loadBehavior(user.id);
    expect(behavior.patterns).toEqual([]);
    expect(behavior.after_wins).toMatchObject({ direction: 'higher', size_ratio: 3, result: { direction: 'lower' } });
    const story = await require('../../src/services/behaviorStoryService').getStory(user.id);
    expect(story.after_wins).toMatchObject({ trade_count: behavior.after_wins.trade_count, net_pnl: behavior.after_wins.net_pnl_usd });
    const overview = await require('../../src/services/behavioralAnalyticsService').getBehavioralOverview(user.id, {});
    expect(overview.patterns).toEqual([]);
  } finally {
    access.mockRestore();
  }
});

test('trade classification gets elapsed minutes on entry and edit and preserves zero confidence', async () => {
  const Trade = require('../../src/models/Trade');
  jest.spyOn(require('../../src/services/achievementService'), 'checkAndAwardAchievements').mockResolvedValue([]);
  jest.spyOn(require('../../src/services/achievementService'), 'updateTradingStreak').mockResolvedValue();
  const classify = jest.spyOn(Trade, 'classifyTradeStrategyWithAnalysis').mockResolvedValue({ strategy: 'swing', confidence: 0 });
  jest.spyOn(Trade, 'checkNewsForTrade').mockResolvedValue({});
  try {
    const trade = await Trade.create(user.id, { symbol: 'XYZ', side: 'long', quantity: 10, entryPrice: 100, exitPrice: 110,
      entryTime: '2025-01-09T15:00:00Z', exitTime: '2025-01-09T15:12:30Z', tradeDate: '2025-01-09' });
    expect(classify.mock.calls[0][0].hold_time_minutes).toBe(12.5);
    await Trade.update(trade.id, user.id, { exitTime: '2025-01-09T16:31:00Z' });
    expect(classify.mock.calls[1][0].hold_time_minutes).toBe(91);
    expect(Number(trade.strategy_confidence)).toBe(0);
  } finally {
    jest.restoreAllMocks();
  }
});

test('trade page counts round up and invalid limits use the same default as the list', async () => {
  await seedReports();
  const controller = require('../../src/controllers/trade.controller');
  const read = async (method, query) => {
    const res = { json: jest.fn() };
    await controller[method]({ user, query, headers: { host: 'localhost' } }, res, err => { throw err; });
    return res.json.mock.calls[0][0];
  };
  expect(await read('getTradesCount', { limit: '3' })).toMatchObject({ total: 4, totalPages: 2 });
  expect(await read('getTradesCount', { limit: '0' })).toMatchObject({ limit: 50, totalPages: 1 });
  expect(await read('getRoundTripTrades', { limit: 'invalid' })).toMatchObject({ limit: 50, totalPages: 0 });
  await db.query("UPDATE trades SET enrichment_status=CASE WHEN pnl>0 THEN 'completed' ELSE 'pending' END WHERE user_id=$1", [user.id]);
  expect((await read('getEnrichmentStatus', {})).data).toMatchObject({ totalTrades: 4, enrichedTrades: 2, completionPercentage: 50 });
});

test('chart size boundaries use actual contract exposure and the selected dataset increment', async () => {
  await insert({ entry_price: 100, quantity: 15, pnl: 15 });
  await insert({ entry_price: 100, quantity: 20, pnl: 20 });
  const small = await report('getChartData');
  expect(small.labels.positionSize).toEqual(['$1.5K-$2K', '$2K-$2.5K']);
  await insert({ instrument_type: 'future', symbol: 'ESZ26', entry_price: 5000, quantity: 4, pnl: 200, account: 'B' });
  const mixed = await report('getChartData', { accounts: 'A,B' });
  expect(mixed.labels.positionSize).toEqual(['$0-$100K', '$1.0M-$1.1M']);
  expect(mixed.performanceByPositionSize).toEqual([35, 200]);
  expect(mixed.performanceByPositionSizeCounts).toEqual([2, 1]);

  const Account = require('../../src/models/Account');
  const controller = require('../../src/controllers/account.controller');
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  const req = { user, params: { accountId: 'example' } };
  expect((await Account.getUnlinkedAccountIdentifiers(user.id)).map(r => r.account_identifier)).toEqual(['A', 'B']);
  expect(await Account.getEarliestTradeDate(user.id, 'A')).toBeTruthy();
  await controller.getTradeIdentifiersSummary(req, res);
  expect(Number(res.json.mock.calls[0][0].data.tradeIdentifiers[0].trade_count)).toBe(2);
  const account = jest.spyOn(Account, 'findById').mockResolvedValue({ account_identifier: 'B', initial_balance_date: '2025-01-01' });
  try {
    await controller.debugCashflow(req, res);
    expect(Number(res.json.mock.calls[1][0].data.instrumentTypes[0].total_entry_value)).toBe(1000000);
    expect(Number(res.json.mock.calls[1][0].data.tradesInRange.trades_in_range)).toBe(1);
    account.mockResolvedValue({ account_identifier: 'B', initial_balance_date: '2099-01-01' });
    await controller.debugCashflow(req, res);
    expect(Number(res.json.mock.calls[2][0].data.tradesInRange.trades_in_range)).toBe(0);
  } finally {
    account.mockRestore();
  }
});

test('discipline includes profitable longs and shorts and excludes undefined entry returns', async () => {
  const gamification = require('../../src/controllers/gamification.controller');
  const { rows: [group] } = await db.query("INSERT INTO peer_groups(name,criteria) VALUES ($1,'{}') RETURNING id", [user.id]);
  try {
    await db.query('INSERT INTO user_peer_groups(user_id,peer_group_id) VALUES ($1,$2)', [user.id, group.id]);
    await db.query(`INSERT INTO trades(user_id,symbol,trade_date,entry_time,exit_time,side,quantity,entry_price,exit_price,pnl)
      SELECT $1,'ABC',current_date,now()-interval '1 hour',now(),side,1,entry,price,gain
      FROM (VALUES ('long',100,102,2),('short',100,98,2),('short',100,99,1),('long',100,99,-1),
                   ('long',100,103,-1),('long',0,20,20)) AS cases(side,entry,price,gain)`, [user.id]);
    const memberships = await Peer.getUserPeerGroups(user.id);
    expect(Number(memberships.find(g => g.id === group.id).member_count)).toBe(1);
    const stats = await Peer.getPeerGroupStats(group.id, user.id);
    expect(Number(stats.user_points_rank)).toBe(1);
    expect(Number(stats.total_members)).toBe(1);
    expect(await gamification.calculateUserDisciplineScore(user.id, 'monthly')).toBe(40);
    expect(await gamification.calculatePeerDisciplineStats(group.id, randomUUID(), 'monthly'))
      .toEqual({ count: 1, average: 40, topPerformer: 40 });
  } finally {
    await db.query('DELETE FROM peer_groups WHERE id=$1', [group.id]);
  }
});

test('challenge progress counts days, documented trades and stops only within the window', async () => {
  await seedReports();
  const challenges = require('../../src/services/challengeService');
  const progress = type => challenges.calculateChallengeProgress(user.id, {
    start_date: '2025-01-06T00:00Z', end_date: '2025-01-09T00:00Z', criteria: { type }
  });
  expect(await progress('trading_days')).toBe(3);
  expect(await progress('trades_with_stop_loss')).toBe(3);
  expect(await progress('journaled_trades')).toBe(0);
  expect(await progress('revenge_free_days')).toBe(0);
  await db.query("UPDATE users SET created_at=NOW()-INTERVAL '8 days' WHERE id=$1", [user.id]);
  const scores = await rankings.calculateRevengeFreeStreaks({});
  expect(Number(scores.find(s => s.user_id === user.id).score)).toBe(8);
});

test('behavior sample size thresholds count only completed trades in the selected account', async () => {
  await seedReports();
  await insert({ quantity: 1, entry_price: 10, account: 'B', pnl: 2 });
  await insert({ quantity: 1, entry_price: 10 });
  const loss = require('../../src/services/lossAversionAnalyticsService');
  const profile = require('../../src/services/tradingPersonalityService');
  expect(await loss.analyzeLossAversion(user.id, null, null, ['A'])).toMatchObject({ currentTrades: 4, tradesNeeded: 6 });
  expect(await profile.analyzePersonality(user.id, '2025-01-01', '2025-01-31', ['A'])).toMatchObject({ currentTrades: 4, tradesNeeded: 16 });
});

test('peer rebalancing respects spare capacity and preserves unrelated memberships', async () => {
  const others = [];
  const groups = [];
  try {
    for (let i = 0; i < 4; i++) others.push((await createTestUser()).id);
    for (const [name, limit, style] of [['source', 1, user.id], ['destination', 1, user.id], ['other', 10, randomUUID()]]) {
      const { rows: [group] } = await db.query(`INSERT INTO peer_groups(name,criteria,min_members,max_members)
        VALUES ($1,$2,1,$3) RETURNING id`, [name, JSON.stringify({ trading_style: style }), limit]);
      groups.push(group.id);
    }
    const [source, destination, other] = groups;
    for (const id of [user.id, ...others]) {
      await Peer.addUserToPeerGroup(id, source);
      await Peer.addUserToPeerGroup(id, other);
    }
    expect((await Peer.findMatchingPeerGroups({ trading_style: user.id })).map(g => g.id)).toContain(destination);
    await Peer.rebalancePeerGroups();
    const { rows } = await db.query(`SELECT peer_group_id, count(*)::int AS members
      FROM user_peer_groups WHERE peer_group_id = ANY($1::uuid[]) GROUP BY peer_group_id`, [groups]);
    expect(Object.fromEntries(rows.map(row => [row.peer_group_id, row.members]))).toEqual({ [source]: 4, [destination]: 1, [other]: 5 });
  } finally {
    await db.query('DELETE FROM peer_groups WHERE id = ANY($1::uuid[])', [groups]);
    await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [others]);
  }
});
