jest.mock('../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../../src/utils/aiService', () => ({ generateResponse: jest.fn() }));
jest.mock('../../src/utils/displayCurrency', () => ({ convertForDisplay: jest.fn(async (_req, body) => body) }));

const db = require('../../src/config/database');
const aiService = require('../../src/utils/aiService');
const health = require('../../src/controllers/health.controller');

// n days with the given sleep and a P&L that wobbles around `pnl`.
const days = (n, sleep, pnl, spread = 40) => Array.from({ length: n }, (_, i) => ({
  sleep_hours: sleep, total_pnl: pnl + (i % 2 ? spread : -spread), win_rate: 50, heart_rate_variability: null
}));

describe('health insights evidence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [] });
  });

  it('reports no sleep link from a handful of days, however large the gap', () => {
    expect(health.analyzeSleepCorrelation([...days(4, 8, 300), ...days(4, 5, -200)])).toBeNull();
  });

  it('describes a well-supported sleep gap as a link, with confidence from the grade', () => {
    const insight = health.analyzeSleepCorrelation([...days(30, 8, 200), ...days(30, 5, -100)]);
    expect(insight.title).toBe('Better days after 7+ hours of sleep');
    expect(insight.confidence).toBe(0.8);
    expect(insight.description).toContain('$200.00 across 30 days');
    expect(insight.description).toContain('not proof that one causes the other');
    expect(insight.title + insight.description).not.toMatch(/affects|emotional|stress management/i);
  });

  it('marks a gap with only limited support as such', () => {
    const insight = health.analyzeSleepCorrelation([...days(10, 8, 60, 50), ...days(10, 5, 0, 50)]);
    expect(insight.confidence).toBe(0.5);
    expect(insight.description).toContain('could be chance');
  });

  it('never praises emotional control, and shows the no-link note without calling the AI', async () => {
    db.query.mockImplementation(async (sql) => sql.includes('heart_rate IS NOT NULL')
      ? { rows: [
        ...Array.from({ length: 12 }, () => ({ pnl: 300, heart_rate: 80 })),
        ...Array.from({ length: 12 }, () => ({ pnl: -300, heart_rate: 80 }))
      ] }
      : { rows: [] });
    const insights = await health.generateInsights('user-1', days(3, 8, 100));
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({ type: 'insufficient_data', title: 'No clear link yet', confidence: 0 });
    expect(aiService.generateResponse).not.toHaveBeenCalled();
  });

  it('lets the AI reword a graded insight but keeps the computed text when it adds a cause or number', async () => {
    const correlations = [...days(30, 8, 200), ...days(30, 5, -100)];
    aiService.generateResponse.mockResolvedValueOnce(JSON.stringify([
      'Across 30 days after 7+ hours of sleep your average day was $200.00, against -$100.00 on 30 shorter nights. Keep logging sleep to see if it holds.'
    ]));
    const [reworded] = await health.generateInsights('user-1', correlations);
    expect(reworded.description).toMatch(/^Across 30 days/);
    expect(reworded.description).toContain('not proof that one causes the other');
    expect(reworded).not.toHaveProperty('facts');

    aiService.generateResponse.mockResolvedValueOnce(JSON.stringify([
      'Sleep clearly boosts your profits by 300%, so poor sleep and fear are costing you.'
    ]));
    const [kept] = await health.generateInsights('user-1', correlations);
    expect(kept.description).toMatch(/^Your average day was \$200\.00/);
  });

  it('grades over 180 days but returns only the requested range', async () => {
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    db.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM health_data')) {
        return { rows: [
          { date: '2026-07-01', data_type: 'sleep', value: 8, metadata: {} },
          { date: '2026-12-10', data_type: 'sleep', value: 8, metadata: {} }
        ] };
      }
      if (sql.includes('GROUP BY DATE(trade_date)')) {
        return { rows: [
          { trade_date: '2026-07-01', total_pnl: 50, total_trades: 1, avg_pnl: 50, wins: 1 },
          { trade_date: '2026-12-10', total_pnl: 20, total_trades: 1, avg_pnl: 20, wins: 1 }
        ] };
      }
      return { rows: [] };
    });

    await health.analyzeCorrelations({ user: { id: 'user-1' }, body: { startDate: '2026-11-18', endDate: '2026-12-18' } }, res);

    const healthCall = db.query.mock.calls.find(([sql]) => sql.includes('FROM health_data'));
    expect(healthCall[1][1]).toBe('2026-06-21');
    const body = res.json.mock.calls[0][0];
    expect(body.data.correlations.map(c => c.date)).toEqual(['2026-12-10']);
    expect(body.data.summary.tradingDays).toBe(1);
  });
});

test('heart-rate variability strings are averaged numerically before separating days', () => {
  const rows = Array.from({ length: 60 }, (_, n) => ({
    heart_rate_variability: n < 30 ? '40' : '60', win_rate: (n < 30 ? 30 : 70) + n % 3
  }));
  const insight = health.analyzeHeartRateCorrelation(rows);
  expect(insight.facts).toContain('71% on 30 days');
  expect(insight.facts).toContain('50 ms average');
  expect(insight.facts).toContain('31% on 30 days');
});
