jest.mock('../../src/services/aiSessionService', () => ({
  getAISettings: jest.fn(),
  creditCost: jest.fn(),
  buildClassifierSettings: jest.fn(),
  checkCredits: jest.fn(),
  chargeCredits: jest.fn()
}));
jest.mock('../../src/utils/aiProvider', () => ({ generateResponse: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ get: jest.fn(), set: jest.fn() }));

const AISessionService = require('../../src/services/aiSessionService');
const AIProvider = require('../../src/utils/aiProvider');
const AnalyticsCache = require('../../src/services/analyticsCache');
const Summary = require('../../src/services/simulatorPatternSummaryService');
const { parseSummary, buildPrompt, findingsKey, CAUTION, SYSTEM } = Summary;

const STRONG = {
  key: 'profit_given_back', title: 'Open profit given back', strength: 'strong',
  statement: 'Most of the 120 measured winners gave back over half of their peak open profit before the exit. The median winner kept 38% of its peak.',
  next_step: 'Profit-taking exits, a table on this page, tests a trailing profit floor against the recorded exits.'
};
const WEAK = {
  key: 'same_ticker_reentry', title: 'Re-entering the same ticker after a loss', strength: 'weak',
  statement: 'Same-ticker re-entries after a loss averaged -$42.50 across 35 trades, below +$1,812.00 across 50 trades that switched tickers.'
};
const reply = items => JSON.stringify({ findings: items });
const GOOD = [
  { key: 'profit_given_back', reading: 'Across your 120 measured winners, most gave back more than half of their best open profit before you closed.', tip: 'Run the trailing-stop rows in the exits table to see how a tighter exit would have changed those trades.' },
  { key: 'same_ticker_reentry', reading: 'Going back into the same ticker after a loss averaged -$42.50 over 35 trades, under the +$1,812.00 you averaged when you switched.', tip: 'Watch whether that gap holds as more trades come in before changing how you re-enter.' }
];

describe('parseSummary', () => {
  it('keeps readings that only use the numbers in their own finding', () => {
    const items = parseSummary('```json\n' + reply(GOOD) + '\n```', [STRONG, WEAK]);
    expect(items.map(i => i.key)).toEqual(['profit_given_back', 'same_ticker_reentry']);
    expect(items[0]).toMatchObject({ title: STRONG.title, strength: 'strong', reading: GOOD[0].reading, tip: GOOD[0].tip, caution: null });
  });

  it('lists strong findings before weak ones, whatever order they arrive in', () => {
    expect(parseSummary(reply([...GOOD].reverse()), [WEAK, STRONG]).map(i => i.strength)).toEqual(['strong', 'weak']);
  });

  it('adds the caution to a weak finding in code, whatever the model wrote', () => {
    const [, weak] = parseSummary(reply(GOOD), [STRONG, WEAK]);
    expect(weak.caution).toBe(CAUTION);
    expect(weak.reading).not.toContain(CAUTION);
  });

  it('drops a reading that brings in a number the finding does not contain', () => {
    const invented = [{ ...GOOD[0], tip: 'Cutting those exits sooner would have added about 25% to your profit.' }, GOOD[1]];
    expect(parseSummary(reply(invented), [STRONG, WEAK]).map(i => i.key)).toEqual(['same_ticker_reentry']);
    // A number borrowed from a different finding is still not this finding's number.
    const borrowed = [{ ...GOOD[0], reading: 'Across your 120 measured winners and 35 re-entries, most gave back over half of the peak.' }];
    expect(parseSummary(reply(borrowed), [STRONG, WEAK])).toEqual([]);
    // A rounded amount is a different number.
    const rounded = [{ ...GOOD[1], reading: 'Going back into the same ticker after a loss averaged about -$43 over 35 trades.' }];
    expect(parseSummary(reply(rounded), [STRONG, WEAK])).toEqual([]);
  });

  it.each([
    ['a guessed motive', 'You are revenge trading the same ticker after a loss across 35 trades.'],
    ['a feeling', 'Frustration after a loss is showing up in your 35 same-ticker re-entries.'],
    ['certainty', 'This proves your 35 same-ticker re-entries are a losing habit for you.'],
    ['a promise', 'Switching tickers after a loss will improve your results over these 35 trades.'],
    ['an amount in words', 'Same-ticker re-entries after a loss lost twice as much across 35 trades.'],
    ['a promise of improvement', 'Skipping same-ticker re-entries after a loss could improve your 35 trades.'],
    ['talk about the grading', 'The weak finding on your 35 same-ticker re-entries is worth watching.']
  ])('drops a reading with %s', (_, reading) => {
    expect(parseSummary(reply([{ ...GOOD[1], reading }]), [WEAK])).toEqual([]);
  });

  it('ignores findings the model made up and replies that are not the asked-for JSON', () => {
    const extra = [...GOOD, { key: 'made_up', reading: 'You trade too often on Mondays compared with other days.', tip: 'Skip Mondays for a while and compare.' }];
    expect(parseSummary(reply(extra), [STRONG, WEAK]).map(i => i.key)).toEqual(['profit_given_back', 'same_ticker_reentry']);
    expect(parseSummary('I could not help with that.', [STRONG])).toEqual([]);
    expect(parseSummary('{"findings": [{"key": "profit_given_back", "reading": 5}]}', [STRONG])).toEqual([]);
    expect(parseSummary('{"note": "Nothing to add here for now."}', [STRONG])).toEqual([]);
    // A bare list, as an older prompt asked for, is still read.
    expect(parseSummary(JSON.stringify(GOOD), [STRONG, WEAK])).toHaveLength(2);
    expect(parseSummary(null, [STRONG])).toEqual([]);
  });
});

describe('prompt and cache key', () => {
  it('sends only the graded findings and tells the model not to guess motives or add numbers', () => {
    const prompt = buildPrompt([STRONG, WEAK]);
    expect(JSON.parse(prompt.match(/\[[\s\S]*\]/)[0])).toEqual([
      { key: STRONG.key, strength: 'strong', finding: STRONG.statement, next_step: STRONG.next_step },
      { key: WEAK.key, strength: 'weak', finding: WEAK.statement }
    ]);
    expect(SYSTEM).toMatch(/point the trader to it by name/);
    expect(SYSTEM).toMatch(/Do not say or imply why/);
    expect(SYSTEM).toMatch(/Use only numbers that appear in the findings, copied exactly/);
    expect(SYSTEM).toMatch(/weak finding/);
  });

  it('changes the key when a number, a strength or the saved preferences change', () => {
    const key = findingsKey([STRONG, WEAK]);
    expect(findingsKey([STRONG, WEAK])).toBe(key);
    expect(findingsKey([STRONG, { ...WEAK, strength: 'strong' }])).not.toBe(key);
    expect(findingsKey([{ ...STRONG, statement: STRONG.statement.replace('120', '121') }, WEAK])).not.toBe(key);
    expect(findingsKey([STRONG, WEAK], 'Answer in Spanish')).not.toBe(key);
  });
});

describe('SimulatorPatternSummaryService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AISessionService.getAISettings.mockResolvedValue({ provider: 'gemini', ai_analysis_instructions: '' });
    AISessionService.creditCost.mockReturnValue(2);
    AISessionService.buildClassifierSettings.mockImplementation(settings => ({ ...settings, modelName: 'cheap-model' }));
    AISessionService.checkCredits.mockResolvedValue({ allowed: true, remaining: 100 });
    AISessionService.chargeCredits.mockResolvedValue({ remaining: 98 });
    AnalyticsCache.get.mockResolvedValue(null);
    AIProvider.generateResponse.mockResolvedValue(reply(GOOD));
  });

  describe('generate', () => {
    it('writes, charges once the reply passes and saves the summary', async () => {
      const result = await Summary.generate('u1', [STRONG, WEAK]);
      expect(result).toMatchObject({ key: findingsKey([STRONG, WEAK]), cached: false, credits_used: 2, credits_remaining: 98 });
      expect(result.items).toHaveLength(2);
      expect(AISessionService.creditCost).toHaveBeenCalledWith('SIMULATOR_SUMMARY', expect.any(Object));
      const [prompt, settings, options] = AIProvider.generateResponse.mock.calls[0];
      // The cheaper classifier model when one is configured, as for CSV column matching.
      expect(settings.modelName).toBe('cheap-model');
      expect(prompt).toContain(STRONG.statement);
      expect(options.system).toBe(SYSTEM);
      expect(AISessionService.chargeCredits).toHaveBeenCalledWith('u1', 2, { allowed: true, remaining: 100 });
      expect(AnalyticsCache.set).toHaveBeenCalledWith('u1', expect.stringContaining('simulator_pattern_summary:'), { items: result.items }, 30 * 24 * 60);
    });

    it('makes no call and charges nothing when no pattern is supported', async () => {
      await expect(Summary.generate('u1', [])).rejects.toMatchObject({ code: 'NO_FINDINGS', status: 422 });
      expect(AISessionService.getAISettings).not.toHaveBeenCalled();
      expect(AIProvider.generateResponse).not.toHaveBeenCalled();
      expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
    });

    it('returns the saved summary for the same findings without calling or charging', async () => {
      AnalyticsCache.get.mockResolvedValue({ items: [{ key: 'profit_given_back', reading: 'saved', tip: 'saved' }] });
      const result = await Summary.generate('u1', [STRONG]);
      expect(result).toMatchObject({ cached: true, credits_used: 0 });
      expect(result.items[0].reading).toBe('saved');
      expect(AIProvider.generateResponse).not.toHaveBeenCalled();
      expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
    });

    it('charges nothing when the provider fails', async () => {
      AIProvider.generateResponse.mockRejectedValue(new Error('upstream 500'));
      await expect(Summary.generate('u1', [STRONG])).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', status: 503 });
      expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
      expect(AnalyticsCache.set).not.toHaveBeenCalled();
    });

    it('charges nothing and saves nothing when no reading passes the checks', async () => {
      AIProvider.generateResponse.mockResolvedValue(reply([{ ...GOOD[0], reading: 'Greed kept you in your 120 measured winners for too long.' }]));
      await expect(Summary.generate('u1', [STRONG])).rejects.toMatchObject({ code: 'NO_SUMMARY', status: 422 });
      expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
      expect(AnalyticsCache.set).not.toHaveBeenCalled();
    });

    it('refuses before calling the model when credits have run out or no provider is set', async () => {
      AISessionService.checkCredits.mockRejectedValue(new Error('Insufficient credits. You have 0 credits, but this action requires 2.'));
      await expect(Summary.generate('u1', [STRONG])).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS', status: 402 });
      AISessionService.checkCredits.mockRejectedValue(new Error('AI features require a Pro subscription'));
      await expect(Summary.generate('u1', [STRONG])).rejects.toMatchObject({ code: 'PRO_REQUIRED', status: 403 });
      AISessionService.getAISettings.mockRejectedValue(new Error('No AI provider configured.'));
      await expect(Summary.generate('u1', [STRONG])).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', status: 503 });
      expect(AIProvider.generateResponse).not.toHaveBeenCalled();
    });

    it('shows no price when billing is off and credits are unlimited', async () => {
      AISessionService.checkCredits.mockResolvedValue({ allowed: true, remaining: null, unlimited: true });
      AISessionService.chargeCredits.mockResolvedValue({ remaining: null, unlimited: true });
      expect(await Summary.status('u1', [STRONG])).toMatchObject({ available: true, cost: 0 });
      expect(await Summary.generate('u1', [STRONG])).toMatchObject({ credits_used: 0, credits_remaining: null });
    });

    it('costs nothing when the user pays their own provider', async () => {
      AISessionService.creditCost.mockReturnValue(0);
      AISessionService.chargeCredits.mockResolvedValue({ remaining: 100 });
      expect(await Summary.generate('u1', [STRONG])).toMatchObject({ credits_used: 0, credits_remaining: 100 });
    });
  });

  describe('status', () => {
    it('offers the summary with its price and never calls the model', async () => {
      expect(await Summary.status('u1', [STRONG, WEAK])).toEqual({ key: findingsKey([STRONG, WEAK]), findings: 2, available: true, reason: null, cost: 2, items: null });
      expect(AIProvider.generateResponse).not.toHaveBeenCalled();
    });

    it('has nothing to offer when no pattern is supported', async () => {
      expect(await Summary.status('u1', [])).toEqual({ key: null, findings: 0, available: false, reason: 'no_findings', cost: 0, items: null });
      expect(AISessionService.getAISettings).not.toHaveBeenCalled();
    });

    it('says why AI cannot run', async () => {
      AISessionService.checkCredits.mockRejectedValue(new Error('Insufficient credits'));
      expect(await Summary.status('u1', [STRONG])).toMatchObject({ available: false, reason: 'credits' });
      AISessionService.getAISettings.mockRejectedValue(new Error('No AI provider configured.'));
      expect(await Summary.status('u1', [STRONG])).toMatchObject({ available: false, reason: 'no_provider', items: null });
    });

    it('returns a saved summary even after credits run out', async () => {
      AISessionService.checkCredits.mockRejectedValue(new Error('Insufficient credits'));
      AnalyticsCache.get.mockResolvedValue({ items: [{ key: 'profit_given_back' }] });
      expect(await Summary.status('u1', [STRONG])).toMatchObject({ available: false, reason: 'credits', items: [{ key: 'profit_given_back' }] });
    });
  });
});
