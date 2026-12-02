jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logError: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn().mockReturnValue(null), set: jest.fn(), del: jest.fn(), data: {} }));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({
  convertTradeToUSD: jest.fn(trade => trade),
  userHasProAccess: jest.fn().mockResolvedValue(false)
}));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateApiCredentials: jest.fn().mockResolvedValue({})
}));
jest.mock('../../src/services/brokerSync/ibkrService', () => ({
  getExistingContext: jest.fn(),
  getExistingTradesForDuplicateCheck: jest.fn(),
  importTrades: jest.fn()
}));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const axios = require('axios');
const BrokerConnection = require('../../src/models/BrokerConnection');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const projectx = require('../../src/services/brokerSync/projectxService');

const BASE = 'https://api.topstepx.com';
const CONTRACTS = {
  'CON.F.US.MES.M26': { id: 'CON.F.US.MES.M26', name: 'MESM6', tickSize: 0.25, tickValue: 1.25 },
  'CON.F.US.ENQ.H25': { id: 'CON.F.US.ENQ.H25', name: 'NQH5', tickSize: 0.25, tickValue: 5 }
};

const credentials = (overrides = {}) => ({ firm: 'topstepx', username: 'Trader', api_key: 'secret-key', ...overrides });
const connection = (overrides = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  brokerType: 'projectx',
  brokerEnvironment: 'live',
  brokerMetadata: {},
  apiCredentials: credentials({
    session_token: 'stored-token',
    session_expires_at: new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString()
  }),
  ...overrides
});

let legId = 1000;
const leg = (accountId, side, size, price, at, { pnl = null, orderId, contractId = 'CON.F.US.MES.M26', fees = 0.37, commissions = 0, voided = false, id } = {}) => ({
  id: id ?? legId++,
  accountId,
  contractId,
  creationTimestamp: at,
  price,
  profitAndLoss: pnl,
  fees,
  commissions,
  side: side === 'buy' ? 0 : 1,
  size,
  voided,
  orderId: orderId ?? legId++,
  fillId: null
});

function mockApi({ accounts = [{ id: 1, name: 'TSB17847', canTrade: true }], trades = {}, login, onTradeSearch } = {}) {
  const calls = [];
  axios.post.mockImplementation(async (url, body, config) => {
    calls.push({ url, body, auth: config?.headers?.Authorization });
    const path = url.replace(BASE, '');
    switch (path) {
      case '/api/Auth/loginKey':
        return { data: login || { token: 'fresh-token', success: true, errorCode: 0, errorMessage: null } };
      case '/api/Auth/validate':
        return { data: { success: true, errorCode: 0, newToken: 'renewed-token' } };
      case '/api/Account/search':
        return { data: { accounts, success: true, errorCode: 0 } };
      case '/api/Trade/search': {
        if (onTradeSearch) {
          const custom = onTradeSearch(body);
          if (custom) return custom;
        }
        const from = Date.parse(body.startTimestamp);
        const to = Date.parse(body.endTimestamp);
        const rows = (trades[body.accountId] || []).filter(row => {
          const ms = Date.parse(row.creationTimestamp);
          return ms >= from && ms < to;
        });
        return { data: { trades: rows, success: true, errorCode: 0 } };
      }
      case '/api/Contract/searchById':
        return { data: { contract: CONTRACTS[body.contractId] || null, success: Boolean(CONTRACTS[body.contractId]), errorCode: CONTRACTS[body.contractId] ? 0 : 8 } };
      default:
        throw new Error(`Unexpected ProjectX request ${url}`);
    }
  });
  return calls;
}

const sync = (conn = connection(), options = {}) => projectx.syncTrades(conn, { startDate: '2026-06-01', endDate: '2026-06-30', ...options });
const importedTrades = () => ibkrService.importTrades.mock.calls[0][1];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(projectx, 'sleep').mockResolvedValue();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  ibkrService.getExistingContext.mockResolvedValue({ existingPositions: {}, existingOpenPositions: [], existingExecutions: {} });
  ibkrService.importTrades.mockImplementation(async (_userId, trades) => ({ imported: trades.length, updated: 0, duplicates: 0, failed: 0, skipped: 0 }));
  ibkrService.getExistingTradesForDuplicateCheck.mockResolvedValue([]);
});

afterEach(() => {
  console.log.mockRestore();
});

describe('descriptor', () => {
  test('offers the firms listed in the ProjectX connection URLs page', () => {
    const firm = projectx.descriptor.credentialFields.find(field => field.key === 'firm');
    expect(firm.options.map(option => option.value)).toEqual(['topstepx', 'thefuturesdesk']);
    expect(projectx.FIRMS.thefuturesdesk.apiBase).toBe('https://api.thefuturesdesk.projectx.com');
    expect(projectx.isEnabled()).toBe(true);
  });
});

describe('validateCredentials', () => {
  test('logs in with the API key and returns a stable identity plus the session', async () => {
    const calls = mockApi({ accounts: [{ id: 1, name: 'TSB17847' }, { id: 2, name: 'EXPRESS-2' }] });
    const result = await projectx.validateCredentials(credentials());

    expect(calls[0]).toMatchObject({ url: `${BASE}/api/Auth/loginKey`, body: { userName: 'Trader', apiKey: 'secret-key' } });
    expect(calls[1]).toMatchObject({ url: `${BASE}/api/Account/search`, body: { onlyActiveAccounts: false }, auth: 'Bearer fresh-token' });
    expect(result).toMatchObject({
      valid: true,
      accountId: 'topstepx:trader',
      accountLabel: 'TopstepX · Trader',
      metadata: { firm: 'topstepx', selectedAccountId: null }
    });
    expect(result.credentials).toMatchObject({ api_key: 'secret-key', session_token: 'fresh-token' });
    expect(Date.parse(result.credentials.session_expires_at)).toBeGreaterThan(Date.now());
  });

  test('resolves an optional account by name or id', async () => {
    mockApi({ accounts: [{ id: 1, name: 'TSB17847' }, { id: 2, name: 'EXPRESS-2' }] });
    const result = await projectx.validateCredentials(credentials({ account: 'express-2' }));
    expect(result).toMatchObject({ valid: true, accountId: 'topstepx:2', metadata: { selectedAccountId: '2' } });

    const missing = await projectx.validateCredentials(credentials({ account: '999' }));
    expect(missing.valid).toBe(false);
  });

  test('maps ProjectX login error codes returned with HTTP 200', async () => {
    mockApi({ login: { token: null, success: false, errorCode: 3, errorMessage: null } });
    const result = await projectx.validateCredentials(credentials());
    expect(result.valid).toBe(false);
    expect(result.message).toMatch(/username or API key/);

    mockApi({ login: { token: null, success: false, errorCode: 9 } });
    expect((await projectx.validateCredentials(credentials())).message).toMatch(/API access subscription/);
  });

  test('reports network failures without leaking the request body', async () => {
    const networkError = Object.assign(new Error('socket hang up'), { config: { data: '{"apiKey":"secret-key"}' } });
    axios.post.mockRejectedValue(networkError);
    const result = await projectx.validateCredentials(credentials());
    expect(result.valid).toBe(false);
    expect(result.message).toMatch(/could not be reached/);
    expect(result.message).not.toContain('secret-key');
  });

  test('rejects an unknown firm without calling out', async () => {
    const result = await projectx.validateCredentials(credentials({ firm: 'https://evil.example' }));
    expect(result.valid).toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('syncTrades', () => {
  test('aggregates legs per order into round trips with the contract multiplier and costs', async () => {
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7300.5, '2026-06-11T13:45:21.120+00:00', { orderId: 501 }),
          leg(1, 'sell', 1, 7303.75, '2026-06-11T13:46:21.400+00:00', { orderId: 502, pnl: 16.25 }),
          // Short 2 filled in two legs of one order, closed in two orders.
          leg(1, 'sell', 1, 7310, '2026-06-11T14:00:00.100+00:00', { orderId: 503 }),
          leg(1, 'sell', 1, 7310.5, '2026-06-11T14:00:00.300+00:00', { orderId: 503 }),
          leg(1, 'buy', 1, 7308, '2026-06-11T14:01:00+00:00', { orderId: 504, pnl: 11.25 }),
          leg(1, 'buy', 1, 7307, '2026-06-11T14:02:00+00:00', { orderId: 505, pnl: 16.25 }),
          leg(1, 'buy', 1, 7000, '2026-06-11T15:00:00+00:00', { orderId: 506, voided: true })
        ]
      }
    });

    const result = await sync(connection(), { syncLogId: 'log-1' });
    const trades = importedTrades();

    expect(result.imported).toBe(2);
    expect(trades).toHaveLength(2);
    const [long, short] = trades;
    expect(long).toMatchObject({
      symbol: 'MESM6', side: 'long', quantity: 1, entryPrice: 7300.5, exitPrice: 7303.75,
      broker: 'projectx', brokerConnectionId: 'conn-1', accountIdentifier: 'TSB17847',
      instrumentType: 'future', pointValue: 5, tickSize: 0.25, tradeDate: '2026-06-11'
    });
    expect(long.pnl).toBeCloseTo(16.25 - 0.74, 8);
    expect(long.executionData.map(execution => execution.execution_id)).toEqual(['projectx:1:501:open', 'projectx:1:502:close']);
    expect(long.executionData.every(execution => execution.orderId === undefined)).toBe(true);
    expect(long.executionData[0]).toMatchObject({ projectx_order_id: '501', fees: 0.37 });

    expect(short).toMatchObject({ side: 'short', quantity: 2, exitPrice: 7307.5 });
    expect(short.entryPrice).toBeCloseTo(7310.25, 8);
    expect(short.executionData).toHaveLength(3);
    expect(short.executionData[0]).toMatchObject({ quantity: 2, projectx_trade_ids: expect.any(Array) });
    expect(result.warnings).toEqual([]);
    expect(BrokerConnection.updateSyncLog).toHaveBeenCalledWith('log-1', 'parsing', { tradesFetched: 6 });
  });

  test('stores fills whose engine P&L matches ProjectX for a scale-out short', async () => {
    const { computeTradePnl } = require('../../src/services/pnlEngine');
    mockApi({
      trades: {
        1: [
          leg(1, 'sell', 2, 7310, '2026-06-11T14:00:00Z', { orderId: 1, fees: 0.74 }),
          leg(1, 'buy', 1, 7308, '2026-06-11T14:01:00Z', { orderId: 2, pnl: 10 }),
          leg(1, 'buy', 1, 7307, '2026-06-11T14:02:00Z', { orderId: 3, pnl: 15 })
        ]
      }
    });
    const result = await sync();
    const [trade] = importedTrades();
    const { aggregate } = computeTradePnl({
      side: trade.side, instrumentType: trade.instrumentType, pointValue: trade.pointValue,
      executions: trade.executions, fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone: 'UTC'
    });
    expect(aggregate.pnl).toBeCloseTo(25 - 0.74 - 0.74, 6);
    expect(aggregate.quantity).toBe(2);
    expect(aggregate.is_fully_closed).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test('leaves a round trip alone when it is already stored as several file-imported trades', async () => {
    // ProjectX's trades CSV writes one row per closing fill.
    ibkrService.getExistingTradesForDuplicateCheck.mockResolvedValue([
      { id: 'csv-1', symbol: 'MESM6', account_identifier: null, executions: [
        { action: 'sell', quantity: 1, price: 7310, datetime: '2026-06-11T14:00:00Z' },
        { action: 'buy', quantity: 1, price: 7308, datetime: '2026-06-11T14:01:00Z' }] },
      { id: 'csv-2', symbol: 'MESM6', account_identifier: null, executions: [
        { action: 'sell', quantity: 1, price: 7310, datetime: '2026-06-11T14:00:00Z' },
        { action: 'buy', quantity: 1, price: 7307, datetime: '2026-06-11T14:02:00Z' }] }
    ]);
    mockApi({
      trades: {
        1: [
          leg(1, 'sell', 2, 7310, '2026-06-11T14:00:00Z', { orderId: 1 }),
          leg(1, 'buy', 1, 7308, '2026-06-11T14:01:00Z', { orderId: 2, pnl: 10 }),
          leg(1, 'buy', 1, 7307, '2026-06-11T14:02:00Z', { orderId: 3, pnl: 15 })
        ]
      }
    });
    const result = await sync();
    expect(importedTrades()).toEqual([]);
    expect(result.duplicates).toBe(1);
    expect(result.warnings.join(' ')).toMatch(/already imported as several separate trades/);
  });

  test('skips an account whose history cannot be read and syncs the rest', async () => {
    mockApi({
      accounts: [{ id: 1, name: 'CLOSED' }, { id: 2, name: 'OPEN' }],
      trades: { 2: [
        leg(2, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: 1 }),
        leg(2, 'sell', 1, 7301, '2026-06-12T13:01:00Z', { orderId: 2, pnl: 5 })
      ] },
      onTradeSearch: body => (body.accountId === 1 ? { data: { success: false, errorCode: 1, errorMessage: 'Account not found' } } : null)
    });
    const result = await sync();
    expect(importedTrades().map(trade => trade.accountIdentifier)).toEqual(['OPEN']);
    expect(result.warnings.join(' ')).toMatch(/CLOSED was skipped: .*Account not found/);
  });

  test('splits a reversing execution into a closed trade and a new open position', async () => {
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: 601 }),
          leg(1, 'sell', 1, 7302, '2026-06-12T13:05:00Z', { orderId: 602, pnl: 10 }),
          leg(1, 'sell', 1, 7302, '2026-06-12T13:05:00Z', { orderId: 602 })
        ]
      }
    });

    await sync();
    const trades = importedTrades();
    expect(trades).toHaveLength(2);
    expect(trades.find(trade => trade.side === 'long')).toMatchObject({ exitPrice: 7302, quantity: 1 });
    expect(trades.find(trade => trade.side === 'short')).toMatchObject({ exitPrice: null, quantity: 1, entryPrice: 7302 });
  });

  test('keeps identical copied trades in different accounts apart', async () => {
    const copy = accountId => [
      leg(accountId, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: accountId * 10 + 1 }),
      leg(accountId, 'sell', 1, 7301, '2026-06-12T13:01:00Z', { orderId: accountId * 10 + 2, pnl: 5 })
    ];
    mockApi({ accounts: [{ id: 1, name: 'COMBINE-A' }, { id: 2, name: 'COMBINE-B' }], trades: { 1: copy(1), 2: copy(2) } });

    await sync();
    const trades = importedTrades();
    expect(trades.map(trade => trade.accountIdentifier).sort()).toEqual(['COMBINE-A', 'COMBINE-B']);
  });

  test('syncs only the selected account when one was chosen', async () => {
    const calls = mockApi({ accounts: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] });
    await sync(connection({ brokerMetadata: { selectedAccountId: '2' } }));
    const searched = new Set(calls.filter(call => call.url.endsWith('/api/Trade/search')).map(call => call.body.accountId));
    expect([...searched]).toEqual([2]);
  });

  test('skips closing fills whose opening is outside the window and warns', async () => {
    mockApi({
      trades: { 1: [leg(1, 'sell', 1, 7302, '2026-06-12T13:05:00Z', { orderId: 700, pnl: 10 })] }
    });
    const result = await sync();
    expect(ibkrService.importTrades.mock.calls[0][1]).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/opened before the synced period/);
  });

  test('closes a stored open position instead of re-adding its opening fill', async () => {
    ibkrService.getExistingContext.mockResolvedValue({
      existingPositions: {},
      existingOpenPositions: [{
        id: 'open-1', symbol: 'MESM6', side: 'long', quantity: 1, entryPrice: 7300,
        entryTime: '2026-06-12T13:00:00Z', tradeDate: '2026-06-12', commission: 0, broker: 'projectx',
        instrumentType: 'future', accountIdentifier: 'TSB17847',
        executions: [{ action: 'buy', quantity: 1, price: 7300, datetime: '2026-06-12T13:00:00Z', execution_id: 'projectx:1:801:open' }]
      }],
      existingExecutions: {}
    });
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: 801 }),
          leg(1, 'sell', 1, 7304, '2026-06-13T13:00:00Z', { orderId: 802, pnl: 20 })
        ]
      }
    });

    await sync();
    const [trade] = importedTrades();
    expect(trade).toMatchObject({ side: 'long', isUpdate: true, existingTradeId: 'open-1', exitPrice: 7304, quantity: 1 });
    expect(trade.executionData).toHaveLength(2);
  });

  test('uses the contract point value when it differs from the table and warns', async () => {
    CONTRACTS['CON.F.US.MES.M26'].tickValue = 2.5;
    try {
      mockApi({
        trades: {
          1: [
            leg(1, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: 1 }),
            leg(1, 'sell', 1, 7301, '2026-06-12T13:01:00Z', { orderId: 2, pnl: 10 })
          ]
        }
      });
      const result = await sync();
      expect(importedTrades()[0].pointValue).toBe(10);
      expect(result.warnings.join(' ')).toMatch(/using ProjectX's value/);
    } finally {
      CONTRACTS['CON.F.US.MES.M26'].tickValue = 1.25;
    }
  });

  test('flags a gross P&L that does not reconcile with ProjectX', async () => {
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7300, '2026-06-12T13:00:00Z', { orderId: 1 }),
          leg(1, 'sell', 1, 7301, '2026-06-12T13:01:00Z', { orderId: 2, pnl: 99 })
        ]
      }
    });
    const result = await sync();
    expect(result.warnings.join(' ')).toMatch(/differs from ProjectX's 99.00/);
  });

  test('splits a search window that may be capped and de-duplicates legs by id', async () => {
    const big = Array.from({ length: 1000 }, (_, index) => ({ ...leg(1, 'buy', 1, 7300, '2026-06-12T13:00:00Z'), voided: true, id: index }));
    let first = true;
    const calls = mockApi({
      onTradeSearch: () => {
        if (!first) return null;
        first = false;
        return { data: { trades: big, success: true } };
      }
    });
    await sync();
    const searches = calls.filter(call => call.url.endsWith('/api/Trade/search'));
    expect(searches.length).toBeGreaterThan(2);
  });

  test('renews a token close to expiry and stores the rotated bundle', async () => {
    const calls = mockApi();
    await sync(connection({
      apiCredentials: credentials({ session_token: 'old', session_expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() })
    }));
    expect(calls[0]).toMatchObject({ url: `${BASE}/api/Auth/validate`, auth: 'Bearer old' });
    expect(BrokerConnection.updateApiCredentials).toHaveBeenCalledWith('conn-1', expect.objectContaining({ session_token: 'renewed-token' }));
  });

  test('logs in again once when the stored token is rejected', async () => {
    const calls = mockApi();
    const base = axios.post.getMockImplementation();
    let rejected = false;
    axios.post.mockImplementation(async (url, body, config) => {
      if (!rejected && url.endsWith('/api/Account/search')) {
        rejected = true;
        throw Object.assign(new Error('401'), { response: { status: 401 } });
      }
      return base(url, body, config);
    });
    await sync();
    expect(calls.some(call => call.url.endsWith('/api/Auth/loginKey'))).toBe(true);
    expect(BrokerConnection.updateApiCredentials).toHaveBeenCalledWith('conn-1', expect.objectContaining({ session_token: 'fresh-token' }));
  });

  test('marks the connection expired when the API key is no longer accepted', async () => {
    mockApi({ login: { success: false, errorCode: 3, token: null } });
    await expect(sync(connection({ apiCredentials: credentials() }))).rejects.toThrow(/username or API key/);
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', expect.stringMatching(/username or API key/));
  });

  test('flags 5xx responses as transient', async () => {
    mockApi();
    axios.post.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 503 } }));
    await expect(sync()).rejects.toMatchObject({ transient: true });
    expect(BrokerConnection.updateStatus).not.toHaveBeenCalled();
  });
});

describe('CSV parity', () => {
  test('API fills for trades already imported from the ProjectX order-history CSV are duplicates', async () => {
    const { parseCSV } = require('../../src/utils/csvParser');
    const realIbkr = jest.requireActual('../../src/services/brokerSync/ibkrService');
    const csv = [
      'Id,AccountName,ContractName,Status,Type,Size,Side,CreatedAt,TradeDay,FilledAt,CancelledAt,TriggeredAt,StopPrice,LimitPrice,ExecutePrice,TriggeredPrice,PositionDisposition,CreationDisposition,RejectionReason,ExchangeOrderId,PlatformOrderId',
      '1,TSB17847,MESM6,Filled,Market,1,Bid,06/11/2026 07:45:21 -06:00,06/11/2026 00:00:00 -05:00,06/11/2026 07:45:21 -06:00,,,,7305.5,7300.5,,Opening,Trader,,EX-1,P-1',
      '2,TSB17847,MESM6,Filled,Market,1,Ask,06/11/2026 07:46:21 -06:00,06/11/2026 00:00:00 -05:00,06/11/2026 07:46:21 -06:00,,,,7303.75,7303.75,,Closing,ClosePosition,,EX-2,P-2',
      '3,TSB17847,MESM6,Filled,Market,2,Ask,06/11/2026 08:00:00 -06:00,06/11/2026 00:00:00 -05:00,06/11/2026 08:00:00 -06:00,,,,7310,7310,,Opening,Trader,,EX-3,P-3',
      '4,TSB17847,MESM6,Filled,Market,1,Bid,06/11/2026 08:01:00 -06:00,06/11/2026 00:00:00 -05:00,06/11/2026 08:01:00 -06:00,,,,7308,7308,,Closing,Trader,,EX-4,P-4',
      '5,TSB17847,MESM6,Filled,Market,1,Bid,06/11/2026 08:02:00 -06:00,06/11/2026 00:00:00 -05:00,06/11/2026 08:02:00 -06:00,,,,7307,7307,,Closing,ClosePosition,,EX-5,P-5'
    ].join('\n');
    // Default import settings (trade grouping on) give the same two trades.
    const grouped = await parseCSV(Buffer.from(csv), 'auto', {});
    expect(grouped.trades.map(trade => [trade.side, trade.quantity])).toEqual([['long', 1], ['short', 2]]);
    const csvResult = await parseCSV(Buffer.from(csv), 'auto', { tradeGroupingSettings: { enabled: false } });
    expect(csvResult.trades).toHaveLength(2);
    const stored = csvResult.trades.map((trade, index) => ({
      id: `csv-${index}`,
      symbol: trade.symbol,
      side: trade.side,
      quantity: trade.quantity,
      entry_price: trade.entryPrice,
      exit_price: trade.exitPrice,
      entry_time: trade.entryTime,
      exit_time: trade.exitTime,
      pnl: trade.pnl,
      executions: trade.executions,
      trade_date: trade.tradeDate,
      instrument_type: trade.instrumentType,
      account_identifier: trade.accountIdentifier
    }));

    // The same fills as ProjectX Trade/search legs (13:45:21Z = 07:45:21 -06:00),
    // with sub-second timestamps and fees the CSV export does not carry.
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7300.5, '2026-06-11T13:45:21.512+00:00', { orderId: 9001 }),
          leg(1, 'sell', 1, 7303.75, '2026-06-11T13:46:21.004+00:00', { orderId: 9002, pnl: 16.25 }),
          leg(1, 'sell', 2, 7310, '2026-06-11T14:00:00.250+00:00', { orderId: 9003 }),
          leg(1, 'buy', 1, 7308, '2026-06-11T14:01:00.900+00:00', { orderId: 9004, pnl: 10 }),
          leg(1, 'buy', 1, 7307, '2026-06-11T14:02:00.100+00:00', { orderId: 9005, pnl: 15 })
        ]
      }
    });
    await sync();
    const apiTrades = importedTrades();

    expect(apiTrades).toHaveLength(2);
    for (const trade of apiTrades) {
      const twin = stored.find(row => row.side === trade.side);
      expect(trade).toMatchObject({ symbol: twin.symbol, quantity: twin.quantity, accountIdentifier: twin.account_identifier });
      expect(trade.entryPrice).toBeCloseTo(twin.entry_price, 8);
      expect(trade.exitPrice).toBeCloseTo(twin.exit_price, 8);
      expect(realIbkr.isDuplicateTrade(trade, stored, {})).toBe(true);
    }
  });
});

describe('request pacing', () => {
  test('concurrent callers each reserve their own slot instead of bursting together', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(9_000_000);
    projectx.lastRequestAt = 0;
    try {
      await Promise.all([projectx.throttle(), projectx.throttle(), projectx.throttle()]);
      expect(projectx.sleep.mock.calls.map(([ms]) => ms)).toEqual([320, 640]);
    } finally {
      clock.mockRestore();
      projectx.lastRequestAt = 0;
    }
  });
});

describe('reconciling with a stored open position', () => {
  const realIbkr = () => jest.requireActual('../../src/services/brokerSync/ibkrService');
  const openPosition = (overrides = {}) => ({
    id: 'open-1', symbol: 'MESM6', side: 'long', quantity: 2, entryPrice: 7300,
    entryTime: '2026-06-12T13:00:00.000Z', tradeDate: '2026-06-12', commission: 0, broker: 'projectx',
    instrumentType: 'future', accountIdentifier: 'TSB17847',
    executions: [{ action: 'buy', quantity: 2, price: 7300, datetime: '2026-06-12T13:00:00.000Z',
      execution_id: 'projectx:1:999:open', projectx_order_id: '999', projectx_trade_ids: ['5001'] }],
    ...overrides
  });
  const withContext = position => {
    const context = { existingPositions: {}, existingOpenPositions: [position], existingExecutions: {} };
    ibkrService.getExistingContext.mockResolvedValue(context);
    return context;
  };
  const storedRow = position => ({
    id: position.id, symbol: position.symbol, side: position.side, quantity: position.quantity,
    entry_price: position.entryPrice, exit_price: null, entry_time: position.entryTime, exit_time: null,
    executions: position.executions, instrument_type: 'future', account_identifier: position.accountIdentifier
  });

  test('a later partial fill of an order already stored is added, not skipped as the same order', async () => {
    const position = openPosition();
    withContext(position);
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 2, 7300, '2026-06-12T13:00:00Z', { orderId: 999, id: 5001 }),
          leg(1, 'buy', 3, 7300.25, '2026-06-12T13:00:05Z', { orderId: 999, id: 5002 }),
          leg(1, 'sell', 5, 7304, '2026-06-13T13:00:00Z', { orderId: 1000, id: 5003, pnl: 87.5 })
        ]
      }
    });

    const result = await sync();
    const [trade] = importedTrades();
    expect(trade).toMatchObject({ existingTradeId: 'open-1', side: 'long', quantity: 5, exitPrice: 7304 });
    expect(trade.executionData.map(execution => execution.quantity)).toEqual([2, 3, 5]);
    const ids = trade.executionData.map(execution => execution.execution_id);
    expect(new Set(ids).size).toBe(3);
    expect(trade.executionData[1].projectx_trade_ids).toEqual(['5002']);
    expect(result.warnings.join(' ')).not.toMatch(/opened before the synced period/);
    // The importer must see more fills than stored and update in place.
    expect(realIbkr().isDuplicateTrade(trade, [storedRow(position)], {})).toBe(false);
    expect(trade.isUpdate).toBe(true);
  });

  test('a position seeded from the order-history CSV matches the legs of one order as a whole', async () => {
    // The CSV stores one execution per order at its average price.
    const position = openPosition({
      quantity: 5, entryPrice: 7300.15,
      executions: [{ action: 'buy', quantity: 5, price: 7300.15, datetime: '2026-06-12T13:00:00.000Z' }]
    });
    withContext(position);
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 2, 7300, '2026-06-12T13:00:00.100Z', { orderId: 999 }),
          leg(1, 'buy', 3, 7300.25, '2026-06-12T13:00:00.400Z', { orderId: 999 }),
          leg(1, 'sell', 5, 7304, '2026-06-13T13:00:00Z', { orderId: 1000, pnl: 96.25 })
        ]
      }
    });

    await sync();
    const [trade] = importedTrades();
    expect(trade).toMatchObject({ existingTradeId: 'open-1', quantity: 5, exitPrice: 7304 });
    expect(trade.executionData.map(execution => execution.quantity)).toEqual([5, 5]);
  });

  test('closed trades from before a still-open position are imported on a backfill', async () => {
    withContext(openPosition({
      entryTime: '2026-06-20T13:00:00.000Z', tradeDate: '2026-06-20',
      executions: [{ action: 'buy', quantity: 2, price: 7300, datetime: '2026-06-20T13:00:00.000Z',
        execution_id: 'projectx:1:999:open', projectx_trade_ids: ['5001'] }]
    }));
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 1, 7250, '2026-06-05T13:00:00Z', { orderId: 900 }),
          leg(1, 'sell', 1, 7260, '2026-06-05T14:00:00Z', { orderId: 901, pnl: 50 }),
          // An opening fill with no close before the open position: not a
          // complete trade, so it is left out rather than stored open.
          leg(1, 'buy', 1, 7270, '2026-06-10T13:00:00Z', { orderId: 902 }),
          leg(1, 'buy', 2, 7300, '2026-06-20T13:00:00Z', { orderId: 999, id: 5001 })
        ]
      }
    });

    await sync();
    const trades = importedTrades();
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ side: 'long', quantity: 1, entryPrice: 7250, exitPrice: 7260 });
    expect(trades[0].existingTradeId).toBeUndefined();
  });

  test('the stored open position in the shared context is not mutated by the parser', async () => {
    const context = withContext(openPosition());
    mockApi({
      trades: {
        1: [
          leg(1, 'buy', 2, 7300, '2026-06-12T13:00:00Z', { orderId: 999, id: 5001 }),
          leg(1, 'sell', 2, 7304, '2026-06-13T13:00:00Z', { orderId: 1000, pnl: 40 })
        ]
      }
    });
    await sync();
    expect(importedTrades()[0].executionData).toHaveLength(2);
    expect(context.existingOpenPositions[0].executions).toHaveLength(1);
  });
});
