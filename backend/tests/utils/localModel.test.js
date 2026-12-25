jest.mock('../../src/utils/urlSecurity', () => ({
  validateAiProviderUrl: jest.fn(async (_, url) => new URL(url)),
  fetchAiProviderUrl: jest.fn()
}));
const { fetchAiProviderUrl } = require('../../src/utils/urlSecurity');
const aiService = require('../../src/utils/aiService');
const AIProvider = require('../../src/utils/aiProvider');
const { withThinkingRoom } = require('../../src/utils/localModel');

const sent = () => JSON.parse(fetchAiProviderUrl.mock.calls.at(-1)[2].body);
const use = settings => jest.spyOn(aiService, 'getUserSettings').mockResolvedValue({ apiKey: '', model: 'local', ...settings });

beforeEach(() => {
  fetchAiProviderUrl.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'Answer' } }] }) });
});
afterEach(() => jest.restoreAllMocks());

test('a short answer leaves an LM Studio model room to think, through either client', async () => {
  use({ provider: 'lmstudio', apiUrl: 'http://localhost:1234' });
  await aiService.generateResponse('u1', 'Hi', { maxTokens: 400, thinkingRoom: true });
  expect(sent()).toMatchObject({ max_tokens: 4000, reasoning_effort: 'low' });

  const settings = { provider: 'lmstudio', apiUrl: 'http://localhost:1234', modelName: 'local' };
  await AIProvider.generateResponse('Hi', settings, withThinkingRoom({ maxTokens: 600 }, settings.provider));
  expect(sent()).toMatchObject({ max_tokens: 4000, reasoning_effort: 'low' });
});

test('other requests and other providers keep the limit they asked for', async () => {
  use({ provider: 'lmstudio', apiUrl: 'http://localhost:1234' });
  await aiService.generateResponse('u1', 'Hi', { maxTokens: 400 });
  expect(sent().max_tokens).toBe(400);
  expect(sent()).not.toHaveProperty('reasoning_effort');

  expect(withThinkingRoom({ maxTokens: 400 }, 'openai')).toEqual({ maxTokens: 400 });
  // Never lowers a limit that is already larger.
  expect(withThinkingRoom({ maxTokens: 9000 }, 'lmstudio').maxTokens).toBe(9000);
});
