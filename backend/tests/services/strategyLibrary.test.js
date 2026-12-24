jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/aiSessionService', () => ({
  getAISettings: jest.fn().mockResolvedValue({}), buildClassifierSettings: jest.fn(settings => settings),
  creditCost: jest.fn().mockReturnValue(1), checkCredits: jest.fn(), chargeCredits: jest.fn()
}));
jest.mock('../../src/utils/aiProvider', () => ({ generateResponse: jest.fn() }));
const { valid, draft } = require('../../src/services/strategyLibrary');
const ai = require('../../src/utils/aiProvider');
const sessions = require('../../src/services/aiSessionService');
const spec = { name: 'Morning', version: 1, entry_side: 'long' };

test.each([{ accounts: ['secret'] }, { entry_start: '09:30' }, { candle_replay: true }, { signals: ['fake'] },
  { stop_loss_percent: 1 }, { max_trades_per_day: 0 }, { entry_side: 'script' }])('rejects unsafe library data %j', fields => {
  expect(valid({ ...spec, ...fields })).toBe(false);
});

test('only validated drafts consume credits and only the description is sent as input', async () => {
  ai.generateResponse.mockResolvedValueOnce('{}').mockResolvedValueOnce(JSON.stringify(spec));
  expect(await draft('owner', 'unknown')).toBeNull();
  expect(sessions.chargeCredits).not.toHaveBeenCalled();
  expect(await draft('owner', 'Only longs')).toEqual(spec);
  expect(JSON.parse(ai.generateResponse.mock.calls[1][0])).toEqual({ description: 'Only longs' });
  expect(sessions.chargeCredits).toHaveBeenCalledTimes(1);
});
