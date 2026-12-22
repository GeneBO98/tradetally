jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const { buildEpisodes, winLoss, holdTimes, sizeAfterWins, bigLosses, tradingStyle } = require('../../src/services/behaviorStoryService');

const at = minutes => new Date(Date.UTC(2026, 0, 5, 15, minutes)).toISOString();
const position = (id, enter, exit, pnl, extra = {}) => ({
  id, trade_ids: [id], symbol: 'ABC', side: 'long', entry_time: at(enter), exit_time: at(exit), pnl,
  position_size: 1000, hold_time_minutes: exit - enter, ...extra
});
const event = (trigger, ...followUps) => ({ trigger, revengeTrades: followUps.map(p => ({ id: p.id, position: p })) });
const options = { pnlOf: p => p.pnl, timezone: 'UTC' };

describe('episodes', () => {
  // The middle trade both follows the first loss and triggers the next event.
  const a = position('a', 0, 5, -500);
  const b = position('b', 8, 10, -600);
  const c = position('c', 12, 14, 50);

  test('overlapping events become one episode that counts each trade once', () => {
    const episodes = buildEpisodes([event(a, b, c), event(b, c)], () => true, options);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ first_loss_pnl: -500, follow_up_pnl: -550, follow_up_count: 2, minutes: 7, session_date: '2026-01-05' });
    expect(episodes[0].trades.map(t => [t.id, t.follow_up])).toEqual([['a', false], ['b', true], ['c', true]]);
  });

  test('an event that links two earlier episodes merges them', () => {
    const d = position('d', 3, 6, -700);
    const episodes = buildEpisodes([event(a, b), event(d, c), event(b, c)], () => true, options);
    expect(episodes).toHaveLength(1);
    expect(episodes[0].follow_up_count).toBe(2);
  });

  test('unrelated events stay apart, newest first', () => {
    const later = [position('x', 300, 305, -900), position('y', 310, 312, -10)];
    expect(buildEpisodes([event(a, b), event(...later)], () => true, options).map(e => e.id)).toEqual(['x', 'a']);
  });

  test('leaves out re-entries the filters exclude', () => {
    expect(buildEpisodes([event(a, b, c)], p => p.id === 'c', options)[0]).toMatchObject({ follow_up_count: 1, follow_up_pnl: 50 });
    expect(buildEpisodes([event(a, b)], () => false, options)).toEqual([]);
  });

  test('a half cent loss rounds the way trade pages round it', () => {
    expect(buildEpisodes([event(position('a', 0, 5, -1234.565), b)], () => true, options)[0].first_loss_pnl).toBe(-1234.57);
  });
});

test('break-even win rate agrees with the sign of net P&L', () => {
  const facts = winLoss([100, 100, -300, 0].map((pnl, i) => position(String(i), i, i + 1, pnl)));
  expect(facts).toMatchObject({ wins: 2, losses: 1, net_pnl: -100, avg_win: 100, avg_loss: 300, break_even_win_rate: 0.75 });
  expect(facts.win_rate).toBeLessThan(facts.break_even_win_rate);
  expect(winLoss([])).toMatchObject({ avg_win: null, avg_loss: null, win_rate: null, break_even_win_rate: null });
});

test('one position held for years does not decide the hold time comparison', () => {
  const winners = Array.from({ length: 20 }, (_, i) => position(`w${i}`, i, i + 2, 10));
  const losers = Array.from({ length: 20 }, (_, i) => position(`l${i}`, i, i + 2, -10));
  losers[0].hold_time_minutes = 1e6;
  expect(holdTimes([...winners, ...losers])).toMatchObject({ winner_minutes: 2, loser_minutes: 2, direction: 'same' });
});

describe('size after wins', () => {
  // Repeats: three wins, then a loss that is `factor` times the usual size.
  const history = (factor, grow = 1) => Array.from({ length: 160 }, (_, i) =>
    position(String(i), i * 2, i * 2 + 1, i % 4 === 3 ? -50 : 20, { position_size: 1000 * grow ** i * (i % 4 === 3 ? factor : 1) }));

  test('finds larger trades after three wins', () => {
    const facts = sizeAfterWins(history(3));
    expect(facts).toMatchObject({ streak_length: 3, direction: 'higher', strength: 'strong', size_ratio: 3 });
    expect(facts.net_pnl).toBeLessThan(0);
  });

  test('steady account growth is not a habit', () => {
    expect(sizeAfterWins(history(1, 1.02)).direction).toBe('same');
  });

  test('a win still open at entry does not count toward the run', () => {
    const open = [0, 1, 2].map(i => position(`o${i}`, i, 500, 10));
    const rest = Array.from({ length: 10 }, (_, i) => position(`r${i}`, 10 + i, 600, 10));
    expect(sizeAfterWins([...open, ...rest]).trade_count).toBe(0);
  });
});

describe('big losses', () => {
  const rule = { minLossDollars: 400, triggerLossPercent: 5 };
  const after = (trade, minutes) => ({ id: trade.id, position: trade, minutes_after_loss: minutes });
  const detection = events => ({ events, accountSize: null, sensitivity: 'medium', description: { full: 'The rule.', rule } });
  const a = position('a', 0, 5, -500);
  const b = position('b', 8, 10, -600);
  const c = position('c', 12, 14, 50);
  const d = position('d', 20, 21, -700);
  const all = [a, b, c, d, position('small', 30, 31, -20)];

  test('counts each re-entry once and only the losses that were followed', () => {
    const events = [
      { trigger: a, revengeTrades: [after(b, 3), after(c, 7)] },
      { trigger: b, revengeTrades: [after(c, 2)] }
    ];
    expect(bigLosses(all, detection(events), 'UTC')).toEqual({
      count: 3, followed: 2, trade_count: 2, lost_count: 1, follow_up_pnl: -550,
      first_reentry_minutes: 2.5, day_count: 1, last_date: '2026-01-05', sensitivity: 'medium', rule: 'The rule.'
    });
  });

  test('judges size in the traded currency but reports converted money', () => {
    const yen = [{ ...a, native_pnl: -500, pnl: -3 }, { ...b, native_pnl: -20, pnl: -600 }];
    const result = bigLosses(yen, detection([{ trigger: yen[0], revengeTrades: [after(yen[1], 3)] }]), 'UTC');
    expect(result).toMatchObject({ count: 1, followed: 1, follow_up_pnl: -600 });
  });

  test('a loss outside the filters is not counted, but its re-entry is', () => {
    const events = [{ trigger: a, revengeTrades: [after(b, 3)] }];
    expect(bigLosses([b], detection(events), 'UTC')).toMatchObject({ count: 1, followed: 0, trade_count: 1, first_reentry_minutes: null });
    expect(bigLosses([a], detection(events), 'UTC')).toMatchObject({ count: 1, followed: 0, trade_count: 0, last_date: null });
  });

  test('days follow the trader\'s timezone', () => {
    const late = { ...b, entry_time: '2026-01-06T03:00:00Z' };
    expect(bigLosses([a, late], detection([{ trigger: a, revengeTrades: [after(late, 3)] }]), 'America/New_York').last_date).toBe('2026-01-05');
  });
});

describe('trading style', () => {
  test('each trade falls in one hold time range, starting at its lower bound', () => {
    const style = tradingStyle([14.99, 15, 239, 240, 1439, 1440, 10079, 10080].map((hold_time_minutes, i) =>
      position(String(i), 0, 1, i % 2 ? 10 : -10, { hold_time_minutes })), 'UTC');
    expect(style.hold_bands.map(band => [band.hold_time, band.trade_count])).toEqual([
      ['< 15 min', 1], ['15 min-4 hours', 2], ['4-24 hours', 2], ['1-7 days', 2], ['1+ weeks', 1]
    ]);
    expect(style.hold_bands[1]).toMatchObject({ wins: 1, losses: 1, net_pnl: 0, win_rate: 0.5 });
  });

  test('counts days traded and ignores positions with no usable size', () => {
    const trades = [100, 200, 300, 400, 500, 0].map((position_size, i) => position(String(i), 0, 1, 10, {
      position_size, entry_time: `2026-01-0${i < 4 ? 5 : 6}T15:00:00Z`
    }));
    expect(tradingStyle(trades, 'UTC')).toMatchObject({
      active_days: 2, trades_per_active_day: 3, median_hold_minutes: 1, usual_size: 300, low_size: 200, high_size: 400
    });
  });

  test('has nothing to say without trades', () => {
    expect(tradingStyle([], 'UTC')).toMatchObject({ active_days: 0, trades_per_active_day: null, median_hold_minutes: null, usual_size: null });
  });
});
