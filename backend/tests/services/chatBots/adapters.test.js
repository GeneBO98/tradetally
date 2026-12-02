jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../../src/services/chatBots/linkService', () => ({
  consumeLinkCode: jest.fn(),
  findLinkByExternal: jest.fn(),
  setChatId: jest.fn(),
  setDeliveryError: jest.fn(),
  unlinkExternal: jest.fn()
}));
jest.mock('../../../src/services/chatBots/commands', () => ({
  executeCommand: jest.fn(),
  helpText: jest.fn(() => 'help text'),
  notLinkedText: jest.fn(() => 'not linked text'),
  NOTE_MAX_LENGTH: 2000,
  UNLINKED_TEXT: 'unlinked text'
}));

const axios = require('axios');
const linkService = require('../../../src/services/chatBots/linkService');
const commands = require('../../../src/services/chatBots/commands');
const telegram = require('../../../src/services/chatBots/telegram');
const discord = require('../../../src/services/chatBots/discord');

const LINK = { id: 'link-1', user_id: 'user-1', platform: 'telegram', external_user_id: '42' };

function tgMessage(text, { chatType = 'private', chatId = 42, fromId = 42 } = {}) {
  return { update_id: 1, message: { message_id: 1, text, chat: { id: chatId, type: chatType }, from: { id: fromId, is_bot: false, username: 'trader' } } };
}

function sentTexts() {
  return axios.post.mock.calls.map(([url, body]) => ({ method: url.split('/').pop(), chat: body.chat_id, text: body.text }));
}

describe('Telegram update routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = '123:abc';
    process.env.TELEGRAM_BOT_USERNAME = 'TradeTallyBot';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'secret_1';
    axios.post.mockResolvedValue({ data: { ok: true, result: {} } });
    commands.executeCommand.mockResolvedValue({ text: 'P&L today: +$10.00' });
  });

  afterAll(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_USERNAME;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
  });

  test('is inert when not configured', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(await telegram.handleUpdate(tgMessage('/pnl'))).toBe('disabled');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('links with /start <code> in a private chat', async () => {
    const code = 'x'.repeat(43);
    linkService.consumeLinkCode.mockResolvedValue({ ok: true, link: LINK });
    expect(await telegram.handleUpdate(tgMessage(`/start ${code}`))).toBe('link_attempt');
    expect(linkService.consumeLinkCode).toHaveBeenCalledWith(expect.objectContaining({ platform: 'telegram', code, externalUserId: 42, externalChatId: 42 }));
    expect(sentTexts()[0].text).toMatch(/^Linked to TradeTally/);
  });

  test('never runs data commands for an unlinked sender', async () => {
    linkService.findLinkByExternal.mockResolvedValue(null);
    expect(await telegram.handleUpdate(tgMessage('/pnl week'))).toBe('not_linked');
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([{ method: 'sendMessage', chat: 42, text: 'not linked text' }]);
  });

  test('/unlink still removes a link that no longer resolves (deactivated account)', async () => {
    linkService.findLinkByExternal.mockResolvedValue(null);
    linkService.unlinkExternal.mockResolvedValueOnce({ id: 'link-1' });
    expect(await telegram.handleUpdate(tgMessage('/unlink'))).toBe('command:unlink');
    expect(linkService.unlinkExternal).toHaveBeenCalledWith('telegram', 42);
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([{ method: 'sendMessage', chat: 42, text: 'unlinked text' }]);

    linkService.unlinkExternal.mockResolvedValueOnce(null);
    expect(await telegram.handleUpdate(tgMessage('/unlink'))).toBe('not_linked');
  });

  test('routes commands for the linked sender only', async () => {
    linkService.findLinkByExternal.mockResolvedValue(LINK);
    expect(await telegram.handleUpdate(tgMessage('/pnl week'))).toBe('command:pnl');
    expect(linkService.findLinkByExternal).toHaveBeenCalledWith('telegram', 42);
    expect(commands.executeCommand).toHaveBeenCalledWith(LINK, 'pnl', 'week', 'telegram');
    expect(sentTexts()).toEqual([{ method: 'sendMessage', chat: 42, text: 'P&L today: +$10.00' }]);
  });

  test('a successful reply in the linked chat clears a recorded delivery error', async () => {
    linkService.findLinkByExternal.mockResolvedValue({ ...LINK, delivery_error: 'blocked' });
    await telegram.handleUpdate(tgMessage('/help'));
    expect(linkService.setDeliveryError).toHaveBeenCalledWith('link-1', null);

    linkService.setDeliveryError.mockClear();
    linkService.findLinkByExternal.mockResolvedValue(LINK);
    await telegram.handleUpdate(tgMessage('/help'));
    expect(linkService.setDeliveryError).not.toHaveBeenCalled();
  });

  test('a failed reply does not clear the delivery error', async () => {
    linkService.findLinkByExternal.mockResolvedValue({ ...LINK, delivery_error: 'blocked' });
    axios.post.mockRejectedValue({ response: { status: 403, data: { description: 'Forbidden' } } });
    await expect(telegram.handleUpdate(tgMessage('/help'))).rejects.toThrow();
    expect(linkService.setDeliveryError).not.toHaveBeenCalled();
  });

  test('sends card images with sendPhoto as multipart', async () => {
    linkService.findLinkByExternal.mockResolvedValue(LINK);
    commands.executeCommand.mockResolvedValue({ text: 'AAPL long', image: { buffer: Buffer.from('png'), filename: 'c.png' } });
    await telegram.handleUpdate(tgMessage('/card'));
    const [url, body] = axios.post.mock.calls[0];
    expect(url).toMatch(/\/sendPhoto$/);
    expect(body).toBeInstanceOf(FormData);
    expect(body.get('chat_id')).toBe('42');
    expect(body.get('caption')).toBe('AAPL long');
  });

  test('group messages: ignores unaddressed commands and never sends data for addressed ones', async () => {
    linkService.findLinkByExternal.mockResolvedValue(LINK);
    expect(await telegram.handleUpdate(tgMessage('/pnl', { chatType: 'group', chatId: -100 }))).toBe('ignored');
    expect(await telegram.handleUpdate(tgMessage('hello', { chatType: 'supergroup', chatId: -100 }))).toBe('ignored');
    expect(await telegram.handleUpdate(tgMessage('/pnl@TradeTallyBot', { chatType: 'group', chatId: -100 }))).toBe('group_redirect');
    expect(commands.executeCommand).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([{ method: 'sendMessage', chat: -100, text: expect.stringMatching(/only answer in a private chat/) }]);
  });

  test('group commands from unlinked users are ignored entirely', async () => {
    linkService.findLinkByExternal.mockResolvedValue(null);
    expect(await telegram.handleUpdate(tgMessage('/pnl@TradeTallyBot', { chatType: 'group', chatId: -100, fromId: 9 }))).toBe('ignored');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('group /start <code> does not link', async () => {
    await telegram.handleUpdate(tgMessage(`/start@TradeTallyBot ${'y'.repeat(43)}`, { chatType: 'group', chatId: -5 }));
    expect(linkService.consumeLinkCode).not.toHaveBeenCalled();
  });

  test('ignores commands addressed to a different bot', async () => {
    expect(await telegram.handleUpdate(tgMessage('/pnl@OtherBot'))).toBe('ignored');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('API errors never expose the token-bearing URL', async () => {
    axios.post.mockRejectedValue(Object.assign(new Error('Request failed https://api.telegram.org/bot123:abc/sendMessage'), {
      response: { status: 403, data: { description: 'Forbidden: bot was blocked by the user' } }
    }));
    const error = await telegram.sendMessage(42, 'hi').catch(e => e);
    expect(error.blocked).toBe(true);
    expect(error.message).not.toContain('123:abc');
  });
});

describe('Discord interaction routing', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DISCORD_BOT_APPLICATION_ID = '111';
    process.env.DISCORD_BOT_PUBLIC_KEY = 'a'.repeat(64);
    process.env.DISCORD_BOT_TOKEN = 'bot-token';
    global.fetch = fetchMock;
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'msg' }) });
    commands.executeCommand.mockResolvedValue({ text: 'P&L today: +$10.00' });
  });

  afterAll(() => {
    delete process.env.DISCORD_BOT_APPLICATION_ID;
    delete process.env.DISCORD_BOT_PUBLIC_KEY;
    delete process.env.DISCORD_BOT_TOKEN;
  });

  function command(name, options = [], extra = {}) {
    return { id: 'i1', type: 2, application_id: '111', token: 'itok', context: 0, member: { user: { id: '555', username: 'trader' } }, data: { name, options }, ...extra };
  }

  test('answers PING with PONG', async () => {
    expect((await discord.handleInteraction({ type: 1 })).response).toEqual({ type: 1 });
  });

  test('rejects interactions for another application', async () => {
    const { response, followUp } = await discord.handleInteraction(command('pnl', [], { application_id: '999' }));
    expect(response.data.flags).toBe(64);
    expect(followUp).toBeUndefined();
  });

  test.each(['pnl', 'trades', 'note', 'card', 'unlink'])('/%s defers ephemerally', async (name) => {
    const { response, followUp } = await discord.handleInteraction(command(name));
    expect(response).toEqual({ type: 5, data: { flags: 64 } });
    expect(typeof followUp).toBe('function');
  });

  test('help and link replies are ephemeral', async () => {
    linkService.consumeLinkCode.mockResolvedValue({ ok: false, reason: 'invalid_code' });
    expect((await discord.handleInteraction(command('help'))).response.data.flags).toBe(64);
    expect((await discord.handleInteraction(command('link', [{ name: 'code', value: 'bad' }]))).response.data.flags).toBe(64);
  });

  test('/card share:True still defers ephemerally', async () => {
    const { response } = await discord.handleInteraction(command('card', [{ name: 'share', type: 5, value: true }]));
    expect(response).toEqual({ type: 5, data: { flags: 64 } });
    const notShared = await discord.handleInteraction(command('card', [{ name: 'share', type: 5, value: false }]));
    expect(notShared.response.data.flags).toBe(64);
  });

  test('/card share:True posts a rendered card as a public followup after editing the original', async () => {
    linkService.findLinkByExternal.mockResolvedValue({ ...LINK, platform: 'discord' });
    commands.executeCommand.mockResolvedValue({ text: 'AAPL long', image: { buffer: Buffer.from('png'), filename: 'card.png' }, public: true });
    const { followUp } = await discord.handleInteraction(command('card', [{ name: 'share', type: 5, value: true }]));
    await followUp();
    expect(fetchMock.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['PATCH', 'https://discord.com/api/v10/webhooks/111/itok/messages/@original'],
      ['POST', 'https://discord.com/api/v10/webhooks/111/itok']
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).content).toMatch(/Posting your card/);
    const form = fetchMock.mock.calls[1][1].body;
    const payloadJson = JSON.parse(form.get('payload_json'));
    expect(payloadJson.flags).toBeUndefined();
    expect(payloadJson.content).toBe('AAPL long');
  });

  test.each([
    ['not linked', null, null],
    ['no trades today', { ...LINK, platform: 'discord' }, { text: 'No closed trades today, so there is no card to share yet.' }]
  ])('/card share:True with %s never posts in the channel', async (_label, link, result) => {
    linkService.findLinkByExternal.mockResolvedValue(link);
    if (result) commands.executeCommand.mockResolvedValue(result);
    const { response, followUp } = await discord.handleInteraction(command('card', [{ name: 'share', type: 5, value: true }]));
    await followUp();
    expect(response.data.flags).toBe(64);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].method).toBe('PATCH');
  });

  test('retries the follow-up edit when Discord has not registered the deferred response yet', async () => {
    const saved = discord.timing.webhookRetryDelaysMs;
    discord.timing.webhookRetryDelaysMs = [0, 0];
    try {
      linkService.findLinkByExternal.mockResolvedValue(null);
      fetchMock
        .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ code: 10008 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'msg' }) });
      const { followUp } = await discord.handleInteraction(command('unlink'));
      await followUp();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toMatch(/messages\/@original$/);

      // Bounded: gives up after the configured retries.
      fetchMock.mockReset();
      fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({ code: 10015 }) });
      await expect(discord.editOriginal('itok', { text: 'x' })).rejects.toMatchObject({ status: 404 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      discord.timing.webhookRetryDelaysMs = saved;
    }
  });

  test('follow-up for an unlinked user sends only the not-linked text', async () => {
    linkService.findLinkByExternal.mockResolvedValue(null);
    const { followUp } = await discord.handleInteraction(command('pnl', [{ name: 'period', value: 'week' }]));
    await followUp();
    expect(commands.executeCommand).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://discord.com/api/v10/webhooks/111/itok/messages/@original');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body).content).toBe('not linked text');
    expect(init.headers.Authorization).toBeUndefined();
  });

  test('/unlink follow-up removes a link that no longer resolves (deactivated account)', async () => {
    linkService.findLinkByExternal.mockResolvedValue(null);
    linkService.unlinkExternal.mockResolvedValueOnce({ id: 'link-1' });
    const { followUp } = await discord.handleInteraction(command('unlink'));
    await followUp();
    expect(linkService.unlinkExternal).toHaveBeenCalledWith('discord', '555');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).content).toBe('unlinked text');

    // Other commands from an unresolved link never unlink.
    linkService.unlinkExternal.mockClear();
    const pnl = await discord.handleInteraction(command('pnl'));
    await pnl.followUp();
    expect(linkService.unlinkExternal).not.toHaveBeenCalled();
  });

  test('follow-up runs the command for the linked user (DM user field) with no mentions allowed', async () => {
    const link = { ...LINK, platform: 'discord', external_user_id: '777' };
    linkService.findLinkByExternal.mockResolvedValue(link);
    const payload = command('note', [{ name: 'text', value: 'stuck to plan' }], { member: undefined, user: { id: '777' }, context: 1 });
    const { followUp } = await discord.handleInteraction(payload);
    await followUp();
    expect(linkService.findLinkByExternal).toHaveBeenCalledWith('discord', '777');
    expect(commands.executeCommand).toHaveBeenCalledWith(link, 'note', 'stuck to plan', 'discord');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).allowed_mentions).toEqual({ parse: [] });
  });

  test('card follow-up uploads the image as files[0] with payload_json attachments', async () => {
    linkService.findLinkByExternal.mockResolvedValue({ ...LINK, platform: 'discord' });
    commands.executeCommand.mockResolvedValue({ text: 'AAPL', image: { buffer: Buffer.from('png'), filename: 'card.png' } });
    const { followUp } = await discord.handleInteraction(command('card'));
    await followUp();
    const form = fetchMock.mock.calls[0][1].body;
    expect(form).toBeInstanceOf(FormData);
    expect(JSON.parse(form.get('payload_json')).attachments).toEqual([{ id: 0, filename: 'card.png' }]);
    expect(form.get('files[0]')).toBeTruthy();
  });

  test('link from the bot DM stores the DM channel for recaps', async () => {
    linkService.consumeLinkCode.mockResolvedValue({ ok: true, link: LINK });
    await discord.handleInteraction(command('link', [{ name: 'code', value: 'z'.repeat(43) }], { context: 1, channel_id: 'dm-9', member: undefined, user: { id: '777', username: 'u' } }));
    expect(linkService.consumeLinkCode).toHaveBeenCalledWith(expect.objectContaining({ platform: 'discord', externalUserId: '777', externalChatId: 'dm-9' }));
  });

  test('a DM opened for a chat account that has since been replaced is not used', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'dm-a' }) });
    linkService.setChatId.mockResolvedValueOnce(false); // the link was relinked meanwhile
    const link = { id: 'link-1', platform: 'discord', external_user_id: 'account-a', external_chat_id: null };
    await expect(discord.sendDirect(link, { text: 'Daily recap' })).rejects.toThrow();
    expect(linkService.setChatId).toHaveBeenCalledWith('link-1', 'dm-a', 'account-a');
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the DM open; no message sent

    fetchMock.mockClear();
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'dm-a' }) });
    linkService.setChatId.mockResolvedValueOnce(true);
    await discord.sendDirect(link, { text: 'Daily recap' });
    expect(fetchMock.mock.calls[1][0]).toBe('https://discord.com/api/v10/channels/dm-a/messages');
  });

  test('escapes markdown in plain text output', () => {
    expect(discord.escapeMarkdown('a*b_c|d')).toBe('a\\*b\\_c\\|d');
  });

  test('command definitions are user-installable and usable in DMs', () => {
    for (const def of discord.commandDefinitions()) {
      expect(def.integration_types).toEqual([0, 1]);
      expect(def.contexts).toEqual([0, 1, 2]);
      expect(def.name).toMatch(/^[a-z]{1,32}$/);
    }
  });
});
