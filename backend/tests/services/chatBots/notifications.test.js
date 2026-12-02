jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../../src/services/tierService', () => ({ isProUser: jest.fn() }));
jest.mock('../../../src/services/chatBots/commands', () => ({
  recapMessage: jest.fn(),
  userContext: jest.fn(async () => ({ timezone: 'UTC', currency: 'USD', rate: 1 })),
  formatMoney: jest.fn((v) => `${Number(v) < 0 ? '-' : '+'}$${Math.abs(Number(v)).toFixed(2)}`),
  helpText: jest.fn(),
  notLinkedText: jest.fn(),
  NOTE_MAX_LENGTH: 2000
}));
jest.mock('../../../src/services/chatBots/telegram', () => ({ sendResult: jest.fn() }));
jest.mock('../../../src/services/chatBots/discord', () => ({ sendDirect: jest.fn() }));
jest.mock('../../../src/services/chatBots/linkService', () => ({ setDeliveryError: jest.fn(), pruneExpired: jest.fn() }));

const db = require('../../../src/config/database');
const TierService = require('../../../src/services/tierService');
const commands = require('../../../src/services/chatBots/commands');
const telegram = require('../../../src/services/chatBots/telegram');
const linkService = require('../../../src/services/chatBots/linkService');
const notifications = require('../../../src/services/chatBots/notifications');
const { publish } = require('../../../src/events/domainEvents');

function enableTelegram() {
  process.env.TELEGRAM_BOT_TOKEN = '123:abc';
  process.env.TELEGRAM_BOT_USERNAME = 'TradeTallyBot';
  process.env.TELEGRAM_WEBHOOK_SECRET = 'secret_1';
}

describe('chat bot notifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    enableTelegram();
    telegram.sendResult.mockReset();
    telegram.sendResult.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_USERNAME;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
  });

  test('recap job is a no-op when no bot is configured', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(await notifications.runDailyRecaps()).toEqual({ skipped: true, sent: 0 });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('sends a recap once the local recap time has passed and the day is claimed', async () => {
    const now = new Date('2026-12-01T21:30:00Z'); // 16:30 in New York
    const early = { id: 'l1', user_id: 'u1', platform: 'telegram', external_chat_id: '1', recap_time: '17:00:00', timezone: 'America/New_York' };
    const due = { id: 'l2', user_id: 'u2', platform: 'telegram', external_chat_id: '2', recap_time: '16:15:00', timezone: 'America/New_York' };
    const badTz = { id: 'l3', user_id: 'u3', platform: 'telegram', external_chat_id: '3', recap_time: '16:15:00', timezone: 'Not/AZone' };
    db.query
      .mockResolvedValueOnce({ rows: [early, due, badTz] })
      .mockResolvedValueOnce({ rows: [{ id: 'l2' }] }) // claim for l2
      .mockResolvedValueOnce({ rows: [] }); // l3 (UTC fallback, 21:30) already claimed today
    commands.recapMessage.mockResolvedValue({ text: 'Daily recap' });

    const result = await notifications.runDailyRecaps(now);
    expect(result).toMatchObject({ claimed: 1, sent: 1 });
    expect(db.query.mock.calls[1][1]).toEqual(['l2', '2026-12-01']);
    expect(db.query.mock.calls[2][1]).toEqual(['l3', '2026-12-01']);
    expect(commands.recapMessage).toHaveBeenCalledWith('u2', now);
    expect(telegram.sendResult).toHaveBeenCalledWith('2', { text: 'Daily recap' });
    expect(linkService.pruneExpired).toHaveBeenCalled();
  });

  test('gives the recap day back when building the recap fails before any send', async () => {
    const now = new Date('2026-12-01T21:30:00Z');
    const link = { id: 'l9', user_id: 'u9', platform: 'telegram', external_chat_id: '9', recap_time: '16:15:00', timezone: 'America/New_York', last_recap_date: '2026-11-30' };
    db.query.mockImplementation(async (sql) => (/RETURNING id/.test(sql) ? { rows: [{ id: 'l9' }] } : { rows: [link] }));
    commands.recapMessage.mockRejectedValue(new Error('connection terminated'));

    await notifications.runDailyRecaps(now);
    const release = db.query.mock.calls.find(([sql]) => /SET last_recap_date = \$3::date/.test(sql));
    expect(release[1]).toEqual(['l9', '2026-12-01', '2026-11-30']);
    expect(telegram.sendResult).not.toHaveBeenCalled();

    // Bounded: after three failed builds the day stays claimed.
    db.query.mockClear();
    await notifications.runDailyRecaps(now);
    await notifications.runDailyRecaps(now);
    await notifications.runDailyRecaps(now);
    await notifications.runDailyRecaps(now);
    const releases = db.query.mock.calls.filter(([sql]) => /SET last_recap_date = \$3::date/.test(sql));
    expect(releases).toHaveLength(1);
    db.query.mockReset();
  });

  test('retries a delivery once on 429/5xx but never on errors that may have delivered', async () => {
    const link = { id: 'l1', platform: 'telegram', external_chat_id: '1' };
    telegram.sendResult
      .mockRejectedValueOnce(Object.assign(new Error('telegram_sendMessage_failed: 429'), { status: 429 }))
      .mockResolvedValueOnce({});
    expect(await notifications.deliver(link, { text: 'x' }, { retryDelayMs: 0 })).toBe(true);
    expect(telegram.sendResult).toHaveBeenCalledTimes(2);

    telegram.sendResult.mockReset();
    telegram.sendResult.mockRejectedValue(Object.assign(new Error('timeout'), { status: null }));
    expect(await notifications.deliver(link, { text: 'x' }, { retryDelayMs: 0 })).toBe(false);
    expect(telegram.sendResult).toHaveBeenCalledTimes(1);
  });

  test('records a blocked delivery', async () => {
    telegram.sendResult.mockRejectedValue(Object.assign(new Error('telegram_sendMessage_failed: 403'), { blocked: true }));
    const ok = await notifications.deliver({ id: 'l1', platform: 'telegram', external_chat_id: '1' }, { text: 'x' });
    expect(ok).toBe(false);
    expect(linkService.setDeliveryError).toHaveBeenCalledWith('l1', 'blocked');
  });

  test('trade alerts are Pro only', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'l1', platform: 'telegram', trade_alerts_enabled_at: new Date() }] });
    TierService.isProUser.mockResolvedValue(false);
    expect(await notifications.processUserTradeAlerts('u1')).toEqual({ sent: 0 });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(telegram.sendResult).not.toHaveBeenCalled();
  });

  test('trade alerts skip deactivated accounts, count every trade and normalize P&L to USD', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    await notifications.processUserTradeAlerts('u1');
    expect(db.query.mock.calls[0][0]).toMatch(/COALESCE\(u\.is_active, TRUE\) = TRUE/);

    const link = { id: 'l1', platform: 'telegram', external_chat_id: '9', trade_alerts_enabled_at: new Date() };
    db.query.mockReset();
    db.query
      .mockResolvedValueOnce({ rows: [link] })
      .mockResolvedValueOnce({ rows: [] });
    TierService.isProUser.mockResolvedValue(true);
    await notifications.processUserTradeAlerts('u1');
    const [candidateSql] = db.query.mock.calls[1];
    expect(candidateSql).not.toMatch(/LIMIT/);
    expect(candidateSql).toMatch(/trade_amount_usd\(t\.pnl,/);
  });

  test('a CSV import.completed event (user only in the payload) schedules alerts', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      db.query.mockResolvedValue({ rows: [] });
      expect(notifications.startEventBridge()).toBe(true);
      await publish('import.completed', { user_id: 'u-csv', import_id: 'i1' }, { source: 'trade.controller' });
      await jest.advanceTimersByTimeAsync(5000);
      expect(db.query.mock.calls[0][1][0]).toBe('u-csv');
    } finally {
      notifications.stopEventBridge();
      jest.useRealTimers();
      db.query.mockReset();
    }
  });

  test('trade alerts send only trades claimed by this run', async () => {
    const link = { id: 'l1', platform: 'telegram', external_chat_id: '9', trade_alerts_enabled_at: new Date() };
    db.query
      .mockResolvedValueOnce({ rows: [link] })
      .mockResolvedValueOnce({ rows: [
        { id: 't1', symbol: 'aapl', side: 'long', pnl: '50' },
        { id: 't2', symbol: 'msft', side: 'short', pnl: '-20' }
      ] })
      .mockResolvedValueOnce({ rows: [{ trade_id: 't1' }] });
    TierService.isProUser.mockResolvedValue(true);

    expect(await notifications.processUserTradeAlerts('u1')).toEqual({ sent: 1 });
    expect(db.query.mock.calls[1][1]).toEqual(['u1', link.trade_alerts_enabled_at, 'l1']);
    expect(telegram.sendResult).toHaveBeenCalledTimes(1);
    expect(telegram.sendResult).toHaveBeenCalledWith('9', { text: 'Trade closed: AAPL long +$50.00' });
  });

  test('many closed trades at once become one summary', async () => {
    const link = { id: 'l1', platform: 'telegram', external_chat_id: '9', trade_alerts_enabled_at: new Date() };
    const trades = [1, 2, 3, 4, 5].map(i => ({ id: `t${i}`, symbol: 'ES', side: 'long', pnl: i % 2 ? '10' : '-5' }));
    db.query
      .mockResolvedValueOnce({ rows: [link] })
      .mockResolvedValueOnce({ rows: trades })
      .mockResolvedValueOnce({ rows: trades.map(t => ({ trade_id: t.id })) });
    TierService.isProUser.mockResolvedValue(true);

    await notifications.processUserTradeAlerts('u1');
    expect(telegram.sendResult).toHaveBeenCalledTimes(1);
    expect(telegram.sendResult.mock.calls[0][1].text).toBe("5 trades closed: net +$20.00 (3 won, 2 lost). Send /pnl for today's summary.");
  });
});
