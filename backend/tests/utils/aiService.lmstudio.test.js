jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));
jest.mock('../../src/services/adminSettings', () => ({
  getDefaultAISettings: jest.fn(),
  getDefaultCusipAISettings: jest.fn(),
  getAllSettings: jest.fn()
}));
jest.mock('../../src/utils/urlSecurity', () => ({
  validateAiProviderUrl: jest.fn(async (provider, url) => new URL(url)),
  fetchAiProviderUrl: jest.fn()
}));

const { fetchAiProviderUrl } = require('../../src/utils/urlSecurity');
const adminSettings = require('../../src/services/adminSettings');
const aiService = require('../../src/utils/aiService');
const finnhub = require('../../src/utils/finnhubClient');

const EXPECTED = 'http://localhost:1234/v1/chat/completions';
const SAVED_URLS = [
  'http://localhost:1234',
  'http://localhost:1234/',
  'http://localhost:1234/v1',
  'http://localhost:1234/v1/',
  EXPECTED
];

describe('LM Studio address', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fetchAiProviderUrl.mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'AAPL' } }] })
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test.each(SAVED_URLS)('user AI requests reach the chat endpoint once for %s', async apiUrl => {
    jest.spyOn(aiService, 'getUserSettings').mockResolvedValue({ provider: 'lmstudio', apiKey: '', apiUrl, model: '' });

    await expect(aiService.generateResponse('user-1', 'Prompt')).resolves.toBe('AAPL');
    expect(fetchAiProviderUrl.mock.calls[0].slice(0, 2)).toEqual(['lmstudio', EXPECTED]);
  });

  test.each(SAVED_URLS)('system AI requests reach the chat endpoint once for %s', async default_ai_api_url => {
    adminSettings.getAllSettings.mockResolvedValue({ default_ai_provider: 'lmstudio', default_ai_api_url });

    await expect(finnhub.generateSystemAIResponse('Prompt')).resolves.toBe('AAPL');
    expect(fetchAiProviderUrl.mock.calls[0].slice(0, 2)).toEqual(['lmstudio', EXPECTED]);
  });
});
