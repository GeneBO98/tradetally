jest.mock('../../src/config/database', () => ({}));
const { activity, recap, recentMonths, shift } = require('../../src/services/practiceRewards');
const fixture = () => ({ today: '2026-12-20', diary: [], reviews: [], events: [], trades: [], awards: [] });
const days = (n, start = '2026-11-01') => Array.from({ length: n }, (_, i) => shift(start, i));

test('counts unique diary days, ignores trades on tagged days, and bridges weekends', () => {
  const data = fixture();
  data.diary = days(42).map((date) => ({ date, lesson: true, tags: ['no-trade', 'weekly-review'] }));
  data.diary.push(data.diary.at(-1));
  data.trades = [{ opened: '2026-11-03', closed: '2026-11-04' }];
  const { metrics } = activity(data);
  expect(metrics.patience_pays).toBe(40);
  expect(metrics.student_game).toBe(7);
  expect(metrics.consistency_key).toBe(30);
  expect(metrics.season_winter).toBe(12);
  expect(metrics.hidden_reset).toBe(1);
});

test('one account, completed days, analyzed entries and event breaks', () => {
  const data = fixture();
  data.trades = days(31).map((date) => ({
    opened: date,
    closed: date,
    account: 'x',
    cap: 100,
    pnl: -100,
    since: '2026-01-01',
    analyzed: true,
  }));
  expect(activity(data).metrics.ice_cold).toBe(31);
  data.trades[15].analyzed = false;
  data.trades.push({ ...data.trades[15], pnl: -0.01 });
  data.events = [{ date: data.trades[27].opened }];
  expect(activity(data).metrics).toMatchObject({ ice_cold: 15, capital_protector: 15 });
  data.trades[31].account = 'y';
  expect(activity(data).metrics.capital_protector).toBe(31);
});

test('discipline uses last 100 reviews, not just successful ones', () => {
  const data = fixture();
  data.reviews = Array.from({ length: 101 }, (_, i) => ({
    date: data.today,
    book: i % 2,
    loss: true,
    notes: true,
    followed: i >= 5,
  }));
  expect(activity(data).metrics).toMatchObject({
    discipline_100: 100,
    know_edge: 51,
    self_aware: 101,
    process_profit: 96,
  });
  data.reviews[5].followed = false;
  expect(activity(data).metrics.discipline_100).toBeLessThan(100);
});

test('quests rotate on Monday and every set has a diary-only completion path', () => {
  for (const today of ['2026-12-20', '2026-12-27', '2027-01-03']) {
    const data = fixture();
    data.today = today;
    data.diary = days(7, shift(today, -6)).map((date) => ({ date, lesson: true, tags: ['weekly-review'] }));
    const report = activity(data);
    expect(report.week).toBe(shift(today, -6));
    expect(report.quests.every((q) => q.value === q.goal)).toBe(true);
    data.today = shift(today, 1);
    expect(activity(data).quests.every((q) => q.value === 0)).toBe(true);
  }
});

test('monthly records compare distinct days across the year boundary', () => {
  const data = fixture();
  data.diary = ['2025-12-12', '2025-12-12', '2026-01-01', '2026-01-02'].map((date) => ({ date }));
  expect(recap(data, '2026-01')).toMatchObject({ days: 2, change: 1, record: true });
});

test('pre-aggregated tradeDays and accountDays match raw trades semantics', () => {
  const data = fixture();
  data.diary = days(10).map((date) => ({ date, lesson: true, tags: ['no-trade'] }));
  data.tradeDays = [
    { date: '2026-11-01', is_entry: true, analyzed: true },
    { date: '2026-11-02', is_entry: true, analyzed: true },
    { date: '2026-11-03', is_entry: true, analyzed: false },
    { date: '2026-11-04', is_entry: false, analyzed: true },
  ];
  data.accountDays = [
    { account: 'a1', closed: '2026-11-01', cap: 100, total: -50 },
    { account: 'a1', closed: '2026-11-02', cap: 100, total: -100 },
    { account: 'a1', closed: '2026-11-03', cap: 100, total: null },
    { account: 'a1', closed: '2026-11-04', cap: 100, total: 25 },
  ];
  const { metrics } = activity(data);
  expect(metrics.patience_pays).toBe(6);
  expect(metrics.ice_cold).toBe(2);
  expect(metrics.capital_protector).toBe(2);
});

test('discipline_100 does not report fake progress when zero plans were followed', () => {
  const data = fixture();
  data.reviews = Array.from({ length: 10 }, () => ({
    date: data.today,
    book: 1,
    loss: false,
    notes: false,
    followed: false,
  }));
  expect(activity(data).metrics.discipline_100).toBe(0);
});

test('previousQuests provides a Monday grace window for last week', () => {
  const data = fixture();
  // Monday Dec 21, 2026: previous week is Dec 14..Dec 20.
  data.today = '2026-12-21';
  data.diary = days(7, '2026-12-14').map((date) => ({ date, lesson: true, tags: ['weekly-review'] }));
  const report = activity(data);
  expect(report.week).toBe('2026-12-21');
  expect(report.previousWeek).toBe('2026-12-14');
  expect(report.quests.every((q) => q.value === 0)).toBe(true);
  expect(report.previousQuests.every((q) => q.value === q.goal)).toBe(true);
});

test('all_four_seasons, risk_first, and bounce_back metrics calculate accurately', () => {
  const data = fixture();
  data.diary = [
    ...days(10, '2026-01-01'),
    ...days(10, '2026-04-01'),
    ...days(10, '2026-07-01'),
    ...days(10, '2026-10-01'),
    '2026-11-10',
  ].map((date) => ({ date, lesson: date === '2026-11-10', tags: [] }));
  data.trades = [
    ...days(25, '2026-10-01').map((date) => ({ opened: date, closed: date, pnl: 50, hasStop: true, analyzed: true })),
    { opened: '2026-11-10', closed: '2026-11-10', pnl: -120, hasStop: false, analyzed: true },
  ];
  // Reviews are ordered DESC (newest first), matching SQL query order.
  data.reviews = [
    { date: '2026-11-12', book: 1, loss: false, notes: false, followed: true },
    { date: '2026-11-09', book: 1, loss: true, notes: false, followed: false },
  ];
  const { metrics } = activity(data);
  expect(metrics.all_four_seasons).toBe(4);
  expect(metrics.risk_first).toBe(25);
  // A losing trade reviewed on a net-green day must not trigger bounce_back.
  const greenDayData = fixture();
  greenDayData.diary = [{ date: '2026-11-10', lesson: true, tags: [] }];
  greenDayData.trades = [
    { opened: '2026-11-10', closed: '2026-11-10', pnl: -50, hasStop: true, analyzed: true },
    { opened: '2026-11-10', closed: '2026-11-10', pnl: 200, hasStop: true, analyzed: true },
  ];
  greenDayData.reviews = [
    { date: '2026-11-12', book: 1, loss: false, notes: false, followed: true },
    { date: '2026-11-10', book: 1, loss: true, notes: false, followed: false },
  ];
  expect(activity(greenDayData).metrics.bounce_back).toBe(0);
});

test('recentMonths includes active history up to 12 months and requires prior history for personal best', () => {
  const data = fixture();
  data.today = '2026-12-15';
  data.diary = [{ date: '2026-06-05' }, { date: '2026-12-01' }, { date: '2026-12-02' }];
  const months = recentMonths(data, 12);
  expect(months.map((m) => m.month)).toEqual(['2026-12', '2026-11', '2026-06']);
  expect(months[0].record).toBe(true);
  expect(months[2].record).toBe(false);
});
