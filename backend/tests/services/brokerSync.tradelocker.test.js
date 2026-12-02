jest.mock('axios', () => jest.fn());
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateApiCredentials: jest.fn().mockResolvedValue({})
}));
jest.mock('../../src/services/brokerSync/ibkrService', () => ({
  getExistingContext: jest.fn(),
  importTrades: jest.fn()
}));
jest.mock('../../src/utils/currencyConverter', () => ({ getForexRate: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));

const axios = require('axios');
const BrokerConnection = require('../../src/models/BrokerConnection');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const currencyConverter = require('../../src/utils/currencyConverter');
const tradelocker = require('../../src/services/brokerSync/tradelockerService');

const LIVE = 'https://live.tradelocker.com/backend-api';
const DEMO = 'https://demo.tradelocker.com/backend-api';

function jwt(expSeconds) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256' })}.${part({ exp: expSeconds })}.sig`;
}
const tokens = (access = 'access-new', refreshExp = Math.floor(Date.now() / 1000) + 7 * 86400) => ({
  accessToken: access,
  refreshToken: jwt(refreshExp),
  expireDate: new Date(Date.now() + 60 * 60 * 1000).toISOString()
});

const INSTRUMENTS = {
  278: { name: 'EURUSD', type: 'FOREX', lotSize: 100000, quotingCurrency: 'USD', baseCurrency: 'EUR' },
  279: { name: 'USDJPY.pro', type: 'FOREX', lotSize: 100000, quotingCurrency: 'JPY', baseCurrency: 'USD' },
  300: { name: 'US30', type: 'INDICES', lotSize: 1, quotingCurrency: 'USD' },
  400: { name: 'ESZ6', type: 'FUTURES', lotSize: 1, quotingCurrency: 'USD' }
};
const COLUMNS = ['id', 'tradableInstrumentId', 'routeId', 'qty', 'side', 'type', 'status', 'filledQty', 'avgPrice',
  'price', 'stopPrice', 'validity', 'expireDate', 'createdDate', 'lastModified', 'isOpen', 'positionId',
  'stopLoss', 'stopLossType', 'takeProfit', 'takeProfitType', 'strategyId'];

// Positional rows exactly as /ordersHistory returns them (strings).
const row = ({ id, instrument = 278, side, lots, price, at, isOpen, positionId, status = 'Filled' }) => {
  const values = {
    id: String(id), tradableInstrumentId: String(instrument), routeId: '1152263', qty: String(lots), side,
    type: 'market', status, filledQty: status === 'Rejected' ? '0' : String(lots), avgPrice: String(price),
    price: '0', stopPrice: '0', validity: 'IOC', expireDate: null,
    createdDate: String(Date.parse(at) - 5), lastModified: String(Date.parse(at)),
    isOpen: String(isOpen), positionId: String(positionId)
  };
  return COLUMNS.map(column => values[column] ?? null);
};

const POSITION_COLUMNS = ['id', 'tradableInstrumentId', 'routeId', 'side', 'qty', 'avgPrice', 'stopLossId', 'takeProfitId', 'openDate', 'unrealizedPl', 'strategyId'];
const openPosition = ({ id, side, lots, instrument = 278 }) => [String(id), String(instrument), '1152263', side, String(lots), '1.1', null, null, '1767952099156', '0', null];

function mockApi({ accounts = [{ id: '7080', name: 'ACC', currency: 'USD', status: 'ACTIVE', accNum: '1' }], history = {}, positions = {}, base = LIVE, loginFails = false, onHistory } = {}) {
  const calls = [];
  axios.mockImplementation(async config => {
    calls.push(config);
    const path = config.url.replace(base, '');
    if (!config.url.startsWith(base)) throw new Error(`Wrong base for ${config.url}`);
    if (path === '/auth/jwt/token') {
      if (loginFails) throw Object.assign(new Error('bad'), { response: { status: 400 }, config: { data: JSON.stringify(config.data) } });
      return { data: tokens('access-login') };
    }
    if (path === '/auth/jwt/refresh') return { data: tokens('access-refreshed') };
    if (path === '/auth/jwt/all-accounts') return { data: { accounts } };
    if (path === '/trade/config') {
      return { data: { s: 'ok', d: {
        ordersHistoryConfig: { columns: COLUMNS.map(id => ({ id })) },
        positionsConfig: { columns: POSITION_COLUMNS.map(id => ({ id })) },
        rateLimits: []
      } } };
    }
    const historyMatch = path.match(/^\/trade\/accounts\/(\d+)\/ordersHistory$/);
    if (historyMatch) {
      if (onHistory) {
        const custom = onHistory(config);
        if (custom) return custom;
      }
      const rows = (history[historyMatch[1]] || []).filter(values => {
        const at = Number(values[COLUMNS.indexOf('lastModified')]);
        return at >= config.params.from && at <= config.params.to;
      });
      return { data: { s: 'ok', d: { ordersHistory: rows, hasMore: false } } };
    }
    const positionsMatch = path.match(/^\/trade\/accounts\/(\d+)\/positions$/);
    if (positionsMatch) return { data: { s: 'ok', d: { positions: positions[positionsMatch[1]] || [] } } };
    const instrumentMatch = path.match(/^\/trade\/instruments\/(\d+)$/);
    if (instrumentMatch) return { data: { s: 'ok', d: INSTRUMENTS[instrumentMatch[1]] } };
    throw new Error(`Unexpected TradeLocker request ${config.method} ${config.url}`);
  });
  return calls;
}

const credentials = (overrides = {}) => ({ email: 'trader@example.com', password: 'hunter2', server: 'OSP-LIVE', ...overrides });
const connection = (overrides = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  brokerType: 'tradelocker',
  brokerEnvironment: 'live',
  brokerMetadata: {},
  apiCredentials: credentials({
    access_token: 'access-stored',
    access_expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    refresh_token: jwt(Math.floor(Date.now() / 1000) + 86400),
    refresh_expires_at: new Date(Date.now() + 86400 * 1000).toISOString()
  }),
  ...overrides
});
const sync = (conn = connection(), options = {}) => tradelocker.syncTrades(conn, { startDate: '2026-11-01', endDate: '2026-11-30', ...options });
const imported = () => ibkrService.importTrades.mock.calls[0][1];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(tradelocker, 'sleep').mockResolvedValue();
  ibkrService.getExistingContext.mockResolvedValue({ existingPositions: {}, existingOpenPositions: [], existingExecutions: {} });
  ibkrService.importTrades.mockImplementation(async (_userId, trades) => ({ imported: trades.length, updated: 0, duplicates: 0, failed: 0, skipped: 0 }));
  currencyConverter.getForexRate.mockImplementation(async currency => (currency === 'JPY' ? 0.0066 : 1));
});

describe('descriptor', () => {
  test('declares demo and live environments and the password fields', () => {
    expect(tradelocker.descriptor.environments.map(env => env.value)).toEqual(['live', 'demo']);
    expect(tradelocker.descriptor.credentialFields.map(field => field.key)).toEqual(['email', 'password', 'server', 'account']);
    expect(tradelocker.descriptor.setupSteps.join(' ')).toMatch(/stores the password encrypted/);
    expect(tradelocker.isEnabled()).toBe(true);
  });
});

describe('validateCredentials', () => {
  test('signs in on the chosen environment and returns the token bundle', async () => {
    const calls = mockApi({ base: DEMO, accounts: [{ id: '7080', accNum: '1' }, { id: '7081', accNum: '2' }] });
    const result = await tradelocker.validateCredentials(credentials(), 'demo');

    expect(calls[0]).toMatchObject({ method: 'post', url: `${DEMO}/auth/jwt/token`, data: { email: 'trader@example.com', password: 'hunter2', server: 'OSP-LIVE' } });
    expect(calls[1].headers.Authorization).toBe('Bearer access-login');
    expect(result).toMatchObject({ valid: true, accountId: 'osp-live:trader@example.com', accountLabel: 'TradeLocker · OSP-LIVE' });
    expect(result.credentials).toMatchObject({ password: 'hunter2', access_token: 'access-login' });
    // Refresh expiry comes from the token itself.
    expect(Date.parse(result.credentials.refresh_expires_at)).toBeGreaterThan(Date.now() + 6 * 86400 * 1000);
  });

  test('selects one account by its # number', async () => {
    mockApi({ accounts: [{ id: '7080', accNum: '1' }, { id: '7081', accNum: '2' }] });
    const result = await tradelocker.validateCredentials(credentials({ account: '#7081' }), 'live');
    expect(result).toMatchObject({ valid: true, accountId: 'osp-live:7081', metadata: { selectedAccountId: '7081' } });
  });

  test('rejects bad credentials without echoing the password', async () => {
    mockApi({ loginFails: true });
    const result = await tradelocker.validateCredentials(credentials(), 'live');
    expect(result.valid).toBe(false);
    expect(result.message).toMatch(/rejected the email, password or server/);
    expect(result.message).not.toContain('hunter2');
  });

  test('reports network failures as unreachable', async () => {
    axios.mockRejectedValue(new Error('ECONNRESET'));
    const result = await tradelocker.validateCredentials(credentials(), 'live');
    expect(result).toEqual({ valid: false, message: 'TradeLocker could not be reached. Please try syncing again.' });
  });
});

describe('syncTrades', () => {
  test('groups filled orders by position into unit-quantity round trips in USD', async () => {
    mockApi({
      history: {
        7080: [
          row({ id: 1, side: 'buy', lots: 1, price: 1.1, at: '2026-11-03T10:00:00Z', isOpen: true, positionId: 'P1' }),
          row({ id: 2, side: 'sell', lots: 0.4, price: 1.102, at: '2026-11-03T11:00:00Z', isOpen: false, positionId: 'P1' }),
          row({ id: 3, side: 'sell', lots: 0.6, price: 1.103, at: '2026-11-03T12:00:00Z', isOpen: false, positionId: 'P1' }),
          // A hedged short on the same pair stays a separate trade.
          row({ id: 4, side: 'sell', lots: 0.5, price: 1.101, at: '2026-11-03T10:30:00Z', isOpen: true, positionId: 'P2' }),
          row({ id: 5, side: 'buy', lots: 0.5, price: 1.099, at: '2026-11-03T13:00:00Z', isOpen: false, positionId: 'P2' }),
          row({ id: 6, side: 'buy', lots: 1, price: 1.2, at: '2026-11-03T13:00:00Z', isOpen: true, positionId: 'P3', status: 'Rejected' })
        ]
      }
    });

    const result = await sync(connection(), { syncLogId: 'log-1' });
    const trades = imported();

    expect(result.imported).toBe(2);
    const long = trades.find(trade => trade.side === 'long');
    const short = trades.find(trade => trade.side === 'short');
    expect(long).toMatchObject({
      symbol: 'EURUSD', quantity: 100000, entryPrice: 1.1, instrumentType: 'forex', broker: 'tradelocker',
      accountIdentifier: 'tradelocker:live:7080', originalCurrency: 'USD', exchangeRate: 1, tradeDate: '2026-11-03'
    });
    expect(long.exitPrice).toBeCloseTo(1.1026, 10);
    expect(long.executionData).toHaveLength(3);
    expect(long.executionData[1]).toMatchObject({ action: 'sell', quantity: 40000, lots: 0.4, execution_id: 'tradelocker:live:7080:2', tradelocker_position_id: 'P1' });
    expect(short).toMatchObject({ quantity: 50000, entryPrice: 1.101, exitPrice: 1.099 });
    expect(BrokerConnection.updateSyncLog).toHaveBeenCalledWith('log-1', 'parsing', { tradesFetched: 5 });
    expect(result.warnings).toEqual([]);
  });

  test('converts JPY-quoted prices to USD and normalises suffixed symbols', async () => {
    mockApi({
      history: {
        7080: [
          row({ id: 10, instrument: 279, side: 'sell', lots: 0.1, price: 150, at: '2026-11-04T10:00:00Z', isOpen: true, positionId: 'J1' }),
          row({ id: 11, instrument: 279, side: 'buy', lots: 0.1, price: 149.5, at: '2026-11-04T11:00:00Z', isOpen: false, positionId: 'J1' })
        ]
      }
    });
    await sync();
    const [trade] = imported();
    expect(trade).toMatchObject({ symbol: 'USDJPY', side: 'short', quantity: 10000, originalCurrency: 'JPY', exchangeRate: 0.0066 });
    expect(trade.entryPrice).toBeCloseTo(0.99, 10);
    expect(trade.originalEntryPriceCurrency).toBeCloseTo(150, 8);
    // 0.5 JPY x 10,000 units = 5,000 JPY = 33 USD.
    expect((trade.entryPrice - trade.exitPrice) * trade.quantity).toBeCloseTo(33, 6);
    expect(currencyConverter.getForexRate).toHaveBeenCalledWith('JPY', 'USD', '2026-11-04');
  });

  test('maps index CFDs with their lot size and skips unsupported futures', async () => {
    mockApi({
      history: {
        7080: [
          row({ id: 20, instrument: 300, side: 'buy', lots: 2, price: 44000, at: '2026-11-05T14:00:00Z', isOpen: true, positionId: 'C1' }),
          row({ id: 21, instrument: 300, side: 'sell', lots: 2, price: 44010, at: '2026-11-05T14:10:00Z', isOpen: false, positionId: 'C1' }),
          row({ id: 22, instrument: 400, side: 'buy', lots: 1, price: 6000, at: '2026-11-05T14:00:00Z', isOpen: true, positionId: 'F1' })
        ]
      }
    });
    const result = await sync();
    expect(imported()).toHaveLength(1);
    expect(imported()[0]).toMatchObject({ symbol: 'US30', instrumentType: 'cfd', quantity: 2, exitPrice: 44010 });
    expect(result.warnings.join(' ')).toMatch(/ESZ6 \(FUTURES\) is not supported/);
  });

  test('splits a netting reversal inside one position', async () => {
    mockApi({
      history: {
        7080: [
          row({ id: 30, side: 'buy', lots: 1, price: 1.1, at: '2026-11-06T10:00:00Z', isOpen: true, positionId: 'N1' }),
          row({ id: 31, side: 'sell', lots: 2, price: 1.105, at: '2026-11-06T11:00:00Z', isOpen: false, positionId: 'N1' })
        ]
      }
    });
    await sync();
    const trades = imported();
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ side: 'long', quantity: 100000, exitPrice: 1.105 });
    expect(trades[1]).toMatchObject({ side: 'short', quantity: 100000, exitPrice: null, exitTime: null });
  });

  test('skips positions opened before the window and warns', async () => {
    mockApi({
      history: { 7080: [row({ id: 40, side: 'sell', lots: 1, price: 1.1, at: '2026-11-06T11:00:00Z', isOpen: false, positionId: 'OLD' }),
        row({ id: 41, side: 'buy', lots: 1, price: 1.1, at: '2026-11-06T12:00:00Z', isOpen: true, positionId: 'NEW' })] }
    });
    const result = await sync();
    expect(imported().map(trade => trade.executionData[0].tradelocker_position_id)).toEqual(['NEW']);
    expect(result.warnings.join(' ')).toMatch(/opened before the synced period/);
  });

  test('uses current open positions to spot positions missing their opening fills', async () => {
    mockApi({
      history: { 7080: [
        // Closed during the window but opened before it: nets to -1, not 0.
        row({ id: 70, side: 'sell', lots: 1, price: 1.1, at: '2026-11-20T11:00:00Z', isOpen: false, positionId: 'OLD' }),
        // Still open: nets to +1 and the account reports it open.
        row({ id: 71, side: 'buy', lots: 1, price: 1.1, at: '2026-11-20T12:00:00Z', isOpen: false, positionId: 'LIVE' }),
        // Fully inside the window.
        row({ id: 72, side: 'buy', lots: 1, price: 1.1, at: '2026-11-21T12:00:00Z', isOpen: false, positionId: 'DONE' }),
        row({ id: 73, side: 'sell', lots: 1, price: 1.11, at: '2026-11-21T13:00:00Z', isOpen: false, positionId: 'DONE' })
      ] },
      positions: { 7080: [openPosition({ id: 'LIVE', side: 'buy', lots: 1 })] }
    });
    const result = await tradelocker.syncTrades(connection(), { startDate: '2026-11-15' });
    const ids = imported().map(trade => trade.executionData[0].tradelocker_position_id).sort();
    expect(ids).toEqual(['DONE', 'LIVE']);
    expect(imported().find(trade => trade.executionData[0].tradelocker_position_id === 'LIVE')).toMatchObject({ exitPrice: null });
    expect(result.warnings.join(' ')).toMatch(/1 position was opened before the synced period/);
  });

  test('skips an account that fails and keeps syncing the others', async () => {
    mockApi({
      accounts: [{ id: '7080', accNum: '1' }, { id: '7081', accNum: '2' }],
      history: { 7081: [
        row({ id: 80, side: 'buy', lots: 1, price: 1.1, at: '2026-11-10T10:00:00Z', isOpen: true, positionId: 'A' }),
        row({ id: 81, side: 'sell', lots: 1, price: 1.1, at: '2026-11-10T11:00:00Z', isOpen: false, positionId: 'A' })
      ] },
      onHistory: config => {
        if (config.url.includes('/accounts/7080/')) throw Object.assign(new Error('nope'), { response: { status: 403 } });
        return null;
      }
    });
    const result = await sync();
    expect(imported()).toHaveLength(1);
    expect(imported()[0].accountIdentifier).toBe('tradelocker:live:7081');
    expect(result.warnings.join(' ')).toMatch(/Account #7080 was skipped/);
  });

  test('produces fills whose stored P&L matches the JPY short economics', async () => {
    const { computeTradePnl } = require('../../src/services/pnlEngine');
    mockApi({
      history: { 7080: [
        row({ id: 90, instrument: 279, side: 'sell', lots: 0.2, price: 150, at: '2026-11-04T10:00:00Z', isOpen: true, positionId: 'J2' }),
        row({ id: 91, instrument: 279, side: 'buy', lots: 0.1, price: 149, at: '2026-11-04T11:00:00Z', isOpen: false, positionId: 'J2' }),
        row({ id: 92, instrument: 279, side: 'buy', lots: 0.1, price: 151, at: '2026-11-04T12:00:00Z', isOpen: false, positionId: 'J2' })
      ] }
    });
    await sync();
    const [trade] = imported();
    const { aggregate } = computeTradePnl({
      side: trade.side, instrumentType: trade.instrumentType, executions: trade.executionData,
      fallbackCommission: trade.commission, fallbackFees: trade.fees, timezone: 'UTC'
    });
    // +1 JPY x 10,000 then -1 JPY x 10,000 = 0; check a one-sided leg too.
    expect(aggregate.pnl).toBeCloseTo(0, 6);
    expect(aggregate.quantity).toBe(20000);
    expect(aggregate.is_fully_closed).toBe(true);
    const firstLeg = (trade.executionData[0].price - trade.executionData[1].price) * 10000;
    expect(firstLeg).toBeCloseTo(66, 6);
  });

  test('closes a stored open position without re-adding its opening order', async () => {
    ibkrService.getExistingContext.mockResolvedValue({
      existingPositions: {},
      existingOpenPositions: [{
        id: 'open-9', symbol: 'EURUSD', side: 'long', quantity: 100000, entryTime: '2026-10-01T10:00:00.000Z',
        accountIdentifier: 'tradelocker:live:7080',
        executions: [{ action: 'buy', quantity: 100000, price: 1.1, datetime: '2026-10-01T10:00:00.000Z', execution_id: 'tradelocker:live:7080:50', tradelocker_position_id: 'S1' }]
      }]
    });
    mockApi({
      history: { 7080: [
        row({ id: 50, side: 'buy', lots: 1, price: 1.1, at: '2026-10-01T10:00:00Z', isOpen: true, positionId: 'S1' }),
        row({ id: 51, side: 'sell', lots: 1, price: 1.12, at: '2026-11-07T10:00:00Z', isOpen: false, positionId: 'S1' })
      ] }
    });
    await sync();
    const [trade] = imported();
    expect(trade).toMatchObject({ existingTradeId: 'open-9', isUpdate: true, side: 'long', exitPrice: 1.12, quantity: 100000 });
    expect(trade.executionData).toHaveLength(2);
    expect(currencyConverter.getForexRate).not.toHaveBeenCalledWith('USD', expect.anything(), expect.anything());
  });

  test('re-syncing already imported fills yields the same execution ids', async () => {
    const history = { 7080: [
      row({ id: 60, side: 'buy', lots: 1, price: 1.1, at: '2026-11-08T10:00:00Z', isOpen: true, positionId: 'R1' }),
      row({ id: 61, side: 'sell', lots: 1, price: 1.1, at: '2026-11-08T11:00:00Z', isOpen: false, positionId: 'R1' })
    ] };
    mockApi({ history });
    await sync();
    mockApi({ history });
    await sync();
    const first = ibkrService.importTrades.mock.calls[0][1][0].executionData.map(execution => execution.execution_id);
    const second = ibkrService.importTrades.mock.calls[1][1][0].executionData.map(execution => execution.execution_id);
    expect(second).toEqual(first);
  });

  test('halves the window when TradeLocker reports more rows', async () => {
    let calls = 0;
    mockApi({
      onHistory: () => (calls++ === 0 ? { data: { s: 'ok', d: { ordersHistory: [], hasMore: true } } } : null)
    });
    await sync();
    const historyCalls = axios.mock.calls.filter(([config]) => config.url.endsWith('/ordersHistory'));
    expect(historyCalls).toHaveLength(3);
    expect(historyCalls[1][0].params.to).toBeLessThan(historyCalls[0][0].params.to);
    expect(historyCalls[1][0].headers.accNum).toBe('1');
  });

  test('refreshes an expired access token and stores the rotated bundle', async () => {
    const calls = mockApi();
    await sync(connection({
      apiCredentials: credentials({
        access_token: 'stale', access_expires_at: new Date(Date.now() - 1000).toISOString(),
        refresh_token: 'r1', refresh_expires_at: new Date(Date.now() + 86400 * 1000).toISOString()
      })
    }));
    expect(calls[0]).toMatchObject({ url: `${LIVE}/auth/jwt/refresh`, data: { refreshToken: 'r1' } });
    expect(BrokerConnection.updateApiCredentials).toHaveBeenCalledWith('conn-1', expect.objectContaining({ access_token: 'access-refreshed', password: 'hunter2' }));
  });

  test('falls back to a password sign-in when the refresh token has lapsed', async () => {
    const calls = mockApi();
    await sync(connection({ apiCredentials: credentials({ refresh_token: 'old', refresh_expires_at: new Date(Date.now() - 1000).toISOString() }) }));
    expect(calls[0].url).toBe(`${LIVE}/auth/jwt/token`);
    expect(BrokerConnection.updateApiCredentials).toHaveBeenCalledWith('conn-1', expect.objectContaining({ access_token: 'access-login' }));
  });

  test('signs in again once when a stored token is rejected mid-sync', async () => {
    const calls = mockApi();
    const base = axios.getMockImplementation();
    let rejected = false;
    axios.mockImplementation(async config => {
      if (!rejected && config.url.endsWith('/auth/jwt/all-accounts')) {
        rejected = true;
        throw Object.assign(new Error('401'), { response: { status: 401 } });
      }
      return base(config);
    });
    await sync();
    expect(calls.some(config => config.url.endsWith('/auth/jwt/token'))).toBe(true);
  });

  test('marks the connection expired when the password no longer works', async () => {
    mockApi({ loginFails: true });
    await expect(sync(connection({ apiCredentials: credentials() }))).rejects.toThrow(/rejected the email, password or server/);
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', expect.any(String));
  });

  test('flags 5xx responses as transient', async () => {
    axios.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 502 } }));
    await expect(sync()).rejects.toMatchObject({ transient: true });
  });

  test('sends the optional developer key header when configured', async () => {
    process.env.TRADELOCKER_DEVELOPER_API_KEY = 'dev-key';
    try {
      const calls = mockApi();
      await sync();
      expect(calls.every(config => config.headers['developer-api-key'] === 'dev-key')).toBe(true);
    } finally {
      delete process.env.TRADELOCKER_DEVELOPER_API_KEY;
    }
  });
});

describe('request pacing', () => {
  test('concurrent callers each reserve their own slot instead of bursting together', async () => {
    const now = 5_000_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const sleep = jest.spyOn(tradelocker, 'sleep').mockResolvedValue();
    tradelocker.lastRequestAt.other = 0;
    try {
      await Promise.all([tradelocker.throttle('other'), tradelocker.throttle('other'), tradelocker.throttle('other')]);
      const interval = tradelocker.intervalMs.other;
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([interval, 2 * interval]);
    } finally {
      clock.mockRestore();
      sleep.mockRestore();
      tradelocker.lastRequestAt.other = 0;
    }
  });
});
