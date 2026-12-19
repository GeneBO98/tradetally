jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const analyticsController = require('../../src/controllers/analytics.controller');

const overall = (overrides = {}) => ({ n: 20, wins: 10, pnl: 500, avg_win: 100, avg_loss: 100, ...overrides });

describe('analyticsController.buildEdgeInsights', () => {
  test('returns nothing without trades', () => {
    expect(analyticsController.buildEdgeInsights(null)).toEqual([]);
    expect(analyticsController.buildEdgeInsights({ windowDays: 30, overall: overall({ n: 0 }), groups: [] })).toEqual([]);
  });

  // A group of n trades all near `avg`, with spread `sd` (sum and sum of squares).
  const group = (kind, label, n, avg, sd, wins) => ({ kind, label, n, wins, pnl: avg * n, sq: n * (sd * sd + avg * avg) });
  const window = groups => {
    const n = groups.reduce((a, g) => a + g.n, 0);
    return {
      windowDays: 30,
      overall: { n, wins: groups.reduce((a, g) => a + g.wins, 0), pnl: groups.reduce((a, g) => a + g.pnl, 0),
        sq: groups.reduce((a, g) => a + g.sq, 0), avg_win: 100, avg_loss: 100 },
      groups: [...groups].sort((a, b) => b.pnl - a.pnl)
    };
  };

  test('names a symbol or setup only when it stands apart from the rest by more than chance', () => {
    const insights = analyticsController.buildEdgeInsights(window([
      group('strategy', 'Scalper', 40, 60, 40, 32),
      group('symbol', 'AAPL', 60, 0, 40, 30),
      group('symbol', 'TSLA', 40, -50, 40, 8)
    ]));
    expect(insights.map(i => [i.key, i.evidence])).toEqual([
      ['edge:best:strategy:scalper', 'strong'],
      ['edge:leak:symbol:tsla', 'strong']
    ]);
    expect(insights[0].headline).toBe('Your Scalper setup stands out');
    expect(insights[0].body).toContain('in the last 30 days');
    expect(insights[0].body).not.toMatch(/could be chance|A setup|Keep sizing/);
    expect(insights[1].headline).toBe('TSLA trails your other trades');
    expect(insights[1].body).not.toMatch(/pause|Tighten/);
  });

  test('says nothing about a group of a few trades, however good or bad it looks', () => {
    // Three big wins and three big losses: large totals, far too few trades.
    const insights = analyticsController.buildEdgeInsights(window([
      group('symbol', 'NVDA', 3, 900, 50, 3),
      group('symbol', 'SPY', 80, 2, 40, 40),
      group('symbol', 'AMD', 3, -700, 50, 0)
    ]));
    expect(insights.some(i => i.key.startsWith('edge:best') || i.key.startsWith('edge:leak'))).toBe(false);
  });

  test('cautions a winner that only just clears the bar', () => {
    const insights = analyticsController.buildEdgeInsights(window([
      group('symbol', 'MSFT', 12, 40, 40, 8),
      group('symbol', 'SPY', 100, 0, 40, 50)
    ]));
    const best = insights.find(i => i.key === 'edge:best:symbol:msft');
    expect(best.evidence).toBe('weak');
    expect(best.body).toContain('The evidence for this is limited, so it could be chance.');
  });

  test('flags a recent win-rate drop against the earlier trades only when it is beyond chance', () => {
    const drop = analyticsController.buildEdgeInsights({
      windowDays: 30, overall: overall({ n: 40, wins: 10 }), groups: [], baseline: { n: 240, wins: 130 }
    }).find(i => i.key === 'edge:winrate-shift:down');
    expect(drop.headline).toBe('Win rate down to 25% in the last 30 days');
    expect(drop.body).toContain('against 60% of your 200 earlier trades');

    const noise = analyticsController.buildEdgeInsights({
      windowDays: 30, overall: overall({ n: 10, wins: 3 }), groups: [], baseline: { n: 100, wins: 45 }
    });
    expect(noise.some(i => i.key.startsWith('edge:winrate-shift'))).toBe(false);
  });

  test('ignores win-rate shift when the window is the whole range', () => {
    const insights = analyticsController.buildEdgeInsights({
      windowDays: null,
      overall: overall({ n: 10, wins: 3 }),
      groups: [],
      baseline: { n: 100, wins: 55 }
    });
    expect(insights.some(i => i.key.startsWith('edge:winrate-shift'))).toBe(false);
  });

  test('calls out losses larger than wins once there are enough trades', () => {
    const insights = analyticsController.buildEdgeInsights({
      windowDays: 90,
      overall: overall({ avg_win: 50, avg_loss: 120 }),
      groups: []
    });
    expect(insights.map(i => i.key)).toEqual(['edge:payoff:weak']);
    expect(insights[0].body).not.toMatch(/Cap each loss/);
    const few = analyticsController.buildEdgeInsights({ windowDays: 90, overall: overall({ n: 6, avg_win: 50, avg_loss: 120 }), groups: [] });
    expect(few.map(i => i.key)).toEqual(['edge:summary:90']);
  });
});

describe('analyticsController.buildPositionInsights', () => {
  const NOW = Date.parse('2026-11-11T15:00:00Z');
  const pos = (symbol, overrides = {}) => ({
    symbol,
    opened_at: new Date(NOW - 60 * 60 * 1000).toISOString(),
    legs: 1,
    legs_without_stop: 0,
    exposure: 1000,
    ...overrides
  });

  test('respects planned swing holds and formats one hour correctly', () => {
    const opened_at = new Date(NOW - 72 * 3600000).toISOString();
    const insights = analyticsController.buildPositionInsights({
      positions: [pos('AAPL', { opened_at, planned_multi_day: true }), pos('AMD', { opened_at })],
      medianHoldHours: 1.1, now: NOW
    });
    expect(insights.map(i => i.key)).toEqual(['position:aging:amd']);
    expect(insights[0].body).toContain('is 1 hour.');
  });

  test('flags a day-trade carried overnight', () => {
    const insights = analyticsController.buildPositionInsights({
      positions: [pos('NVDA', { opened_at: new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString() })],
      medianHoldHours: 0.5,
      now: NOW
    });
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({ type: 'position', key: 'position:aging:nvda', headline: 'NVDA has been open 3 days' });
    expect(insights[0].body).toContain('30 minutes');
  });

  test('flags open positions with no stop', () => {
    const insights = analyticsController.buildPositionInsights({
      positions: [pos('MSFT', { legs_without_stop: 1 }), pos('AMD', { legs_without_stop: 1 }), pos('SPY')],
      now: NOW
    });
    const noStop = insights.find(i => i.key === 'position:nostop');
    expect(noStop.key).toBe('position:nostop');
    expect(noStop.body).toContain('AMD, MSFT');
    expect(noStop.headline).toBe('2 open positions have no stop recorded');
  });

  test('flags exposure concentrated in one symbol', () => {
    const insights = analyticsController.buildPositionInsights({
      positions: [pos('TSLA', { exposure: 8000 }), pos('AAPL'), pos('SPY')],
      now: NOW
    });
    expect(insights.map(i => i.key)).toEqual(['position:concentration:tsla']);
    expect(insights[0].headline).toBe('TSLA is 80% of your open exposure');
  });
});
