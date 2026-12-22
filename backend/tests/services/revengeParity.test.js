// Every surface that reports revenge trades must agree when it sees the same
// trades: the stored events (Behavioral page, badges, AI context), the
// Behavioral overview tile, dashboard Risk Signals, the Session Wrap-Up and the
// What-If simulator all go through revengeRule.js.
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ hasFeatureAccess: jest.fn(async () => true) }));
jest.mock('../../src/services/behavioralAnalysisPositionService', () => ({
  getCompletedPositions: jest.fn(), getCompletedPositionsByTradeIds: jest.fn()
}));
jest.mock('../../src/utils/symbolCategories', () => ({ categorizeNewSymbols: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/services/tradeQueries', () => ({
  _buildWhereClause: jest.fn(async () => ({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'], needsSectorOuterJoin: false })),
  // Streaks are not under test here; Risk Signals runs them alongside revenge.
  getStreaks: jest.fn(async () => null)
}));
jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn(async () => 'UTC'),
  getDateInTimezone: jest.fn(() => '2026-06-01')
}));
jest.mock('../../src/utils/displayCurrency', () => ({ convertForDisplay: (_, body) => body }));

const db = require('../../src/config/database');
const cache = require('../../src/utils/cache');
const BehavioralAnalysisPositionService = require('../../src/services/behavioralAnalysisPositionService');
const BehavioralAnalyticsServiceV2 = require('../../src/services/behavioralAnalyticsServiceV2');
const WhatIfSimulatorService = require('../../src/services/whatIfSimulatorService');
const behavioralController = require('../../src/controllers/behavioralAnalytics.controller');
const { getSessionSummary } = require('../../src/controllers/diary.controller');

const at = minutes => new Date(Date.parse('2026-06-01T13:00:00.000Z') + minutes * 60 * 1000).toISOString();

function trade(id, symbol, entry, exit, pnl, size = 1000) {
  return {
    id,
    trade_ids: [id],
    symbol,
    underlying_symbol: symbol,
    trade_date: '2026-06-01',
    entry_time: at(entry),
    exit_time: at(exit),
    hold_time_minutes: exit - entry,
    pnl,
    position_size: size,
    position_risk: { amount: size, basis: 'notional', confidence: 'medium', is_approximate: false }
  };
}

const POSITIONS = [
  trade('loss-nvda', 'NVDA', 0, 10, -600),
  trade('same-symbol', 'NVDA', 40, 60, -50), // 30 min after a $600 loss: revenge
  trade('same-industry', 'AMD', 50, 70, -80, 1500), // same industry, sized up 50%: revenge
  trade('other-industry', 'XOM', 20, 30, 40, 1500), // different industry: not revenge
  trade('too-late', 'NVDA', 140, 150, 25), // 130 min after the loss at medium: not revenge
  trade('winner', 'SPY', 200, 210, 300)
];
const INDUSTRIES = { NVDA: 'Semiconductors', AMD: 'Semiconductors', XOM: 'Energy', SPY: null };

function routeQueries(sensitivity = 'medium') {
  db.query.mockImplementation(async (sql) => {
    const text = String(sql);
    if (text.includes('FROM behavioral_settings')) {
      return { rows: [{ revenge_trading_sensitivity: sensitivity, revenge_trading_enabled: true }] };
    }
    if (text.includes('FROM symbol_categories')) {
      return { rows: Object.entries(INDUSTRIES).map(([symbol, finnhub_industry]) => ({ symbol, finnhub_industry })) };
    }
    if (text.includes('FROM diary_entries')) return { rows: [] };
    // Risk Signals context: enough history for the card to compute signals
    if (text.includes('AS recent_count')) {
      return { rows: [{ recent_count: 12, r30_count: 0, recent_trade_pnls: [], daily_rows: [] }] };
    }
    if (text.includes('SELECT t.id')) return { rows: POSITIONS.map(p => ({ id: p.id, pnl: p.pnl })) };
    if (text.includes('FROM trades t')) {
      return { rows: POSITIONS.map(({ trade_ids, position_size, position_risk, underlying_symbol, ...row }) => row) };
    }
    return { rows: [] };
  });
}

describe('one revenge rule across surfaces', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cache.flush();
    BehavioralAnalysisPositionService.getCompletedPositions.mockResolvedValue(POSITIONS);
    BehavioralAnalysisPositionService.getCompletedPositionsByTradeIds.mockResolvedValue(POSITIONS);
    routeQueries();
  });

  test('stored events, Behavioral tile, Risk Signals, Wrap-Up and What-If report the same revenge trades', async () => {
    // Stored events (Behavioral Revenge tab, badges, AI context)
    await BehavioralAnalyticsServiceV2.analyzeHistoricalTradesV2('user-1');
    const stored = new Set(db.query.mock.calls
      .filter(([sql]) => String(sql).includes('INSERT INTO revenge_trading_events'))
      .flatMap(([, params]) => params[11]));
    expect([...stored].sort()).toEqual(['same-industry', 'same-symbol']);

    // Behavioral overview tile
    cache.flush();
    const json = jest.fn();
    await behavioralController.getOverview({ user: { id: 'user-1' }, query: {} }, { json }, error => { throw error; });
    const tile = json.mock.calls[0][0].data.big_losses;

    // Dashboard Risk Signals
    cache.flush();
    const derived = await behavioralController.computeDerivedRiskSignals('user-1', {});
    const signal = derived.signals.find(s => s.key === 'revenge_trades');

    // Session Wrap-Up
    cache.flush();
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await getSessionSummary({ user: { id: 'user-1' }, query: { date: '2026-06-01' } }, res);
    const wrapUp = res.json.mock.calls[0][0];

    // What-If simulator (and the hosted pricing/digest figure built on it)
    cache.flush();
    const simulation = await WhatIfSimulatorService.computeSimulation('user-1', {});
    const scenario = simulation.scenarios.find(s => s.key === 'revenge');

    expect(tile.trade_count).toBe(stored.size);
    expect(signal.value).toBe(stored.size);
    expect(wrapUp.revengeTrades).toBe(stored.size);
    expect(scenario.tradeCount).toBe(stored.size);
    expect(scenario.recoverablePnl).toBe(130);
    expect(simulation.behavioralRecoverablePnl).toBe(130);

    // Every surface states the same rule
    expect(signal.label).toBe('Revenge trades');
    expect(wrapUp.revengeRule).toBe(signal.unit);
    expect(scenario.detail).toBe(signal.unit);
    expect(tile.rule).toContain(signal.unit);
  });

  test('a higher sensitivity changes every surface together', async () => {
    routeQueries('high');

    await BehavioralAnalyticsServiceV2.analyzeHistoricalTradesV2('user-1');
    const stored = new Set(db.query.mock.calls
      .filter(([sql]) => String(sql).includes('INSERT INTO revenge_trading_events'))
      .flatMap(([, params]) => params[11]));
    // too-late (130 min) is inside the 3-hour high window
    expect(stored.has('too-late')).toBe(true);

    cache.flush();
    const derived = await behavioralController.computeDerivedRiskSignals('user-1', {});
    expect(derived.signals.find(s => s.key === 'revenge_trades').value).toBe(stored.size);
  });
});
