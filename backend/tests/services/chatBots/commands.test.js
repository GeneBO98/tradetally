jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../../src/services/tradeQueries', () => ({ getAnalytics: jest.fn(), findByUser: jest.fn() }));
jest.mock('../../../src/models/Trade', () => ({ findById: jest.fn() }));
jest.mock('../../../src/models/Diary', () => ({ findTodaysEntry: jest.fn(), update: jest.fn(), create: jest.fn() }));
jest.mock('../../../src/services/shareCardImageService', () => ({ renderTradeCardPng: jest.fn() }));
jest.mock('../../../src/utils/displayCurrency', () => ({ resolveDisplayCurrency: jest.fn(), getRatesToDisplay: jest.fn() }));
jest.mock('../../../src/utils/timezone', () => ({
  ...jest.requireActual('../../../src/utils/timezone'),
  getUserTimezone: jest.fn()
}));
jest.mock('../../../src/services/chatBots/linkService', () => ({ unlinkExternal: jest.fn() }));
jest.mock('../../../src/utils/tradeFx', () => ({
  ...jest.requireActual('../../../src/utils/tradeFx'),
  getUsdRateMap: jest.fn()
}));

const db = require('../../../src/config/database');
const { getUsdRateMap } = require('../../../src/utils/tradeFx');

const TradeQueries = require('../../../src/services/tradeQueries');
const Trade = require('../../../src/models/Trade');
const Diary = require('../../../src/models/Diary');
const { renderTradeCardPng } = require('../../../src/services/shareCardImageService');
const { resolveDisplayCurrency, getRatesToDisplay } = require('../../../src/utils/displayCurrency');
const { getUserTimezone } = require('../../../src/utils/timezone');
const linkService = require('../../../src/services/chatBots/linkService');
const commands = require('../../../src/services/chatBots/commands');

const LINK = { id: 'link-1', user_id: 'user-1', platform: 'telegram', external_user_id: '42' };

// Fake diary_entries table behind the transaction client.
let diaryRows = [];
const tick = () => new Promise(resolve => setImmediate(resolve));
async function diarySql(sql, params) {
  await tick();
  if (/^\s*SELECT id, content FROM diary_entries/.test(sql)) {
    const rows = diaryRows.filter(r => r.user_id === params[0] && r.entry_date === params[1]);
    return { rows: rows.slice(-1).map(r => ({ ...r })) };
  }
  if (/^\s*UPDATE diary_entries/.test(sql)) {
    const row = diaryRows.find(r => r.id === params[1] && r.user_id === params[2]);
    row.content = params[0];
    return { rows: [row] };
  }
  if (/^\s*INSERT INTO diary_entries/.test(sql)) {
    const row = { id: `d${diaryRows.length + 1}`, user_id: params[0], entry_date: params[1], content: params[3], entry_type: params[5] };
    diaryRows.push(row);
    return { rows: [row] };
  }
  return { rows: [] };
}

// withTransaction whose advisory lock is a real per-key mutex.
function lockingTransactions() {
  const held = new Map();
  db.withTransaction.mockImplementation(async (fn) => {
    const release = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        if (/pg_advisory_xact_lock/.test(sql)) {
          const key = params[0];
          while (held.has(key)) await held.get(key);
          let unlock;
          held.set(key, new Promise((resolve) => { unlock = resolve; }));
          release.push(() => { held.delete(key); unlock(); });
          return { rows: [] };
        }
        return diarySql(sql, params);
      })
    };
    try {
      return await fn(client);
    } finally {
      release.forEach(r => r());
    }
  });
}

describe('chat bot commands', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    diaryRows = [];
    lockingTransactions();
    getUsdRateMap.mockResolvedValue({ USD: 1, EUR: 0.8 });
    getUserTimezone.mockResolvedValue('America/New_York');
    resolveDisplayCurrency.mockResolvedValue('USD');
    getRatesToDisplay.mockResolvedValue({ USD: 1 });
    TradeQueries.getAnalytics.mockResolvedValue({
      summary: { totalTrades: 4, winningTrades: 3, losingTrades: 1, totalPnL: 250.5, winRate: 75, profitFactor: 2.5, bestTrade: 200, worstTrade: -50, totalCosts: 4 }
    });
  });

  test('refuses to run without a linked user', async () => {
    const result = await commands.executeCommand(null, 'pnl', '', 'telegram');
    expect(result.text).toMatch(/not linked/);
    expect(TradeQueries.getAnalytics).not.toHaveBeenCalled();
  });

  test('/pnl uses dashboard analytics for the linked user with a timezone-aware range', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-02T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const result = await commands.executeCommand(LINK, 'pnl', 'today', 'telegram');
      // 03:00 UTC Dec 2 is still Dec 1 in New York.
      expect(TradeQueries.getAnalytics).toHaveBeenCalledWith('user-1', { startDate: '2026-12-01', endDate: '2026-12-01' });
      expect(result.text).toContain('P&L today: +$250.50');
      expect(result.text).toContain('4 trades - 3 won, 1 lost - win rate 75.0%');

      await commands.executeCommand(LINK, 'pnl', 'week', 'telegram');
      // Dec 1 2026 is a Tuesday; the week starts Monday Nov 30.
      expect(TradeQueries.getAnalytics).toHaveBeenLastCalledWith('user-1', { startDate: '2026-11-30', endDate: '2026-12-01' });

      await commands.executeCommand(LINK, 'pnl', 'month', 'telegram');
      expect(TradeQueries.getAnalytics).toHaveBeenLastCalledWith('user-1', { startDate: '2026-12-01', endDate: '2026-12-01' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('/pnl converts to the display currency and falls back to USD without a rate', async () => {
    resolveDisplayCurrency.mockResolvedValue('EUR');
    getRatesToDisplay.mockResolvedValue({ USD: 0.5 });
    let result = await commands.executeCommand(LINK, 'pnl', '', 'telegram');
    expect(result.text).toContain('+€125.25');

    getRatesToDisplay.mockResolvedValue({ USD: null });
    result = await commands.executeCommand(LINK, 'pnl', '', 'telegram');
    expect(result.text).toContain('+$250.50');
  });

  test('/pnl rejects unknown periods', async () => {
    const result = await commands.executeCommand(LINK, 'pnl', 'year', 'telegram');
    expect(result.text).toMatch(/Usage/);
    expect(TradeQueries.getAnalytics).not.toHaveBeenCalled();
  });

  test('/trades lists the last five closed trades', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { symbol: 'aapl', side: 'long', pnl: '120.5', exit_time: '2026-11-30T20:00:00Z' },
      { symbol: 'TSLA', side: 'short', pnl: '-40', exit_time: '2026-11-29T15:00:00Z' }
    ]);
    const result = await commands.executeCommand(LINK, 'trades', '', 'telegram');
    expect(TradeQueries.findByUser).toHaveBeenCalledWith('user-1', { status: 'closed', limit: 5 });
    expect(result.text).toContain('AAPL long +$120.50 - Nov 30');
    expect(result.text).toContain('TSLA short -$40.00');
  });

  test('/trades shows a date-only trade_date as that calendar day in negative-UTC timezones', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { symbol: 'SPY', side: 'long', pnl: '10', exit_time: null, trade_date: '2026-12-01' }
    ]);
    const result = await commands.executeCommand(LINK, 'trades', '', 'telegram');
    expect(result.text).toContain('SPY long +$10.00 - Dec 1');
  });

  test('/trades converts trades stored in their original currency to USD before display', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { symbol: 'SAP', side: 'long', pnl: '80', original_currency: 'EUR', exit_time: '2026-11-30T15:00:00Z' },
      { symbol: 'AAPL', side: 'long', pnl: '10', exit_time: '2026-11-30T15:00:00Z' }
    ]);
    const result = await commands.executeCommand(LINK, 'trades', '', 'telegram');
    // 80 EUR at 0.8 EUR per USD is $100.
    expect(result.text).toContain('SAP long +$100.00');
    expect(result.text).toContain('AAPL long +$10.00');
  });

  test('/note appends to today\'s journal entry (local date)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-02T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      diaryRows = [{ id: 'd1', user_id: 'user-1', entry_date: '2026-12-01', content: 'Morning plan\n', entry_type: 'diary' }];
      const result = await commands.executeCommand(LINK, 'note', 'Cut the loser fast', 'discord');
      expect(diaryRows).toHaveLength(1);
      expect(diaryRows[0].content).toBe('Morning plan\n\nCut the loser fast');
      expect(result.text).toMatch(/from Discord/);
    } finally {
      jest.useRealTimers();
    }
  });

  test('/note creates today\'s entry when none exists', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-02T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await commands.executeCommand(LINK, 'note', 'First note', 'telegram');
      expect(diaryRows).toEqual([expect.objectContaining({ user_id: 'user-1', entry_date: '2026-12-01', content: 'First note', entry_type: 'diary' })]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('/note: two concurrent notes both land in one entry', async () => {
    await Promise.all([
      commands.executeCommand(LINK, 'note', 'first', 'telegram'),
      commands.executeCommand(LINK, 'note', 'second', 'discord')
    ]);
    expect(diaryRows).toHaveLength(1);
    expect(diaryRows[0].content).toBe('first\n\nsecond');
  });

  test('/note completes with a one-connection pool (no second connection while holding the lock)', async () => {
    // Pool of one shared by db.query and withTransaction. The Diary model
    // uses db.query, so routing its calls through the pool models the real one.
    let busy = false;
    const waiters = [];
    const acquire = async () => { while (busy) await new Promise(resolve => waiters.push(resolve)); busy = true; };
    const release = () => { busy = false; const next = waiters.shift(); if (next) next(); };
    const viaPool = (fn) => async (...args) => { await acquire(); try { return await fn(...args); } finally { release(); } };
    db.query.mockImplementation(viaPool(async () => ({ rows: [] })));
    Diary.findTodaysEntry.mockImplementation(() => db.query('SELECT diary'));
    Diary.create.mockImplementation(() => db.query('INSERT diary'));
    const inner = db.withTransaction.getMockImplementation();
    db.withTransaction.mockImplementation(viaPool(inner));

    const outcome = await Promise.race([
      commands.executeCommand(LINK, 'note', 'solo', 'telegram').then(() => 'done'),
      new Promise(resolve => setTimeout(() => resolve('stuck'), 300))
    ]);
    expect(outcome).toBe('done');
    db.query.mockReset();
  });

  test('/note validates input', async () => {
    expect((await commands.executeCommand(LINK, 'note', '   ', 'telegram')).text).toMatch(/Usage/);
    expect((await commands.executeCommand(LINK, 'note', 'x'.repeat(2001), 'telegram')).text).toMatch(/limited/);
    expect(Diary.findTodaysEntry).not.toHaveBeenCalled();
  });

  test('/card picks the latest exit today in the user\'s timezone, not the latest entry', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-02T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      db.query.mockResolvedValueOnce({ rows: [] });
      await commands.executeCommand(LINK, 'card', '', 'telegram');
      const [sql, params] = db.query.mock.calls[0];
      expect(params).toEqual(['user-1', 'America/New_York', '2026-12-01']);
      expect(sql).toMatch(/\(t\.exit_time AT TIME ZONE \$2\)::date = \$3::date/);
      expect(sql).toMatch(/ORDER BY t\.exit_time DESC NULLS LAST/);
      expect(TradeQueries.findByUser).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('/card renders the most recent closed trade today, owned by the user', async () => {
    db.query.mockResolvedValue({ rows: [{ id: 't1' }] });
    Trade.findById.mockResolvedValue({ id: 't1', user_id: 'user-1', symbol: 'NVDA', side: 'long', pnl: 99 });
    renderTradeCardPng.mockResolvedValue(Buffer.from('png'));
    const result = await commands.executeCommand(LINK, 'card', 'share', 'discord');
    expect(Trade.findById).toHaveBeenCalledWith('t1', 'user-1');
    expect(result.image.filename).toBe('tradetally-nvda.png');
    expect(result.public).toBe(true);
    expect(result.text).toBe('NVDA long');

    const privateResult = await commands.executeCommand(LINK, 'card', '', 'discord');
    expect(privateResult.text).toBe('NVDA long - +$99.00');
  });

  test('/card does not render another user\'s trade', async () => {
    db.query.mockResolvedValue({ rows: [{ id: 't1' }] });
    Trade.findById.mockResolvedValue({ id: 't1', user_id: 'someone-else' });
    const result = await commands.executeCommand(LINK, 'card', '', 'telegram');
    expect(result.image).toBeUndefined();
    expect(renderTradeCardPng).not.toHaveBeenCalled();
  });

  test('/unlink removes the link for the sender', async () => {
    await commands.executeCommand(LINK, 'unlink', '', 'telegram');
    expect(linkService.unlinkExternal).toHaveBeenCalledWith('telegram', '42');
  });

  test('recap message is null on a day without trades', async () => {
    TradeQueries.getAnalytics.mockResolvedValue({ summary: { totalTrades: 0 } });
    expect(await commands.recapMessage('user-1')).toBeNull();
  });
});
