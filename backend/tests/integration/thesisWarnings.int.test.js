const { randomUUID } = require('crypto');
jest.mock('../../src/services/pushNotificationService', () => ({ sendInboxNotification: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ filterProUserIds: async ids => ids }));
jest.mock('../../src/services/positionThesisEvidence', () => ({ collectEvidence: jest.fn(), isCheckable: () => true }));
jest.mock('../../src/services/aiSessionService', () => ({
  getAISettings: async () => ({ provider: 'test' }), creditCost: () => 1, checkCredits: async () => ({ remaining: 5 }),
  chargeCredits: async () => ({}), buildClassifierSettings: settings => settings
}));
jest.mock('../../src/services/aiTraderContext', () => ({ render: async () => '' }));
jest.mock('../../src/utils/aiProvider', () => ({ generateResponse: jest.fn() }));

const db = require('../../src/config/database');
const push = require('../../src/services/pushNotificationService');
const { collectEvidence } = require('../../src/services/positionThesisEvidence');
const { generateResponse } = require('../../src/utils/aiProvider');
const PortfolioService = require('../../src/services/portfolioService');
const Service = require('../../src/services/positionThesisService');

const user = randomUUID();
const acme = { symbol: 'ACME' };
const warnings = async () => (await db.query(
  "SELECT read, data FROM notifications WHERE user_id=$1 AND type='portfolio_alert' ORDER BY created_at", [user])).rows;

let story = 0;
// One weekly recheck with a new article, read by the model as `strength`.
async function recheck(strength) {
  story++;
  collectEvidence.mockResolvedValue({ company: 'Acme', news: 'ok', fundamentals: 'ok',
    items: [{ id: 'N1', kind: 'news', title: `Acme cuts its dividend, part ${story}`, date: '2026-12-01' }] });
  generateResponse.mockResolvedValue(JSON.stringify({ checkable: true, supports: [], against: strength
    ? [{ claim: 'Safe dividend', strength, explanation: 'Acme cut its dividend this quarter.', evidence: ['N1'] }] : [] }));
  await db.query("UPDATE position_theses SET checked_at = NOW() - INTERVAL '8 days' WHERE user_id=$1", [user]);
  const summary = await Service.runScheduledChecks();
  expect(summary).toMatchObject({ checked: 1, failed: 0 });
}

beforeAll(async () => {
  await db.query("INSERT INTO users (id,email,username,password_hash) VALUES ($1,$2,$3,'test')",
    [user, `${user}@example.com`, user.slice(0, 10)]);
  jest.spyOn(PortfolioService, 'getOpenPositions').mockResolvedValue([acme]);
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id=$1', [user]);
  await db.pool.end();
});

test('warns once per problem, through flapping verdicts, until it clears or the reason changes', async () => {
  await Service.save(user, { ...acme, reason: 'Safe dividend.' });
  await recheck('minor');
  expect(await warnings()).toHaveLength(0);

  await recheck('strong');
  expect(await warnings()).toEqual([{ read: false, data: expect.objectContaining({
    category: 'thesis', symbol: 'ACME', message: 'Going against why you bought ACME: Acme cut its dividend this quarter.' }) }]);
  expect(push.sendInboxNotification).toHaveBeenCalledTimes(1);

  await recheck('strong');
  await recheck('minor');
  await recheck('strong');
  expect(await warnings()).toHaveLength(1);

  await recheck(null);
  expect((await warnings())[0]).toMatchObject({ read: true, data: { resolved: true } });
  await recheck('strong');
  expect(await warnings()).toHaveLength(2);

  await Service.save(user, { ...acme, reason: 'Safe dividend, still.' });
  expect((await warnings()).every(item => item.read && item.data.resolved)).toBe(true);
  await recheck('strong');
  expect(await warnings()).toHaveLength(3);

  await Service.save(user, { ...acme, reason: '' });
  expect((await warnings()).every(item => item.data.resolved)).toBe(true);
});

test('a red answer the user already saw is not announced later, and the alert switch is respected', async () => {
  await db.query('DELETE FROM notifications WHERE user_id=$1', [user]);
  await Service.save(user, { ...acme, reason: 'Safe dividend.' });
  await recheck(null);
  generateResponse.mockResolvedValue(JSON.stringify({ checkable: true, supports: [], against: [
    { claim: 'Safe dividend', strength: 'strong', explanation: 'Acme cut its dividend this quarter.', evidence: ['N1'] }] }));
  collectEvidence.mockResolvedValue({ company: 'Acme', news: 'ok', fundamentals: 'ok', items: [{ id: 'N1', kind: 'news', title: 'Cut', date: null }] });
  expect((await Service.check(user, acme)).status).toBe('against');
  await recheck('strong');
  expect(await warnings()).toHaveLength(0);

  await db.query('INSERT INTO portfolio_preferences (user_id, alerts_enabled) VALUES ($1, false)', [user]);
  await recheck(null);
  await recheck('strong');
  expect(await warnings()).toHaveLength(0);
});
