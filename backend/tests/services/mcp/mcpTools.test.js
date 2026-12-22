jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/services/tradeQueries', () => ({
  getAnalytics: jest.fn(),
  findByUser: jest.fn()
}));
jest.mock('../../../src/services/aiChatTradeQuery', () => ({
  buildWhere: jest.fn(async () => ({ whereClause: 'WHERE t.user_id = $1', values: ['user-1'] })),
  getRiskCoverage: jest.fn(async () => ({ total: 42 })),
  rankTradeIds: jest.fn(async () => []),
  safeRows: jest.fn(async () => []),
  getKnownTerms: jest.fn(),
  addDays: jest.requireActual('../../../src/services/aiChatTradeQuery').addDays.bind(jest.requireActual('../../../src/services/aiChatTradeQuery')),
  todayIn: () => '2026-12-01',
  validTimezone: tz => tz || null
}));
jest.mock('../../../src/services/aiChatContext', () => {
  const actual = jest.requireActual('../../../src/services/aiChatContext');
  return {
    stripHtml: actual.stripHtml.bind(actual),
    traderNotes: actual.traderNotes.bind(actual),
    localTime: actual.localTime.bind(actual),
    isoDate: actual.isoDate.bind(actual),
    openQuantity: actual.openQuantity.bind(actual),
    getTradeDetails: jest.fn()
  };
});
jest.mock('../../../src/services/aiTraderContext', () => ({
  BEHAVIOR_WINDOW_DAYS: 90,
  loadBehavior: jest.fn(),
  loadObserved: jest.fn()
}));
jest.mock('../../../src/models/Diary', () => ({ findByUser: jest.fn() }));
jest.mock('../../../src/models/Account', () => ({ findByUser: jest.fn() }));
jest.mock('../../../src/models/Playbook', () => ({ getTradeReviewsByTradeId: jest.fn(async () => []) }));

const TradeQueries = require('../../../src/services/tradeQueries');
const AIChatTradeQuery = require('../../../src/services/aiChatTradeQuery');
const AIChatContext = require('../../../src/services/aiChatContext');
const AITraderContext = require('../../../src/services/aiTraderContext');
const Diary = require('../../../src/models/Diary');
const Account = require('../../../src/models/Account');
const db = require('../../../src/config/database');
const Playbook = require('../../../src/models/Playbook');
const mcpTools = require('../../../src/services/mcp/mcpTools');

// EUR display currency at 0.5 EUR per USD, timezone New York.
function fakeCurrency() {
  return {
    code: 'EUR',
    fromUsd: value => (value === null || value === undefined ? null : Number(value) * 0.5),
    convert: (value, from = 'USD') => (from === 'USD' ? Number(value) * 0.5 : Number(value)),
    rateFrom: code => ({ USD: 0.5, EUR: 1 })[String(code || 'USD').toUpperCase()] ?? null,
    // Like AICurrency: a row whose base currency has no rate stays native.
    convertTradeRow(row) {
      const rate = this.rateFrom(row.original_currency || 'USD');
      if (rate === null) return { value: { ...row }, currency: row.original_currency };
      return { value: { ...row, pnl: row.pnl === null ? null : Number(row.pnl) * rate, current_price: row.current_price == null ? row.current_price : Number(row.current_price) * rate }, currency: 'EUR' };
    },
    ensureRowRates: jest.fn(async () => {}),
    format: value => `€${Number(value).toFixed(2)}`
  };
}

function ctx(scopes = ['trades:read', 'analytics:read', 'accounts:read']) {
  return { userId: 'user-1', timezone: 'America/New_York', today: '2026-12-01', currency: fakeCurrency(), scopes };
}

const run = (name, args, context = ctx()) => mcpTools.runTool(mcpTools.getTool(name), args, context);

describe('MCP tool registry', () => {
  test('every tool is annotated read-only and has a closed object schema', () => {
    for (const tool of mcpTools.TOOLS) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(mcpTools.listTools([tool.scope]).find(def => def.name === tool.name).annotations)
        .toEqual(expect.objectContaining({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }));
    }
  });

  test('covers the journal tools in a fixed order', () => {
    expect(mcpTools.TOOLS.map(tool => tool.name)).toEqual([
      'get_trading_vocabulary', 'get_performance_summary', 'list_trades', 'get_trade',
      'get_journal_entries', 'get_behavioral_insights', 'get_open_positions', 'get_calendar_pnl'
    ]);
  });

  test('argument validation', () => {
    const schema = mcpTools.getTool('list_trades').inputSchema;
    expect(() => mcpTools.validateArguments(schema, { nope: 1 })).toThrow('Unknown argument: nope');
    expect(() => mcpTools.validateArguments(schema, { limit: 51 })).toThrow('at most 50');
    expect(() => mcpTools.validateArguments(schema, { start_date: '2026-02-31' })).toThrow('not a valid date');
    expect(() => mcpTools.validateArguments(schema, { start_date: '2026-03-01', end_date: '2026-02-01' })).toThrow('on or before');
    expect(() => mcpTools.validateArguments(schema, { side: 'sideways' })).toThrow('one of');
    expect(mcpTools.validateArguments(schema, { symbol: ' aapl ', limit: null })).toEqual({ symbol: 'aapl' });
    expect(() => mcpTools.validateArguments(mcpTools.getTool('get_trade').inputSchema, {})).toThrow('trade_id is required');
  });

  test('prototype property names are unknown arguments', () => {
    const schema = mcpTools.getTool('list_trades').inputSchema;
    expect(() => mcpTools.validateArguments(schema, { toString: 'x' })).toThrow('Unknown argument: toString');
    expect(() => mcpTools.validateArguments(schema, { constructor: 'x' })).toThrow('Unknown argument: constructor');
    // JSON.parse makes __proto__ an own key; it must not swap the prototype
    // of the validated output and smuggle in unvalidated arguments.
    const payload = JSON.parse('{"__proto__": {"limit": 100000, "symbol": "x\' OR 1=1"}}');
    expect(() => mcpTools.validateArguments(schema, payload)).toThrow('Unknown argument: __proto__');
  });
});

describe('get_performance_summary', () => {
  beforeEach(() => jest.clearAllMocks());

  test('maps filters, converts money and reports losing symbols', async () => {
    TradeQueries.getAnalytics.mockResolvedValue({
      summary: { totalTrades: 10, winningTrades: 6, losingTrades: 4, winRate: 60, totalNetPnL: 1000, avgWin: 300, avgLoss: -200, bestTrade: 500, worstTrade: -400, profitFactor: 2.25, maxDrawdown: -300 },
      performanceBySymbol: [{ symbol: 'AAPL', trades: 5, wins: 4, total_pnl: 800 }, { symbol: 'TSLA', trades: 2, wins: 0, total_pnl: -100 }]
    });
    AIChatTradeQuery.safeRows.mockResolvedValue([{ symbol: 'TSLA', trades: 2, wins: 0, total_pnl: -100 }]);

    const { text, structured } = await run('get_performance_summary', { symbol: 'aapl', strategy: 'ORB', tags: ['gap'], start_date: '2026-01-01' });

    expect(TradeQueries.getAnalytics).toHaveBeenCalledWith('user-1', {
      startDate: '2026-01-01', symbol: 'AAPL', symbolExact: true, tags: ['gap'], strategies: ['ORB']
    });
    expect(structured.currency).toBe('EUR');
    expect(structured.timezone).toBe('America/New_York');
    expect(structured.net_pnl).toBe(500);
    expect(structured.average_loss).toBe(-100);
    expect(structured.top_symbols).toEqual([{ symbol: 'AAPL', trades: 5, wins: 4, pnl: 400 }]);
    expect(structured.bottom_symbols).toEqual([{ symbol: 'TSLA', trades: 2, wins: 0, pnl: -50 }]);
    expect(text).toMatch(/10 closed trades, win rate 60%/);
  });

  test('an infinite profit factor is reported as null', async () => {
    TradeQueries.getAnalytics.mockResolvedValue({ summary: { totalTrades: 2, profitFactor: 999 }, performanceBySymbol: [] });
    const { structured } = await run('get_performance_summary', {});
    expect(structured.profit_factor).toBeNull();
  });
});

describe('list_trades', () => {
  beforeEach(() => jest.clearAllMocks());

  test('recent trades come from findByUser in display currency and local time', async () => {
    TradeQueries.findByUser.mockResolvedValue([{
      id: 't1', symbol: 'AAPL', side: 'long', quantity: '10', entry_price: '100', exit_price: '110', pnl: '100',
      entry_time: '2026-11-30T14:31:00Z', trade_date: '2026-11-30', tags: ['gap'], notes: '<p>Waited for the <b>open</b></p>', user_id: 'user-1', secret_field: 'x'
    }]);
    const { structured } = await run('list_trades', { outcome: 'win', limit: 5 });
    expect(TradeQueries.findByUser).toHaveBeenCalledWith('user-1', { pnlType: 'profit', status: 'closed', limit: 5 });
    expect(structured.total_matching).toBe(42);
    const [trade] = structured.trades;
    expect(trade).toEqual(expect.objectContaining({ id: 't1', pnl: 50, entry_time: '2026-11-30 09:31', status: 'closed', notes: 'Waited for the open' }));
    expect(trade.user_id).toBeUndefined();
    expect(trade.secret_field).toBeUndefined();
  });

  test('a row with no rate to the display currency is labeled with its own currency', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { id: 't1', symbol: 'AAPL', side: 'long', quantity: 1, entry_price: 100, exit_price: 110, pnl: 100, tags: [] },
      { id: 't2', symbol: '7203', side: 'long', quantity: 1, entry_price: 2000, exit_price: 2100, pnl: 100, original_currency: 'JPY', tags: [] }
    ]);
    const { structured } = await run('list_trades', {});
    expect(structured.currency).toBe('EUR');
    expect(structured.trades.map(trade => [trade.currency, trade.pnl])).toEqual([['EUR', 50], ['JPY', 100]]);
  });

  test('worst_pnl ranks ids and loads details owned by the user', async () => {
    AIChatTradeQuery.rankTradeIds.mockResolvedValue([{ id: 't9', pnl: -300 }]);
    AIChatContext.getTradeDetails.mockResolvedValue({
      byAnchor: new Map([['t9', { legs: [{ id: 't9', symbol: 'TSLA', side: 'short', quantity: 1, entry_price: 1, exit_price: 2, pnl: -150, tags: [] }], journal: [] }]])
    });
    const { structured } = await run('list_trades', { sort: 'worst_pnl', limit: 3 });
    expect(AIChatTradeQuery.rankTradeIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'closed' }), { direction: 'worst', n: 3 }, false);
    expect(AIChatContext.getTradeDetails).toHaveBeenCalledWith('user-1', ['t9'], expect.anything(), 'America/New_York');
    expect(structured.trades[0].pnl).toBe(-150);
  });

  test('open trades cannot be ranked by P&L', async () => {
    await expect(run('list_trades', { status: 'open', sort: 'best_pnl' })).rejects.toThrow(mcpTools.ToolInputError);
  });
});

describe('get_trade', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns detail with MAE/MFE, executions, playbook and journal', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    AIChatContext.getTradeDetails.mockResolvedValue({
      byAnchor: new Map([[id, {
        legs: [{
          id, symbol: 'NVDA', side: 'long', quantity: 5, entry_price: 100, exit_price: 104, pnl: 10, r_value: 1.5, mae: -3, mfe: 12,
          stop_loss: 98, notes: 'Followed the plan', strategy: 'Breakout', tags: ['a+'],
          executions: [{ action: 'buy', quantity: 5, price: 100, datetime: '2026-11-30T15:00:00Z', fees: 1 }]
        }],
        journal: [{ entry_date: '2026-11-30', entry_type: 'diary', title: 'Good day', content: '<p>Calm</p>', lessons_learned: 'Wait' }]
      }]])
    });
    Playbook.getTradeReviewsByTradeId.mockResolvedValue([{ playbook_name: 'Breakout', adherence_score: '90', followed_plan: true }]);

    const { structured, text } = await run('get_trade', { trade_id: id.toUpperCase() });
    expect(AIChatContext.getTradeDetails).toHaveBeenCalledWith('user-1', [id], expect.anything(), 'America/New_York');
    expect(Playbook.getTradeReviewsByTradeId).toHaveBeenCalledWith(id, 'user-1');
    expect(structured.trade).toEqual(expect.objectContaining({ mae: -3, mfe: 12, r_multiple: 1.5, stop_loss: 98, notes: 'Followed the plan' }));
    expect(structured.trade.executions[0]).toEqual(expect.objectContaining({ action: 'buy', time: '2026-11-30 10:00' }));
    expect(structured.playbook_reviews[0]).toEqual(expect.objectContaining({ playbook: 'Breakout', adherence_score: 90 }));
    expect(structured.linked_journal_entries[0]).toEqual(expect.objectContaining({ title: 'Good day', content: 'Calm' }));
    expect(text).toMatch(/NVDA long 5/);
  });

  test("another user's trade is not found", async () => {
    AIChatContext.getTradeDetails.mockResolvedValue({ byAnchor: new Map() });
    await expect(run('get_trade', { trade_id: '0f8fad5b-d9cb-469f-a165-70867728950e' })).rejects.toThrow(/No trade with id/);
  });

  test('rejects ids that are not UUIDs before querying', async () => {
    await expect(run('get_trade', { trade_id: "1' OR 1=1" })).rejects.toThrow(mcpTools.ToolInputError);
    expect(AIChatContext.getTradeDetails).not.toHaveBeenCalled();
  });
});

describe('get_journal_entries', () => {
  test('passes filters, strips HTML and caps the limit', async () => {
    Diary.findByUser.mockResolvedValue({
      total: 1,
      entries: [{ id: 'd1', entry_date: '2026-11-29', entry_type: 'diary', title: 'Prep', content: '<h1>Plan</h1><p>Only A+ setups</p>', tags: ['prep'], followed_plan: false, linked_trades: ['t1'] }]
    });
    const { structured } = await run('get_journal_entries', { start_date: '2026-11-01', entry_type: 'diary', search: 'setup' });
    expect(Diary.findByUser).toHaveBeenCalledWith('user-1', expect.objectContaining({ limit: 10, offset: 0, startDate: '2026-11-01', entryType: 'diary', search: 'setup' }));
    expect(structured.entries[0]).toEqual(expect.objectContaining({ date: '2026-11-29', content: expect.not.stringContaining('<'), followed_plan: false, linked_trade_ids: ['t1'] }));
    await expect(run('get_journal_entries', { limit: 21 })).rejects.toThrow('at most 20');
  });
});

describe('get_behavioral_insights', () => {
  test('converts USD amounts and survives a missing profile', async () => {
    AITraderContext.loadBehavior.mockResolvedValue({
      patterns: [{ type: 'revenge_trading', occurrences: 3 }],
      revenge: { events: 3, avg_trigger_loss_usd: -200, total_additional_loss_usd: -600, avg_size_increase_pct: 50 },
      after_wins: {
        window_days: 365, streak_length: 3, trade_count: 40, other_count: 200, size_ratio: 1.4, other_size_ratio: 1,
        strength: 'weak', direction: 'higher', result: { strength: 'none', direction: 'same' }, net_pnl_usd: -500
      },
      active_streak: { type: 'loss', length: 2, total_pnl_usd: -100 }
    });
    AITraderContext.loadObserved.mockRejectedValue(new Error('db down'));
    const { structured, text } = await run('get_behavioral_insights', {});
    expect(structured.revenge_trading.total_additional_loss).toBe(-300);
    // The total is withheld until the results differ by more than chance.
    expect(structured.size_after_wins).toMatchObject({ trades: 40, size_vs_usual: 1.4, net_pnl: null });
    expect(text).toContain('position size higher (tentative), average result no clear difference');
    expect(structured.active_streak.total_pnl).toBe(-50);
    expect(structured.habits).toBeNull();
  });
});

describe('get_open_positions', () => {
  test('computes unrealized P&L from the cached quote for stocks only', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { id: 'p1', symbol: 'AAPL', instrument_type: 'stock', side: 'long', quantity: 10, entry_price: 100, exit_price: null, pnl: null, current_price: 110, current_price_updated_at: '2026-12-01T15:00:00Z', tags: [] },
      { id: 'p2', symbol: 'ES', instrument_type: 'future', side: 'long', quantity: 1, entry_price: 5000, exit_price: null, pnl: null, current_price: 5010, tags: [] }
    ]);
    const { structured } = await run('get_open_positions', { limit: 5 });
    expect(TradeQueries.findByUser).toHaveBeenCalledWith('user-1', { status: 'open', limit: 5 });
    // 110 USD quote at 0.5 EUR per USD.
    expect(structured.positions[0]).toEqual(expect.objectContaining({ currency: 'EUR', last_price: 55, unrealized_pnl: 50, status: 'open' }));
    expect(structured.positions[1]).toEqual(expect.objectContaining({ last_price: null, unrealized_pnl: null }));
  });

  test('a partly exited position reports its open size and P&L on that size', async () => {
    TradeQueries.findByUser.mockResolvedValue([{
      id: 'p4', symbol: 'AAPL', instrument_type: 'stock', side: 'long', quantity: 100, entry_price: 100, exit_price: null, pnl: null, current_price: 110, tags: [],
      executions: [
        { action: 'buy', quantity: 100, price: 100, datetime: '2026-11-30T15:00:00Z' },
        { action: 'sell', quantity: 90, price: 105, datetime: '2026-11-30T16:00:00Z' }
      ]
    }]);
    const { structured } = await run('get_open_positions', {});
    // 10 shares open, +$10 each = $100, shown as EUR 50 at 0.5.
    expect(structured.positions[0]).toEqual(expect.objectContaining({ quantity: 10, unrealized_pnl: 50, unrealized_pnl_percent: 10 }));
  });

  test('a position left in its own currency keeps unrealized P&L in that currency', async () => {
    TradeQueries.findByUser.mockResolvedValue([
      { id: 'p3', symbol: '7203', instrument_type: 'stock', side: 'long', quantity: 10, entry_price: 2000, exit_price: null, pnl: null, current_price: 2100, original_currency: 'JPY', tags: [] }
    ]);
    const { structured, text } = await run('get_open_positions', {});
    expect(structured.positions[0]).toEqual(expect.objectContaining({ currency: 'JPY', last_price: 2100, unrealized_pnl: 1000 }));
    expect(text).toContain('unrealized');
  });
});

describe('get_calendar_pnl', () => {
  beforeEach(() => jest.clearAllMocks());

  test('defaults to the last 30 days and summarizes green and red days', async () => {
    TradeQueries.getAnalytics.mockResolvedValue({
      dailyPnL: [
        { trade_date: '2026-11-02', daily_pnl: 200, trade_count: 3 },
        { trade_date: '2026-11-03', daily_pnl: -100, trade_count: 1 },
        { trade_date: '2026-10-01', daily_pnl: 999, trade_count: 1 }
      ]
    });
    const { structured } = await run('get_calendar_pnl', {});
    expect(TradeQueries.getAnalytics).toHaveBeenCalledWith('user-1', { startDate: '2026-11-02', endDate: '2026-12-01' });
    expect(structured).toEqual(expect.objectContaining({ trading_days: 2, green_days: 1, red_days: 1, net_pnl: 50 }));
    expect(structured.best_day).toEqual(expect.objectContaining({ date: '2026-11-02', pnl: 100 }));
    expect(structured.worst_day).toEqual(expect.objectContaining({ date: '2026-11-03', pnl: -50 }));
  });

  test('caps the range at 366 days', async () => {
    await expect(run('get_calendar_pnl', { start_date: '2024-01-01', end_date: '2026-01-01' })).rejects.toThrow('366');
    expect(TradeQueries.getAnalytics).not.toHaveBeenCalled();
  });
});

describe('get_trading_vocabulary', () => {
  beforeEach(() => jest.clearAllMocks());

  test('lists accounts only with accounts:read', async () => {
    AIChatTradeQuery.getKnownTerms.mockResolvedValue({ symbols: new Set(['AAPL']), strategies: ['ORB'], setups: [], tags: ['gap'] });
    Account.findByUser.mockResolvedValue([{ account_name: 'Main', account_identifier: 'U123', broker: 'ibkr', trade_count: 4 }]);

    const withAccounts = await run('get_trading_vocabulary', {});
    expect(withAccounts.structured.accounts).toEqual([{ name: 'Main', identifier: 'U123', broker: 'ibkr', trades: 4 }]);

    const without = await run('get_trading_vocabulary', {}, ctx(['trades:read']));
    expect(without.structured.accounts).toBeNull();
    expect(Account.findByUser).toHaveBeenCalledTimes(1);
  });

  test('adds account identifiers that only exist on trades', async () => {
    AIChatTradeQuery.getKnownTerms.mockResolvedValue({ symbols: new Set(), strategies: [], setups: [], tags: [] });
    Account.findByUser.mockResolvedValue([{ account_name: 'Main', account_identifier: 'U123', broker: 'ibkr', trade_count: 4 }]);
    db.query.mockResolvedValue({ rows: [
      { account_identifier: 'U123', broker: 'ibkr', trade_count: '4' },
      { account_identifier: '****2643', broker: 'schwab', trade_count: '12' }
    ] });

    const { structured, text } = await run('get_trading_vocabulary', {});
    expect(structured.accounts).toEqual([
      { name: 'Main', identifier: 'U123', broker: 'ibkr', trades: 4 },
      { name: null, identifier: '****2643', broker: 'schwab', trades: 12 }
    ]);
    expect(db.query.mock.calls[0][1]).toEqual([ctx().userId]);
    expect(text).toContain('****2643');
  });
});
