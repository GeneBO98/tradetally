jest.mock('../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../src/models/User', () => ({ findById: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ isProUser: jest.fn(), isBillingEnabled: jest.fn(async () => true), getUserTier: jest.fn() }));
jest.mock('../../src/services/chatBots/linkService', () => ({
  markProcessed: jest.fn(),
  listLinks: jest.fn(),
  issueLinkCode: jest.fn(),
  updateSettings: jest.fn(),
  unlinkUser: jest.fn(),
  findLinkByExternal: jest.fn(),
  consumeLinkCode: jest.fn()
}));
jest.mock('../../src/services/chatBots/telegram', () => ({
  ...jest.requireActual('../../src/services/chatBots/telegram'),
  handleUpdate: jest.fn()
}));
jest.mock('../../src/services/chatBots/commands', () => ({
  executeCommand: jest.fn(),
  helpText: jest.fn(() => 'help'),
  notLinkedText: jest.fn(() => 'not linked'),
  NOTE_MAX_LENGTH: 2000
}));
jest.mock('../../src/services/chatBots/notifications', () => ({ deliver: jest.fn(async () => true) }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const User = require('../../src/models/User');
const TierService = require('../../src/services/tierService');
const linkService = require('../../src/services/chatBots/linkService');
const telegram = require('../../src/services/chatBots/telegram');
const commands = require('../../src/services/chatBots/commands');
const webhookRoutes = require('../../src/routes/chatBotsWebhook.routes');
const sessionRoutes = require('../../src/routes/chatBots.routes');
const { generateToken, clearAuthUserCache } = require('../../src/middleware/auth');

const ENV_KEYS = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME', 'TELEGRAM_WEBHOOK_SECRET', 'DISCORD_BOT_APPLICATION_ID', 'DISCORD_BOT_PUBLIC_KEY', 'DISCORD_BOT_TOKEN'];
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUBLIC_KEY_HEX = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');

function enableAll() {
  process.env.TELEGRAM_BOT_TOKEN = '123:abc';
  process.env.TELEGRAM_BOT_USERNAME = 'TradeTallyBot';
  process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_secret';
  process.env.DISCORD_BOT_APPLICATION_ID = '111';
  process.env.DISCORD_BOT_PUBLIC_KEY = PUBLIC_KEY_HEX;
  process.env.DISCORD_BOT_TOKEN = 'bot-token';
}

// Mounted exactly as server.js will: webhook router before any JSON parser.
function buildApp(tasks) {
  const app = express();
  app.use('/api/chat-bots/webhooks', webhookRoutes.createRouter({ defer: (task) => tasks.push(task) }));
  app.use(express.json());
  app.use('/api/chat-bots', sessionRoutes);
  return app;
}

function signed(body, ts = String(Math.floor(Date.now() / 1000))) {
  const raw = Buffer.from(JSON.stringify(body));
  const sig = crypto.sign(null, Buffer.concat([Buffer.from(ts), raw]), privateKey).toString('hex');
  return { raw: raw.toString("utf8"), headers: { 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts, 'Content-Type': 'application/json' } };
}

describe('chat bot routes', () => {
  let tasks;
  let app;
  let token;

  beforeEach(() => {
    jest.clearAllMocks();
    ENV_KEYS.forEach(k => delete process.env[k]);
    clearAuthUserCache();
    process.env.JWT_SECRET = 'chat-bots-test-secret';
    const user = { id: 'user-1', email: 'u@example.com', username: 'u', role: 'user', is_active: true, session_version: 1, timezone: 'UTC' };
    User.findById.mockResolvedValue(user);
    token = generateToken(user);
    tasks = [];
    app = buildApp(tasks);
    linkService.markProcessed.mockResolvedValue(true);
    TierService.isProUser.mockResolvedValue(false);
  });

  afterAll(() => ENV_KEYS.forEach(k => delete process.env[k]));

  describe('when unconfigured (dark)', () => {
    test('status reports enabled:false and other endpoints 404', async () => {
      const status = await request(app).get('/api/chat-bots/status').set('Authorization', `Bearer ${token}`);
      expect(status.body).toEqual({ enabled: false });
      const code = await request(app).post('/api/chat-bots/telegram/link-code').set('Authorization', `Bearer ${token}`);
      expect(code.status).toBe(404);
      expect((await request(app).post('/api/chat-bots/webhooks/telegram').send({})).status).toBe(404);
      expect((await request(app).post('/api/chat-bots/webhooks/discord').send({ type: 1 })).status).toBe(404);
    });
  });

  describe('Telegram webhook', () => {
    beforeEach(enableAll);

    test('rejects a missing or wrong secret header', async () => {
      const res = await request(app).post('/api/chat-bots/webhooks/telegram').set('X-Telegram-Bot-Api-Secret-Token', 'nope').send({ update_id: 1 });
      expect(res.status).toBe(401);
      expect(linkService.markProcessed).not.toHaveBeenCalled();
    });

    test('acks a verified update, then handles it once', async () => {
      const update = { update_id: 77, message: { text: '/help', chat: { id: 1, type: 'private' }, from: { id: 1 } } };
      const res = await request(app).post('/api/chat-bots/webhooks/telegram')
        .set('X-Telegram-Bot-Api-Secret-Token', 'tg_secret').send(update);
      expect(res.status).toBe(200);
      expect(linkService.markProcessed).toHaveBeenCalledWith('telegram', 77);
      expect(tasks).toHaveLength(1);
      await tasks[0]();
      expect(telegram.handleUpdate).toHaveBeenCalledWith(update);

      linkService.markProcessed.mockResolvedValue(false);
      const repeat = await request(app).post('/api/chat-bots/webhooks/telegram')
        .set('X-Telegram-Bot-Api-Secret-Token', 'tg_secret').send(update);
      expect(repeat.status).toBe(200);
      expect(tasks).toHaveLength(1);
    });
  });

  describe('Discord interactions', () => {
    beforeEach(enableAll);

    test('answers a signed PING', async () => {
      const { raw, headers } = signed({ type: 1 });
      const res = await request(app).post('/api/chat-bots/webhooks/discord').set(headers).send(raw);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ type: 1 });
    });

    test('401s an invalid signature and a replayed timestamp', async () => {
      const { raw, headers } = signed({ type: 1 });
      const tampered = await request(app).post('/api/chat-bots/webhooks/discord').set(headers).send('{"type":2}');
      expect(tampered.status).toBe(401);

      const stale = signed({ type: 1 }, String(Math.floor(Date.now() / 1000) - 600));
      const replay = await request(app).post('/api/chat-bots/webhooks/discord').set(stale.headers).send(stale.raw);
      expect(replay.status).toBe(401);
      expect(raw).toBeTruthy();
    });

    test('a slash command defers ephemerally and a duplicate interaction id is not re-run', async () => {
      linkService.findLinkByExternal.mockResolvedValue(null);
      const interaction = { id: 'int-1', type: 2, application_id: '111', token: 'itok', member: { user: { id: '555' } }, data: { name: 'pnl' } };
      const first = signed(interaction);
      const res = await request(app).post('/api/chat-bots/webhooks/discord').set(first.headers).send(first.raw);
      expect(res.body).toEqual({ type: 5, data: { flags: 64 } });
      expect(tasks).toHaveLength(1);

      linkService.markProcessed.mockResolvedValue(false);
      const again = signed(interaction);
      const dup = await request(app).post('/api/chat-bots/webhooks/discord').set(again.headers).send(again.raw);
      expect(dup.body.data.flags).toBe(64);
      expect(tasks).toHaveLength(1);
      expect(commands.executeCommand).not.toHaveBeenCalled();
    });

    test('the Discord follow-up starts only after the deferred response has been written', async () => {
      linkService.findLinkByExternal.mockResolvedValue(null);
      let currentRes = null;
      const finishedAtDefer = [];
      const probe = express();
      probe.use((req, res, next) => { currentRes = res; next(); });
      probe.use('/api/chat-bots/webhooks', webhookRoutes.createRouter({
        defer: () => finishedAtDefer.push(currentRes.writableFinished)
      }));
      const interaction = signed({ id: 'int-2', type: 2, application_id: '111', token: 'itok', member: { user: { id: '555' } }, data: { name: 'pnl' } });
      const res = await request(probe).post('/api/chat-bots/webhooks/discord').set(interaction.headers).send(interaction.raw);
      expect(res.body).toEqual({ type: 5, data: { flags: 64 } });
      expect(finishedAtDefer).toEqual([true]);
    });
  });

  describe('session routes', () => {
    beforeEach(enableAll);

    test('status lists configured platforms and the user\'s links without external ids', async () => {
      linkService.listLinks.mockResolvedValue([{ platform: 'telegram', external_user_id: '42', external_chat_id: '42', external_username: 'trader', recap_enabled: true, recap_time: '16:15:00', trade_alerts_enabled: false }]);
      const res = await request(app).get('/api/chat-bots/status').set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.enabled).toBe(true);
      expect(res.body.platforms.telegram.link).toMatchObject({ username: 'trader', recapEnabled: true, recapTime: '16:15' });
      expect(res.body.platforms.discord.installUrl).toBe('https://discord.com/oauth2/authorize?client_id=111&integration_type=1&scope=applications.commands');
      expect(JSON.stringify(res.body)).not.toContain('"42"');
    });

    test('link code: Telegram deep link and Discord command', async () => {
      linkService.issueLinkCode.mockResolvedValue({ code: 'C'.repeat(43), expiresAt: new Date('2026-12-01T00:10:00Z') });
      const tg = await request(app).post('/api/chat-bots/telegram/link-code').set('Authorization', `Bearer ${token}`);
      expect(tg.status).toBe(201);
      expect(tg.body.deepLink).toBe(`https://t.me/TradeTallyBot?start=${'C'.repeat(43)}`);
      const dc = await request(app).post('/api/chat-bots/discord/link-code').set('Authorization', `Bearer ${token}`);
      expect(dc.body.command).toBe(`/link code:${'C'.repeat(43)}`);
    });

    test('trade alerts require Pro; recap settings do not', async () => {
      const alerts = await request(app).put('/api/chat-bots/telegram/settings').set('Authorization', `Bearer ${token}`).send({ tradeAlertsEnabled: true });
      expect(alerts.status).toBe(403);
      expect(linkService.updateSettings).not.toHaveBeenCalled();

      linkService.updateSettings.mockResolvedValue({ recap_enabled: true, recap_time: '17:00:00' });
      const recap = await request(app).put('/api/chat-bots/telegram/settings').set('Authorization', `Bearer ${token}`).send({ recapEnabled: true, recapTime: '17:00' });
      expect(recap.status).toBe(200);
      expect(recap.body.link.recapTime).toBe('17:00');
    });

    test('settings reject a non-string recapTime with 400', async () => {
      linkService.updateSettings.mockImplementationOnce(jest.requireActual('../../src/services/chatBots/linkService').updateSettings);
      const res = await request(app).put('/api/chat-bots/telegram/settings').set('Authorization', `Bearer ${token}`).send({ recapTime: ['16:15'] });
      expect(res.status).toBe(400);
    });

    test('requires authentication', async () => {
      expect((await request(app).get('/api/chat-bots/status')).status).toBe(401);
    });
  });
});
