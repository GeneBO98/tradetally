jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const { buildEpisodes, winLoss, holdTimes, sizeAfterWins } = require('../../src/services/behaviorStoryService');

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
