jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ hasFeatureAccess: jest.fn(async () => true) }));
jest.mock('../../src/services/behavioralAnalysisPositionService', () => ({ getCompletedPositions: jest.fn() }));

const db = require('../../src/config/database');
const BehavioralAnalysisPositionService = require('../../src/services/behavioralAnalysisPositionService');
const RevengeTradeDetector = require('../../src/services/revengeTradeDetector');

const LOSS = {
  id: 'loss-1',
  trade_ids: ['loss-1'],
  symbol: 'NVDA',
  underlying_symbol: 'NVDA',
  entry_time: '2026-06-01T14:00:00.000Z',
  exit_time: '2026-06-01T14:10:00.000Z',
  pnl: -600,
  position_size: 1000
};

function settings(overrides = {}) {
  return {
    revenge_trading_enabled: true,
    revenge_trading_sensitivity: 'medium',
    cooling_period_minutes: 45,
    enable_trade_blocking: false,
    ...overrides
  };
}

function routeQueries(userSettings = settings()) {
  db.query.mockImplementation(async (sql) => {
    if (String(sql).includes('FROM behavioral_settings')) return { rows: [userSettings] };
    return { rows: [] };
  });
}

// The Add Trade form sends camelCase fields
const draft = entryTime => ({ symbol: 'nvda', entryTime, entryPrice: 100, quantity: 10, side: 'long' });

describe('RevengeTradeDetector live check', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    BehavioralAnalysisPositionService.getCompletedPositions.mockResolvedValue([LOSS]);
    routeQueries();
  });

  test('flags an entry by its own entry time and never writes events or patterns', async () => {
    const result = await RevengeTradeDetector.analyzeNewTrade('user-1', draft('2026-06-01T14:40:00.000Z'));

    expect(result.isRevengeTrading).toBe(true);
    expect(result.trigger).toMatchObject({ triggerTradeId: 'loss-1', minutesAfterLoss: 30, sameSymbol: true, sensitivity: 'medium' });
    expect(result.alerts[0].title).toBe('Revenge trade');
    expect(result.alerts[0].message).toContain('30 minutes after a $600 loss on NVDA');
    expect(result.recommendedCoolingPeriod).toBe(45);

    const writes = db.query.mock.calls.map(([sql]) => String(sql)).filter(sql => /INSERT|UPDATE|DELETE/.test(sql));
    expect(writes).toEqual([]);
  });

  test('uses the sensitivity windows, not the current clock', async () => {
    const late = draft('2026-06-01T16:30:00.000Z'); // 140 min after the loss
    expect((await RevengeTradeDetector.analyzeNewTrade('user-1', late)).isRevengeTrading).toBe(false);

    routeQueries(settings({ revenge_trading_sensitivity: 'high' }));
    expect((await RevengeTradeDetector.analyzeNewTrade('user-1', late)).isRevengeTrading).toBe(true);
  });

  test('records one deduplicated alert on submit, blocking when trade blocking is on', async () => {
    routeQueries(settings({ enable_trade_blocking: true }));
    await RevengeTradeDetector.analyzeNewTrade('user-1', draft('2026-06-01T14:40:00.000Z'), { record: true });

    const inserts = db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO behavioral_alerts'));
    expect(inserts).toHaveLength(1);
    const [sql, params] = inserts[0];
    expect(sql).toContain("alert_data->>'triggerTradeId' = $7");
    expect(params[1]).toBe('blocking');
    expect(params[6]).toBe('loss-1');
    expect(db.query.mock.calls.some(([q]) => /revenge_trading_events|behavioral_patterns/.test(String(q)) && /INSERT/.test(String(q)))).toBe(false);
  });

  test('returns null when detection is off', async () => {
    routeQueries(settings({ revenge_trading_enabled: false }));
    expect(await RevengeTradeDetector.analyzeNewTrade('user-1', draft('2026-06-01T14:40:00.000Z'))).toBeNull();
  });
});
