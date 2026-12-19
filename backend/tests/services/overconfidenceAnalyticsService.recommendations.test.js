jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({}));
jest.mock('../../src/services/behavioralAnalysisPositionService', () => ({}));
jest.mock('../../src/services/analyticsCache', () => ({}));
jest.mock('../../src/utils/aiService', () => ({
  getUserSettings: jest.fn(),
  isProviderConfigured: jest.fn(() => true),
  providers: { openai: jest.fn() }
}));

const db = require('../../src/config/database');
const aiService = require('../../src/utils/aiService');
const Service = require('../../src/services/overconfidenceAnalyticsService');

const event = {
  id: 'event-1', user_id: 'user-1', win_streak_length: 4, position_size_increase_percent: 60,
  total_streak_profit: 420, severity: 'medium', confidence_score: 0.8,
  outcome_after_streak: 'loss', outcome_amount: -150
};
const context = { total_trades: 120, avg_pnl: 12.5, win_rate: 0.55, avg_position_size: 4000, symbols_traded: 9, trading_days: 200 };

describe('overconfidence AI recommendations', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    db.query.mockReset();
    db.query.mockResolvedValue({ rows: [] });
    aiService.getUserSettings.mockResolvedValue({ provider: 'openai', apiKey: 'key' });
    jest.spyOn(Service, 'checkAIRateLimit').mockResolvedValue(true);
    jest.spyOn(Service, 'updateAIRateLimit').mockResolvedValue();
    jest.spyOn(Service, 'getUserTradingContext').mockResolvedValue(context);
  });

  it('frames one flagged episode neutrally and asks for checks, not psychology tips', () => {
    const prompt = Service.buildOverconfidencePrompt(event, context);
    expect(prompt).toContain('one episode; on its own it cannot show a habit');
    expect(prompt).toContain('does not show why the size went up');
    expect(prompt).toContain('EVIDENCE RULES');
    expect(prompt).not.toMatch(/psychology consultant|Psychological awareness|emotional scaling|reduce position size by 25%/);
  });

  it('keeps lines that stick to the facts and drops invented numbers, motives and promises', async () => {
    aiService.providers.openai.mockResolvedValue([
      '- Compare your size on the trade after this 4-trade run with your $4000.00 average position.',
      '- Cap your size at 2x baseline to stop emotional scaling.',
      '- Your overconfidence peaked here, so step away after wins.',
      '- Stop After a Big Win in the What-If Simulator will improve your results.',
      '- Review the losing trade that followed the run against your plan.'
    ].join('\n'));

    const recs = await Service.generateAIRecommendations(event, 'user-1');

    expect(recs).toEqual([
      'Compare your size on the trade after this 4-trade run with your $4000.00 average position.',
      'Review the losing trade that followed the run against your plan.'
    ]);
    const stored = JSON.parse(db.query.mock.calls.find(([sql]) => sql.includes('UPDATE overconfidence_events'))[1][0]);
    expect(stored.prompt_version).toBe(2);
  });

  it('stores the static checks when no line survives, so the provider is not called again', async () => {
    aiService.providers.openai.mockResolvedValue('- Your fear of missing out drove this, so always halve your size.');
    const recs = await Service.generateAIRecommendations(event, 'user-1');
    expect(recs[0]).toBe('Compare your position size after winning runs with your normal size.');
    const [data, provider] = db.query.mock.calls.find(([sql]) => sql.includes('UPDATE overconfidence_events'))[1];
    expect(JSON.parse(data)).toMatchObject({ prompt_version: 2, recommendations: recs });
    expect(provider).toBe('fallback');
  });

  it('regenerates advice stored by the older prompt', async () => {
    db.query.mockImplementation(async (sql) => sql.includes('WHERE id = $1 AND ai_recommendations IS NOT NULL')
      ? { rows: [{ ai_recommendations: ['Use a journal to track emotional state during win streaks'] }] }
      : { rows: [] });
    await expect(Service.getCachedAIRecommendations('event-1')).resolves.toBeNull();

    db.query.mockImplementation(async (sql) => sql.includes('WHERE id = $1 AND ai_recommendations IS NOT NULL')
      ? { rows: [{ ai_recommendations: { recommendations: ['Review the trade.'], prompt_version: 2 } }] }
      : { rows: [] });
    await expect(Service.getCachedAIRecommendations('event-1')).resolves.toEqual(['Review the trade.']);
  });
});
