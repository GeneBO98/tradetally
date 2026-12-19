jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/aiService', () => ({ generateResponse: jest.fn(), getUserSettings: jest.fn(), isProviderConfigured: jest.fn() }));
jest.mock('../../src/services/aiTraderContext', () => ({ build: jest.fn(), render: jest.fn(() => Promise.resolve('')), focusGuidelines: jest.fn(() => 'FOCUS') }));

const aiService = require('../../src/utils/aiService');
const analyticsController = require('../../src/controllers/analytics.controller');
const { CAUTION } = require('../../src/services/insightEvidence');

const insights = () => [
  { type: 'edge', key: 'edge:best:symbol:msft', headline: 'MSFT stands out in your results', evidence: 'weak',
    body: `67% win rate across 12 trades on this symbol in the last 30 days, +$480 net, above your other trades. Compare these trades with the rest to see what sets them apart. ${CAUTION}` },
  { type: 'edge', key: 'edge:leak:symbol:tsla', headline: 'TSLA trails your other trades', evidence: 'strong',
    body: '35 trades on TSLA averaged -$22 against +$9 on your other trades in the last 180 days. Review what those entries had in common.' },
  { type: 'system', key: 'system:empty', headline: 'Nothing to show', body: 'Untouched.' }
];
const reply = items => JSON.stringify(items);

describe('analyticsController.enrichInsightsWithAI', () => {
  beforeEach(() => jest.clearAllMocks());

  it('asks for checks, not orders, and sends the body without the caution', async () => {
    aiService.generateResponse.mockResolvedValue('[]');
    await analyticsController.enrichInsightsWithAI('u1', insights());
    const prompt = aiService.generateResponse.mock.calls[0][1];
    expect(prompt).toContain('EVIDENCE RULES');
    expect(prompt).toContain('Do not tell the trader to buy, sell, hold, exit, trim or resize a position');
    expect(prompt).not.toMatch(/lean in|explicit "exit"|percentage to trim/);
    expect(prompt).not.toContain(CAUTION);
  });

  it('keeps a rewrite that sticks to the facts and re-adds the caution in code', async () => {
    aiService.generateResponse.mockResolvedValue(reply([
      { n: 1, body: 'MSFT won 67% of 12 trades in the last 30 days for +$480. Review what those entries had in common with your playbook.' },
      { n: 2, body: 'Your 35 TSLA trades averaged -$22, against +$9 on the rest. Check those entries against your playbook.' }
    ]));
    const out = await analyticsController.enrichInsightsWithAI('u1', insights());
    expect(out[0]).toMatchObject({ ai_enhanced: true, body: `MSFT won 67% of 12 trades in the last 30 days for +$480. Review what those entries had in common with your playbook. ${CAUTION}` });
    expect(out[1]).toMatchObject({ ai_enhanced: true });
    expect(out[1].body).not.toContain(CAUTION);
    expect(out[2]).toEqual(insights()[2]);
  });

  it.each([
    ['an invented number', 'MSFT won 67% of 12 trades. Trim the position by 25% before earnings.'],
    ['a motive', 'Greed is showing in your 12 MSFT trades, which won 67% in the last 30 days.'],
    ['certainty', 'MSFT clearly works for you: 67% of 12 trades won in the last 30 days.'],
    ['a promise', 'Focusing on MSFT, 67% of 12 trades won, will improve your results this month.'],
    ['a grade of its own', 'MSFT shows a strong win rate: 67% of 12 trades in the last 30 days.'],
    ['a price call', 'MSFT won 67% of 12 trades and the news suggests upward momentum.']
  ])('keeps the computed body when the rewrite adds %s', async (_, body) => {
    aiService.generateResponse.mockResolvedValue(reply([{ n: 1, body }]));
    const out = await analyticsController.enrichInsightsWithAI('u1', insights());
    expect(out[0]).toEqual(insights()[0]);
  });
});
