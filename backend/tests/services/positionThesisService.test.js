jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/portfolioService', () => ({
  getOpenPositions: jest.fn(), getPreferences: jest.fn(), _createPortfolioAlert: jest.fn()
}));
jest.mock('../../src/services/tierService', () => ({ filterProUserIds: jest.fn() }));
jest.mock('../../src/services/positionThesisEvidence', () => ({ collectEvidence: jest.fn(), isCheckable: jest.fn(() => true) }));
jest.mock('../../src/services/aiSessionService', () => ({
  getAISettings: jest.fn(), creditCost: jest.fn(), checkCredits: jest.fn(), chargeCredits: jest.fn(), buildClassifierSettings: jest.fn(s => s)
}));
jest.mock('../../src/services/aiTraderContext', () => ({ render: jest.fn() }));
jest.mock('../../src/utils/aiProvider', () => ({ generateResponse: jest.fn() }));

const db = require('../../src/config/database');
const PortfolioService = require('../../src/services/portfolioService');
const TierService = require('../../src/services/tierService');
const { collectEvidence, isCheckable } = require('../../src/services/positionThesisEvidence');
const AISessionService = require('../../src/services/aiSessionService');
const AITraderContext = require('../../src/services/aiTraderContext');
const AIProvider = require('../../src/utils/aiProvider');
const Service = require('../../src/services/positionThesisService');
const { parseReply, inputsHash, buildPrompt } = Service;

const REASON = 'Safe dividend with a low payout ratio, and margins keep rising.';
const evidence = {
  company: 'Acme', news: 'ok', fundamentals: 'ok',
  items: [
    { id: 'N1', kind: 'news', title: 'Acme cuts its dividend by 40%', detail: null, source: 'Wire', url: 'https://example.com/1', date: '2026-12-01' },
    { id: 'F1', kind: 'fundamental', title: 'Share of earnings paid as dividends: 82.6%', detail: null, source: null, url: null, date: null },
    { id: 'F2', kind: 'fundamental', title: 'Price to earnings over the last 12 months: 20.0', detail: null, source: null, url: null, date: null, volatile: true }
  ]
};
const point = extra => ({ claim: 'Safe dividend', strength: 'strong', explanation: 'Acme cut its dividend by 40%, so the payout was not safe.', evidence: ['N1'], ...extra });
const reply = (against = [], extra = {}) => JSON.stringify({ checkable: true, against, supports: [], ...extra });
const parse = (against, extra, using = evidence) => parseReply(reply(against, extra), REASON, using);

describe('reading the model reply', () => {
  test('a sourced contradiction shows our copy of the source, not the model\'s', () => {
    const result = parse([point()]);
    expect(result.status).toBe('against');
    expect(result.against[0]).toMatchObject({ claim: 'Safe dividend', strength: 'strong' });
    expect(result.against[0].evidence).toEqual([{ kind: 'news', title: 'Acme cuts its dividend by 40%', source: 'Wire', url: 'https://example.com/1', date: '2026-12-01' }]);
  });

  test('is unusable, not reassuring, when no objection has a source or a claim from the reason', () => {
    expect(parse([point({ evidence: ['N9'] })])).toBeNull();
    expect(parse([point({ claim: 'cheap valuation' })])).toBeNull();
    expect(parseReply('sorry', REASON, evidence)).toBeNull();
  });

  test('quotes the claim with the user\'s own spelling', () => {
    expect(parse([point({ claim: 'low payout ratio and MARGINS' })]).against[0].claim).toBe('low payout ratio, and margins');
  });

  test('drops a sentence with an invented number or advice but keeps the source', () => {
    for (const explanation of ['The dividend was cut by 55% this month.', 'The dividend was cut, so consider selling.']) {
      const result = parse([point({ explanation })]);
      expect(result.against[0].explanation).toBeNull();
      expect(result.status).toBe('watch');
    }
  });

  test('not confirming a claim is never a red flag', () => {
    const using = { ...evidence, items: [{ id: 'F1', kind: 'fundamental', title: 'Operating margin: 10.0%', date: null }] };
    const status = explanation => parse([point({ explanation, evidence: ['F1'] })], {}, using).status;
    expect(status('The evidence does not explicitly confirm steady revenue at this time.')).toBe('watch');
    expect(status('The operating margin fell to 10% in the latest quarter.')).toBe('against');
  });

  test('matches numbers by value, not by how they are written', () => {
    const using = { ...evidence, items: [{ id: 'F1', kind: 'fundamental', title: 'Operating margin: 10.0%', date: null }] };
    const explain = explanation => parse([point({ explanation, evidence: ['F1'] })], {}, using).against[0].explanation;
    expect(explain('The operating margin is only 10%.')).toBe('The operating margin is only 10%.');
    expect(explain('The operating margin is only 11%.')).toBeNull();
  });

  test('a worry in the news is worth watching; one backed by a figure can be strong', () => {
    const explanation = 'The dividend could be at risk.';
    expect(parse([point({ explanation })]).status).toBe('watch');
    expect(parse([point({ explanation, evidence: ['F1'] })]).status).toBe('against');
    expect(parse([point({ explanation, evidence: ['F2'] })]).status).toBe('watch');
    expect(parse([point({ strength: 'minor' })]).status).toBe('watch');
  });

  test('removes evidence ids the model left in the text', () => {
    expect(parse([point({ explanation: 'Acme cut its dividend by 40% (N1, F1).' })]).against[0].explanation).toBe('Acme cut its dividend by 40%.');
  });

  test('no objection is not a clean bill when the reason or the news could not be read', () => {
    expect(parse([]).status).toBe('no_conflict');
    expect(parse([], { checkable: false })).toMatchObject({ status: 'insufficient_data', note: 'not_checkable' });
    expect(parse([], {}, { ...evidence, news: 'failed' })).toMatchObject({ status: 'insufficient_data', note: 'news_failed' });
  });
});

test('the inputs hash ignores figures that only follow the price', () => {
  const moved = { ...evidence, items: evidence.items.map(item => item.volatile ? { ...item, title: 'Price to earnings over the last 12 months: 25.0' } : item) };
  const news = { ...evidence, items: [...evidence.items, { id: 'N2', title: 'New', date: '2026-12-02' }] };
  expect(inputsHash(REASON, moved)).toBe(inputsHash(REASON, evidence));
  expect(inputsHash(REASON, news)).not.toBe(inputsHash(REASON, evidence));
  expect(inputsHash('Other', evidence)).not.toBe(inputsHash(REASON, evidence));
});

test('the prompt says when the holding is contracts', () => {
  expect(buildPrompt({ symbol: 'ACME', hasOwnQuote: false }, REASON, evidence)).toContain('option contracts');
});

describe('saving and checking', () => {
  const row = { id: 't1', reason: REASON, status: null, result: null, inputs_hash: null, claimed_at: 'then' };
  const calls = pattern => db.query.mock.calls.filter(([sql]) => pattern.test(sql));
  let claimed;
  let written;

  beforeEach(() => {
    jest.clearAllMocks();
    claimed = [row];
    written = [{ id: 't1' }];
    db.query.mockImplementation(async sql => {
      if (/SET checking_started_at = NOW\(\)/.test(sql)) return { rows: claimed };
      if (/SET status = \$2/.test(sql)) return { rows: written };
      return { rows: [{ symbol: 'ACME', is_contract: false, reason: REASON }] };
    });
    PortfolioService.getOpenPositions.mockResolvedValue([{ symbol: 'ACME' }]);
    PortfolioService.getPreferences.mockResolvedValue({ alertsEnabled: true });
    isCheckable.mockReturnValue(true);
    collectEvidence.mockResolvedValue(evidence);
    AISessionService.getAISettings.mockResolvedValue({ provider: 'openai' });
    AISessionService.buildClassifierSettings.mockImplementation(settings => settings);
    AISessionService.creditCost.mockReturnValue(1);
    AISessionService.checkCredits.mockResolvedValue({ remaining: 5 });
    AISessionService.chargeCredits.mockResolvedValue({ remaining: 4 });
    AITraderContext.render.mockResolvedValue('');
    AIProvider.generateResponse.mockResolvedValue(reply([point()]));
  });
  const check = options => Service.check('u1', { symbol: 'ACME' }, options);
  const released = () => calls(/SET checking_started_at = NULL WHERE id/).length === 1;

  test('saving needs an open position, and stock and contracts are separate', async () => {
    await expect(Service.save('u1', { symbol: 'NOPE', reason: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(Service.save('u1', { symbol: 'ACME', is_contract: true, reason: 'x' })).rejects.toMatchObject({ status: 404 });
    await Service.save('u1', { symbol: 'ACME', reason: ' Good firm ' });
    expect(calls(/INSERT INTO position_theses/)[0][1]).toEqual(['u1', 'ACME', false, 'Good firm']);
    expect(AIProvider.generateResponse).not.toHaveBeenCalled();
  });

  test('an empty reason removes it', async () => {
    expect(await Service.save('u1', { symbol: 'ACME', reason: '  ' })).toBeNull();
    expect(calls(/^DELETE FROM position_theses/)).toHaveLength(1);
  });

  test('stores the verdict, charges once and releases the claim', async () => {
    await check();
    expect(calls(/SET status = \$2/)[0][1].slice(0, 2)).toEqual(['t1', 'against']);
    expect(AISessionService.chargeCredits).toHaveBeenCalledTimes(1);
    expect(released()).toBe(true);
  });

  test('does not call the model or charge when nothing is new', async () => {
    claimed = [{ ...row, status: 'no_conflict', result: {}, inputs_hash: inputsHash(REASON, evidence) }];
    await check();
    expect(AIProvider.generateResponse).not.toHaveBeenCalled();
    expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
  });

  test('says there is not enough data without asking the model', async () => {
    collectEvidence.mockResolvedValue({ items: [], news: 'empty', fundamentals: 'empty' });
    await check();
    expect(calls(/SET status = \$2/)[0][1][1]).toBe('insufficient_data');
    expect(AIProvider.generateResponse).not.toHaveBeenCalled();
  });

  test.each([['lmstudio', 4000], ['gemini', 1800]])('leaves %s room to think before it answers', async (provider, maxTokens) => {
    AISessionService.buildClassifierSettings.mockImplementation(settings => ({ ...settings, provider }));
    await check();
    expect(AIProvider.generateResponse.mock.calls[0][2]).toMatchObject({ maxTokens, reasoningEffort: 'low' });
  });

  test('keeps the last verdict and charges nothing when data, model or answer fails', async () => {
    collectEvidence.mockResolvedValueOnce({ items: [], news: 'failed', fundamentals: 'empty' });
    await expect(check()).rejects.toMatchObject({ code: 'DATA_UNAVAILABLE' });
    AIProvider.generateResponse.mockRejectedValueOnce(new Error('down'));
    await expect(check()).rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    AIProvider.generateResponse.mockResolvedValueOnce('nonsense');
    await expect(check()).rejects.toMatchObject({ code: 'NO_RESULT' });
    expect(calls(/SET status = \$2/)).toHaveLength(0);
    expect(calls(/SET checking_started_at = NULL WHERE id/)).toHaveLength(3);
    expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
  });

  test('does not charge for a verdict on a reason that was edited meanwhile', async () => {
    written = [];
    await check();
    expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
  });

  test('refuses a second check while one runs, and one without credits', async () => {
    claimed = [];
    await expect(check()).rejects.toMatchObject({ status: 409 });
    AISessionService.checkCredits.mockRejectedValue(new Error('Insufficient credits.'));
    await expect(check()).rejects.toMatchObject({ status: 402 });
  });

  test('a scheduled check runs without credits and is not charged', async () => {
    AISessionService.checkCredits.mockRejectedValue(new Error('Insufficient credits.'));
    await check({ automatic: true });
    expect(AIProvider.generateResponse).toHaveBeenCalledTimes(1);
    expect(AISessionService.chargeCredits).not.toHaveBeenCalled();
  });

  test('a scheduled check that turns red warns with the checked sentence', async () => {
    await check({ automatic: true });
    expect(PortfolioService._createPortfolioAlert).toHaveBeenCalledTimes(1);
    const [user, key, symbol, message, data] = PortfolioService._createPortfolioAlert.mock.calls[0];
    expect([user, symbol]).toEqual(['u1', 'ACME']);
    expect(key).toMatch(/^thesis:t1:/);
    expect(message).toBe('Going against why you bought ACME: Acme cut its dividend by 40%, so the payout was not safe.');
    expect(data).toEqual({ category: 'thesis', thesis_id: 't1', is_contract: false });
  });

  test.each([
    ['the user ran the check', () => {}, {}],
    ['the user already knows', () => { claimed = [{ ...row, warned_at: new Date() }]; }],
    ['it is only worth watching', () => AIProvider.generateResponse.mockResolvedValue(reply([point({ strength: 'minor' })]))],
    ['portfolio alerts are off', () => PortfolioService.getPreferences.mockResolvedValue({ alertsEnabled: false })],
    ['the reason was edited meanwhile', () => { written = []; }]
  ])('does not warn when %s', async (_, arrange, options = { automatic: true }) => {
    arrange();
    await check(options);
    expect(PortfolioService._createPortfolioAlert).not.toHaveBeenCalled();
  });

  test('a warning that cannot be sent does not fail the check', async () => {
    PortfolioService._createPortfolioAlert.mockRejectedValue(new Error('down'));
    await expect(check({ automatic: true })).resolves.toMatchObject({ symbol: 'ACME' });
    PortfolioService._createPortfolioAlert.mockReset();
  });

  test('the scheduler skips free users and closed positions', async () => {
    const due = [['pro', 'ACME'], ['pro', 'SOLD'], ['free', 'ACME']].map(([user_id, symbol]) => ({ user_id, symbol, is_contract: false }));
    db.query.mockResolvedValueOnce({ rows: due });
    TierService.filterProUserIds.mockResolvedValue(['pro']);
    const spy = jest.spyOn(Service, 'check').mockResolvedValue({});
    expect(await Service.runScheduledChecks()).toEqual({ due: 3, checked: 1, skipped: 2, failed: 0 });
    expect(spy.mock.calls[0].slice(0, 2)).toEqual(['pro', due[0]]);
    spy.mockRestore();
  });
});
