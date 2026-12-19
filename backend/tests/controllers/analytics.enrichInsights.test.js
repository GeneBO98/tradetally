jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/aiService', () => ({ generateResponse: jest.fn(), getUserSettings: jest.fn(), isProviderConfigured: jest.fn() }));
jest.mock('../../src/services/aiTraderContext', () => ({ build: jest.fn(), render: jest.fn(() => Promise.resolve('')), focusGuidelines: jest.fn(() => 'FOCUS') }));

const aiService = require('../../src/utils/aiService');
const analyticsController = require('../../src/controllers/analytics.controller');
const { CAUTION } = require('../../src/services/insightEvidence');

const insights = () => [
  { type: 'edge', key: 'edge:best:symbol:msft', headline: 'MSFT stands out in your results', evidence: 'weak',
    body: `67% win rate across 12 trades on this symbol in the last 30 days, +$480 net, above your other trades. Compare these trades with the rest to see what sets them apart. ${CAUTION}` },
  { type: 'discipline', key: 'discipline:stops', headline: 'Stops recorded on only 40% of trades',
    body: '50 closed trades in 180 days and 60% had no stop on record. Log a stop on every entry so R and MAE can tell you what is working.' },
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
      { n: 2, body: '60% of your 50 recent trades had no stop logged. Add one on the next entries so R can be measured.' }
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
    ['a promise', 'Focusing on MSFT, 67% of 12 trades won, will improve your results this month.']
  ])('keeps the computed body when the rewrite adds %s', async (_, body) => {
    aiService.generateResponse.mockResolvedValue(reply([{ n: 1, body }]));
    const out = await analyticsController.enrichInsightsWithAI('u1', insights());
    expect(out[0]).toEqual(insights()[0]);
  });
});
