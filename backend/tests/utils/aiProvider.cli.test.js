jest.mock('../../src/utils/aiCliProvider', () => ({
  generateResponse: jest.fn()
}));

jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const db = require('../../src/config/database');
const AICliProvider = require('../../src/utils/aiCliProvider');
const AIProvider = require('../../src/utils/aiProvider');

describe('AIProvider CLI routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each(['codex_cli', 'claude_cli'])('routes %s without an API key', async provider => {
    db.query.mockResolvedValueOnce({ rows: [{ role: 'admin' }] });
    AICliProvider.generateResponse.mockResolvedValue('CLI analysis');

    await expect(AIProvider.generateResponse('Analyze', {
      user_id: 'actor',
      provider,
      modelName: 'configured-model'
    })).resolves.toBe('CLI analysis');

    expect(AICliProvider.generateResponse).toHaveBeenCalledWith('Analyze', {
      provider,
      modelName: 'configured-model'
    });
    expect(AIProvider.isConfigured({ provider })).toBe(true);
  });
});

describe.each(['codex_cli', 'claude_cli'])('%s authorization', provider => {
  beforeEach(() => jest.clearAllMocks());

  test('checks the current role on every call, even with reused settings', async () => {
    const settings = { provider, user_id: 'actor', role: 'admin' };
    db.query.mockResolvedValueOnce({ rows: [{ role: 'owner' }] })
      .mockResolvedValueOnce({ rows: [{ role: 'user' }] });
    await AIProvider.generateResponse('Analyze', settings);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('is_active = TRUE'), ['actor']);
    await expect(AIProvider.generateResponse('Analyze', settings)).rejects.toMatchObject({ status: 403 });
    expect(AICliProvider.generateResponse).toHaveBeenCalledTimes(1);
  });

  test('denies missing, inactive and unverifiable actors', async () => {
    await expect(AIProvider.generateResponse('Analyze', { provider })).rejects.toMatchObject({ status: 403 });
    const settings = { provider, user_id: 'actor' };
    db.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('offline'));
    await expect(AIProvider.generateResponse('Analyze', settings)).rejects.toMatchObject({ status: 403 });
    await expect(AIProvider.generateResponse('Analyze', settings)).rejects.toThrow('offline');
    expect(AICliProvider.generateResponse).not.toHaveBeenCalled();
  });
});
