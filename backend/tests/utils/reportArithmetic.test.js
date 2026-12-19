jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
const db = require('../../src/config/database');
const gemini = require('../../src/utils/gemini');
const { applyTradeGrouping } = require('../../src/utils/csv/grouping');
const { attachNativeTradePrices } = require('../../src/utils/tradePriceDisplay');
const { scaleMoneyLabel } = require('../../src/utils/displayCurrency');
const { pickHighlight } = require('../../src/services/weeklyDigest/insights');
const { buildPrompt } = require('../../src/services/weeklyDigest/aiRecap');
const Wrapped = require('../../src/services/yearWrappedService');

test('open groups use combined entry notional once and preserve zero-priced exits', () => {
  const lots = [100, 200].map((entryPrice, i) => ({ symbol: 'XYZ', side: 'long', quantity: 2,
    entryTime: new Date(100000 + i * 60000).toISOString(), entryPrice, pnl: 15 }));
  const settings = { timeGapMinutes: 5 };
  expect(applyTradeGrouping(lots, settings)[0]).toMatchObject({ quantity: 4, entryPrice: 150, pnl: 30, pnlPercent: 5 });
  const expired = lots.map(t => ({ ...t, exitPrice: 0, exitTime: '2026-02-01', instrumentType: 'option' }));
  expect(applyTradeGrouping(expired, settings)[0]).toMatchObject({ exitPrice: 0, pnl: -60000, pnlPercent: -100 });
});

test('native currency and displayed magnitude labels preserve scale', () => {
  const trade = { original_currency: 'CAD', original_entry_price_currency: 12, entry_price: 8, exit_price: 10 };
  attachNativeTradePrices(trade);
  expect(trade.native_prices).toMatchObject({ entry_price: 12, exit_price: 15 });
  expect(scaleMoneyLabel('$500-$1M-$2B', 2, '£')).toBe('£1K-£2M-£4B');
});

test('recaps and broker statistics count realized observations, including flat outcomes', () => {
  const agg = { tradeCount: 4, winCount: 1, totalPnL: -20, grossWins: 20, grossLosses: -40,
    topLossPnL: -36, topLossSymbol: 'ABC' };
  const trades = [20, -36, -4, 0, null].map(pnl => ({ broker: 'ibkr', pnl,
    entry_time: '2026-02-01T10:00Z', exit_time: '2026-02-01T10:30Z' }));
  const prompt = buildPrompt(agg, trades);
  expect(prompt).toContain('Win rate: 25%');
  expect(prompt).toContain('Profit factor: 0.50');
  expect(prompt).toContain('hold=30m');
  expect(pickHighlight(agg, {}).headline).toContain('90%');
  expect(gemini.analyzeBrokerPerformance(trades).ibkr).toEqual({ trades: 4, wins: 1, pnl: -20, winRate: 25 });
  expect(gemini.calculateAverage([0, '10', null, 'bad'])).toBe(5);
  expect(gemini.calculateAverageHoldTime(trades)).toBe('30 minutes');
});

test.each([[120, '2 hours'], [2880, '2 days']])('hold durations ignore invalid dates for %i minutes', (minutes, label) => {
  expect(gemini.calculateAverageHoldTime([{ entry_time: 0, exit_time: minutes * 60000 },
    { entry_time: 'invalid', exit_time: 10 }, { entry_time: 20, exit_time: 10 }])).toBe(label);
});

test('annual discipline percentages ignore untracked plans and ungraded trades', async () => {
  db.query.mockResolvedValueOnce({ rows: [{ plan_tracked: '4', plan_followed: '3' }] })
    .mockResolvedValueOnce({ rows: [{ grade: 'A+', trade_count: 2 }, { grade: 'F', trade_count: 3 }, { grade: null, trade_count: 4 }] })
    .mockResolvedValueOnce({ rows: [] });
  expect(await Wrapped.getJournalAndDiscipline('u', 2025)).toMatchObject({
    planFollowedRate: 75, qualityGrades: { gradedTrades: 5, topGradeRate: 40 }
  });
});

test('income statements preserve reported zeros and distinguish missing profit from breakeven', async () => {
  const financials = require('../../src/services/fundamentalDataService');
  const investments = require('../../src/controllers/investments.controller');
  const data = jest.spyOn(financials, 'getFinancials').mockResolvedValue(
    [100, 0, null, 100].map((netIncome, i) => ({ netIncome, sharesOutstanding: 100, sharesBasic: 50,
      sharesDiluted: i === 3 ? '0' : 200, eps: i === 3 ? 0 : null, year: 2025 - i, currency: 'USD' })));
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  try {
    await investments.getStatement({ user: { id: 'me' }, params: { type: 'income-statement', symbol: 'ABC' }, query: {} }, res);
    expect(res.json.mock.calls[0][0].data.map(p => [p.eps, p.epsBasic, p.epsDiluted])).toEqual([
      [1, 2, 0.5], [0, 0, 0], [null, null, null], [0, 2, null]
    ]);
  } finally {
    data.mockRestore();
  }
});

test('holdings totals exclude unpriced losses and allocate only known value', async () => {
  const holdings = require('../../src/services/holdingsService');
  const prices = require('../../src/utils/finnhub');
  const lots = [{ symbol: 'ABC', totalShares: 2, totalCostBasis: 100, currentValue: 120, totalDividendsReceived: 3 },
    { symbol: 'XYZ', totalCostBasis: 500, currentValue: null }];
  const summary = await holdings.getPortfolioSummary('u', lots);
  expect(summary).toMatchObject({ totalValue: 120, totalCostBasis: 600, unrealizedPnL: 20,
    unrealizedPnLPercent: 20, totalReturn: 23 });
  expect(summary.allocation.map(p => p.percent)).toEqual([100, 0]);
  prices.isCryptoSymbol = () => false;
  prices.getQuote = jest.fn().mockResolvedValue({ c: 60 });
  const get = jest.spyOn(holdings, 'getHolding').mockResolvedValue(lots[0]);
  try {
    await holdings.refreshHoldingPrice('u', 'h');
    expect(db.query.mock.calls.at(-1)[1]).toEqual(['h', 'u', 60, 120, 20, 20]);
  } finally {
    get.mockRestore();
  }
});

test('Databento quote units and chart gaps use epoch seconds', async () => {
  const feed = require('../../src/utils/databento');
  const start = new Date('2026-02-02T14:00Z');
  const end = new Date('2026-02-02T14:30Z');
  const seconds = start.getTime() / 1000;
  const records = [1, 1e3, 1e6, 1e9].map((scale, i) => ({ ts_event: String((seconds + 60 * i) * scale),
    open: 1e9, close: 1.5e9, low: 0.5e9, high: 2e9, volume: '10' }));
  const fetch = jest.spyOn(feed, 'makeRequest').mockResolvedValue(records);
  try {
    const candles = await feed.getFuturesCandles('ES', start, end);
    expect(candles.map(c => c.time)).toEqual([seconds, seconds + 60, seconds + 120, seconds + 180]);
    expect(candles[0]).toMatchObject({ open: 1, close: 1.5, low: 0.5, high: 2, volume: 10 });
    expect((await feed.getTradeChartData('ES', start, end)).marketHoursWarning).toContain('27 minutes');
    fetch.mockResolvedValue([{ ...records[0], ts_event: seconds + 600 }]);
    expect((await feed.getTradeChartData('ES', start, end)).marketHoursWarning).toContain('10 minutes');
  } finally {
    fetch.mockRestore();
  }
});

test('planned R uses the furthest valid target without treating an absent short target as zero', () => {
  const adherence = require('../../src/services/playbookAdherence.service');
  const short = { side: 'short', entry_price: '100', stop_loss: '105', take_profit: null,
    take_profit_targets: [{ price: 95 }, { price: '85' }, { price: null }] };
  expect(adherence.calculatePlannedTargetR(short)).toBe(3);
  expect(adherence.calculatePlannedTargetR({ ...short, take_profit_targets: [] })).toBeNull();
  expect(adherence.calculatePlannedTargetR({ side: 'long', entry_price: 100, stop_loss: null, take_profit: 150 })).toBeNull();
  expect(adherence.calculatePlannedTargetR({ side: 'long', entry_price: 100, stop_loss: '90', take_profit: '124' })).toBe(2.4);
});

test('payoff summaries use opposite ratios for strong wins and excess losses', () => {
  const analytics = require('../../src/controllers/analytics.controller');
  const edge = require('../../src/services/edgeReportService');
  const wins = analytics.buildEdgeInsights({ overall: { n: 40, wins: 20, pnl: 2000, avg_win: 200, avg_loss: 100 }, groups: [] });
  expect(wins.find(i => i.key === 'edge:payoff:strong').headline).toContain('2.0x');
  const leak = edge.pickLeak({ symbols: [], strategies: [] }, { avg_loss: -250, avg_win: 100, losing_trades: 10 }, []);
  expect(leak.total_pnl).toBe(-1500);
  expect(leak.description).toContain('2.5x');
});

test('calendar revenue and AI amounts format millions without scaling EPS', () => {
  const calendar = require('../../src/services/calendarFeedService');
  const chat = require('../../src/services/aiChatContext');
  expect(chat.bigMoney(-1250000, 'EUR')).toBe('-1.25M EUR');
  const event = calendar.buildEarningsEvent({ symbol: 'ABC', revenue_estimate: 12500000, eps_estimate: '1.05' },
    { watchlists: [] }, { frontendUrl: 'https://example.org', uidKey: 'test' });
  expect(event.description).toContain('$12.5M');
  expect(event.description).toContain('EPS estimate: 1.05');
});

test('company sentiment divides positive minus negative by all valid articles', async () => {
  const service = require('../../src/services/newsEnrichmentService');
  const feed = require('../../src/utils/finnhub');
  feed.getCompanyNews = jest.fn().mockResolvedValue(['strong', 'strong', 'loss', 'neutral', ''].map(headline => ({ headline, datetime: 1767355200 })));
  jest.spyOn(service, 'analyzeSentiment').mockImplementation(text => ({ strong: 'positive', loss: 'negative' }[text.trim()] || 'neutral'));
  jest.spyOn(service, 'cacheLegacyNews').mockResolvedValue();
  try {
    await expect(service.fetchNewsFromAPI('XYZ', '2026-01-02')).resolves.toMatchObject({ news_sentiment: 0.25, news_count: 4 });
  } finally {
    jest.restoreAllMocks();
    delete feed.getCompanyNews;
  }
});

test('login streaks count calendar days across the spring daylight-saving change', async () => {
  const today = jest.spyOn(Wrapped, 'getUserLocalDateString').mockReturnValue('2026-03-10');
  db.query.mockReset().mockResolvedValueOnce({
    rows: ['2026-03-09', '2026-03-08', '2026-03-07', '2026-03-03'].map(login_date => ({ login_date }))
  }).mockResolvedValue({ rows: [] });
  try {
    await Wrapped.updateLoginStreaks('me', 'America/Chicago');
    expect(db.query.mock.calls[1][1].slice(1, 3)).toEqual([3, 3]);
  } finally {
    today.mockRestore();
  }
});

test('year-end banner uses the previous trading year in January and reads its cached results', async () => {
  const parts = jest.spyOn(Wrapped, 'getUserLocalDateParts').mockReturnValue({ year: 2026, month: 1, day: 4 });
  const data = { schemaVersion: Wrapped.SCHEMA_VERSION, year: 2025 };
  db.query.mockReset().mockImplementation(async sql => {
    if (sql.includes('FROM year_wrapped_data')) return { rows: [{ generated_at: '2026-01-01', data }] };
    return { rows: [{ count: 1, timezone: 'UTC', closed_trades: 10, created_at: '2025-01-01' }] };
  });
  try {
    expect(await Wrapped.shouldShowBanner('me')).toEqual({ show: true, year: 2025 });
    expect(await Wrapped.getYearWrapped('me', 2025)).toEqual(data);
  } finally {
    parts.mockRestore();
  }
});

test('weekly challenges use the ISO week year across December and January', async () => {
  const challenges = require('../../src/services/challengeService');
  db.query.mockReset().mockResolvedValue({ rows: [] });
  await challenges.ensureCurrentChallenges(new Date('2025-12-31T12:00Z'));
  const week = db.query.mock.calls.find(([, values]) => values[0].startsWith('weekly_'))[1];
  expect(week[0]).toMatch(/2026-W01$/);
  expect(week[4].toISOString().slice(0, 10)).toBe('2025-12-29');
  expect(week[5].toISOString().slice(0, 10)).toBe('2026-01-05');
});

test.each([[90, '1h 30m'], [2880, '2d']])('share card formats a %i minute hold', (minutes, label) => {
  const { buildTradeCardSvg } = require('../../src/services/shareCardImageService');
  const entry_time = '2026-01-01T23:30Z';
  const svg = buildTradeCardSvg({ symbol: 'XYZ', entry_time, exit_time: new Date(Date.parse(entry_time) + minutes * 60000),
    entry_price: 25, exit_price: 26, pnl: 1 });
  expect(svg).toContain(label);
});

test('dashboard averages numeric ranks and excludes unranked leaderboards', async () => {
  const controller = require('../../src/controllers/gamification.controller');
  const achievements = require('../../src/services/achievementService');
  const rankings = require('../../src/services/leaderboardService');
  jest.spyOn(achievements, 'getUserStats').mockResolvedValue({});
  jest.spyOn(rankings, 'getUserRankings').mockResolvedValue([{ rank: '12' }, { rank: '4' }, { rank: null }]);
  db.query.mockReset().mockResolvedValue({ rows: [{}] });
  const res = { json: jest.fn() };
  try {
    await controller.getDashboard({ user: { id: 'me' } }, res, err => { throw err; });
    expect(res.json.mock.calls[0][0].data.stats.rank).toBe(8);
  } finally {
    jest.restoreAllMocks();
  }
});
