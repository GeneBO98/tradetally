jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));

jest.mock('../../src/models/Trade', () => ({ create: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateStatus: jest.fn(),
  updateApiCredentials: jest.fn()
}));
jest.mock('../../src/services/brokerSync/ibkrService', () => ({
  getExistingContext: jest.fn(),
  importTrades: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({ rebuildUserGroupsSafe: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const axios = require('axios');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const tastytrade = require('../../src/services/brokerSync/tastytradeService');
const { parseTastytradeTransactions } = require('../../src/utils/csv/parsers/tastytrade');

const ACCOUNT = '5WX01234';
const credentials = { clientSecret: 'secret', refreshToken: 'refresh' };
const connection = {
  id: 'conn-1',
  userId: 'user-1',
  brokerType: 'tastytrade',
  brokerEnvironment: 'live',
  apiCredentials: credentials
};

let nextId = 1;
function tx(overrides) {
  return {
    id: nextId++,
    'account-number': ACCOUNT,
    'transaction-type': 'Trade',
    'transaction-sub-type': overrides.action,
    'instrument-type': 'Equity',
    commission: '0.0',
    'commission-effect': 'None',
    'clearing-fees': '0.0',
    'clearing-fees-effect': 'None',
    'regulatory-fees': '0.0',
    'regulatory-fees-effect': 'None',
    'proprietary-index-option-fees': '0.0',
    'proprietary-index-option-fees-effect': 'None',
    currency: 'USD',
    'order-id': 1000 + nextId,
    ...overrides
  };
}

function emptyContext() {
  return { existingPositions: {}, existingOpenPositions: [], existingExecutions: {}, userId: 'user-1' };
}

function mockApi({ pages = [[]], accounts = [ACCOUNT], futures = {}, transactionsHandler = null } = {}) {
  axios.post.mockResolvedValue({ data: { access_token: 'access-1', expires_in: 900 } });
  axios.get.mockImplementation(async (url, config = {}) => {
    const path = url.replace(/^https:\/\/[^/]+/, '');
    if (path === '/customers/me/accounts') {
      return {
        data: {
          data: {
            items: accounts.map(number => ({
              account: { 'account-number': number, nickname: null, 'account-type-name': 'Individual', 'is-closed': false, 'opened-at': '2020-01-02T00:00:00Z' },
              'authority-level': 'owner'
            }))
          }
        }
      };
    }
    if (/^\/accounts\/[^/]+\/transactions$/.test(path)) {
      if (transactionsHandler) return transactionsHandler(path, config);
      const page = config.params['page-offset'];
      return { data: { data: { items: pages[page] || [] }, pagination: { 'total-pages': pages.length, 'page-offset': page } } };
    }
    const futureMatch = path.match(/^\/instruments\/futures\/(.+)$/);
    if (futureMatch) {
      const symbol = decodeURIComponent(futureMatch[1]);
      if (!futures[symbol]) {
        const error = new Error('not found');
        error.response = { status: 404 };
        throw error;
      }
      return { data: { data: futures[symbol] } };
    }
    throw new Error(`Unexpected tastytrade request ${url}`);
  });
}

async function runSync(context = emptyContext(), options = {}) {
  ibkrService.getExistingContext.mockResolvedValue(context);
  ibkrService.importTrades.mockImplementation(async (userId, trades) => ({ imported: trades.length, trades }));
  return tastytrade.syncTrades(connection, options);
}

beforeEach(() => {
  jest.clearAllMocks();
  nextId = 1;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(tastytrade, 'sleep').mockResolvedValue();
});

afterEach(() => {
  console.log.mockRestore();
});

describe('tastytrade descriptor and credentials', () => {
  test('is enabled with no server configuration and asks for a read-only grant', () => {
    expect(tastytrade.isEnabled()).toBe(true);
    expect(tastytrade.descriptor.credentialFields.map(field => field.key)).toEqual(['clientSecret', 'refreshToken', 'accountNumber']);
    expect(tastytrade.descriptor.setupSteps.join(' ')).toMatch(/read scope/);
  });

  test('validateCredentials exchanges the refresh token with a User-Agent and read scope', async () => {
    mockApi();
    const result = await tastytrade.validateCredentials(credentials, 'live');

    expect(result).toMatchObject({ valid: true, accountId: ACCOUNT });
    expect(result.credentials).toBeUndefined();
    expect(result.metadata.accounts[0].account).toBe('****1234');
    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.tastyworks.com/oauth/token');
    expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'refresh', client_secret: 'secret', scope: 'read' });
    expect(config.headers['User-Agent']).toMatch(/^tradetally\/\d/);
    expect(axios.get.mock.calls[0][1].headers.Authorization).toBe('Bearer access-1');
  });

  test('sandbox uses the cert host', async () => {
    mockApi();
    await tastytrade.validateCredentials(credentials, 'sandbox');
    expect(axios.post.mock.calls[0][0]).toBe('https://api.cert.tastyworks.com/oauth/token');
  });

  test('invalid grant is a user-facing rejection', async () => {
    axios.post.mockRejectedValue(Object.assign(new Error('bad'), { response: { status: 401 } }));
    const result = await tastytrade.validateCredentials(credentials, 'live');
    expect(result.valid).toBe(false);
    expect(result.message).toMatch(/rejected the client secret or refresh token/);
  });

  test('transient token failures retry and then report a temporary error', async () => {
    axios.post.mockRejectedValue(Object.assign(new Error('down'), { response: { status: 503 } }));
    const result = await tastytrade.validateCredentials(credentials, 'live');
    expect(axios.post).toHaveBeenCalledTimes(4);
    expect(result).toEqual({ valid: false, message: 'tastytrade is temporarily unavailable. Please try again shortly.' });
  });

  test('an all-accounts grant keeps its identity when the login opens another account', async () => {
    // The first-opened account identifies the login, so a reconnect after a
    // new account appears updates the same connection instead of adding one.
    mockApi({ accounts: [ACCOUNT] });
    const before = await tastytrade.validateCredentials(credentials, 'live');
    const original = axios.get.getMockImplementation();
    axios.get.mockImplementation(async (url, config) => {
      if (url.endsWith('/customers/me/accounts')) {
        return { data: { data: { items: [
          { account: { 'account-number': '5WX09999', 'is-closed': false, 'opened-at': '2026-03-01T00:00:00Z' } },
          { account: { 'account-number': ACCOUNT, 'is-closed': false, 'opened-at': '2020-01-02T00:00:00Z' } }
        ] } } };
      }
      return original(url, config);
    });
    const after = await tastytrade.validateCredentials(credentials, 'live');
    expect(after.valid).toBe(true);
    expect(after.accountId).toBe(before.accountId);
    expect(after.accountId).toBe(ACCOUNT);
  });

  test('an account number the grant cannot see is rejected', async () => {
    mockApi();
    const result = await tastytrade.validateCredentials({ ...credentials, accountNumber: '5WX99999' }, 'live');
    expect(result.valid).toBe(false);
  });

  test('missing fields fail before any request', async () => {
    const result = await tastytrade.validateCredentials({ clientSecret: 'x' }, 'live');
    expect(result.valid).toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

describe('tastytrade sync', () => {
  test('preserves fractional equity fills through the CSV adapter', async () => {
    mockApi({ pages: [[
      tx({ symbol: 'AAPL', action: 'Buy to Open', quantity: '0.125', price: '150', 'executed-at': '2025-01-02T15:00:00Z' }),
      tx({ symbol: 'AAPL', action: 'Sell to Close', quantity: '0.125', price: '155', 'executed-at': '2025-01-03T15:00:00Z' })
    ]] });
    const result = await runSync();
    expect(result.trades).toMatchObject([{ symbol: 'AAPL', quantity: 0.125, exitPrice: 155 }]);
  });

  test('paginates ascending Trade transactions from the account open date', async () => {
    mockApi({
      pages: [
        [tx({ symbol: 'AAPL', action: 'Buy to Open', quantity: '100', price: '150.0', 'executed-at': '2025-01-02T15:00:00.000+00:00' })],
        [tx({ symbol: 'AAPL', action: 'Sell to Close', quantity: '100', price: '155.0', 'executed-at': '2025-01-03T15:00:00.000+00:00' })]
      ]
    });

    const result = await runSync();

    const txCalls = axios.get.mock.calls.filter(([url]) => url.includes('/transactions'));
    expect(txCalls).toHaveLength(2);
    expect(txCalls[0][1].params).toMatchObject({ sort: 'Asc', type: 'Trade', 'start-date': '2020-01-02', 'page-offset': 0, 'per-page': 2000 });
    expect(txCalls[1][1].params['page-offset']).toBe(1);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({
      symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150, exitPrice: 155,
      instrumentType: 'stock', broker: 'tastytrade', brokerConnectionId: 'conn-1', accountIdentifier: ACCOUNT
    });
    expect(result.trades[0].pnl).toBeUndefined();
  });

  test('an explicit startDate overrides the account open date', async () => {
    mockApi();
    await runSync(emptyContext(), { startDate: '2025-06-01', endDate: '2025-06-30' });
    const params = axios.get.mock.calls.find(([url]) => url.includes('/transactions'))[1].params;
    expect(params['start-date']).toBe('2025-06-01');
    expect(params['end-date']).toBe('2025-06-30');
  });

  test('maps a short option round trip with debit fees and a credit rebate', async () => {
    mockApi({
      pages: [[
        tx({
          symbol: 'SPY   250117P00500000', 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY',
          action: 'Sell to Open', quantity: '2', price: '3.25', 'executed-at': '2025-01-02T15:00:00.000+00:00',
          commission: '2.0', 'commission-effect': 'Debit', 'clearing-fees': '0.2', 'clearing-fees-effect': 'Debit',
          'regulatory-fees': '0.05', 'regulatory-fees-effect': 'Credit'
        }),
        tx({
          symbol: 'SPY   250117P00500000', 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY',
          action: 'Buy to Close', quantity: '2', price: '1.10', 'executed-at': '2025-01-08T15:00:00.000+00:00'
        })
      ]]
    });

    const { trades } = await runSync();
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'SPY', side: 'short', quantity: 2, entryPrice: 3.25, exitPrice: 1.1,
      instrumentType: 'option', optionType: 'put', strikePrice: 500, expirationDate: '2025-01-17',
      contractSize: 100, commission: 2
    });
    expect(trades[0].fees).toBeCloseTo(0.15, 6);
  });

  test('a one-order iron condor imports as four separate legs', async () => {
    const legs = [
      ['SPY   250117P00480000', 'Buy to Open', '0.50'],
      ['SPY   250117P00490000', 'Sell to Open', '1.00'],
      ['SPY   250117C00520000', 'Sell to Open', '1.10'],
      ['SPY   250117C00530000', 'Buy to Open', '0.40']
    ];
    mockApi({
      pages: [legs.map(([symbol, action, price]) => tx({
        symbol, action, price, quantity: '1', 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY',
        'executed-at': '2025-01-02T15:00:00.000+00:00', 'order-id': 777
      }))]
    });

    const { trades } = await runSync();
    expect(trades).toHaveLength(4);
    expect(trades.map(trade => `${trade.optionType}${trade.strikePrice}:${trade.side}`).sort())
      .toEqual(['call520:short', 'call530:long', 'put480:long', 'put490:short']);
  });

  test('an option does not attach to an open stock position on the same underlying', async () => {
    mockApi({
      pages: [[tx({
        symbol: 'AAPL  250117C00200000', 'instrument-type': 'Equity Option', 'underlying-symbol': 'AAPL',
        action: 'Sell to Open', quantity: '1', price: '2.00', 'executed-at': '2025-01-02T15:00:00.000+00:00'
      })]]
    });
    const context = emptyContext();
    context.existingOpenPositions = [{
      id: 'stock-1', symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150, entryTime: '2024-12-01T15:00:00Z',
      instrumentType: 'stock', executions: [], accountIdentifier: ACCOUNT
    }];

    const { trades } = await runSync(context);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ instrumentType: 'option', side: 'short' });
    expect(trades[0].existingTradeId).toBeUndefined();
  });

  test('futures use the tastytrade notional multiplier and drop the slash', async () => {
    mockApi({
      futures: { '/ESH5': { 'notional-multiplier': '50.0', 'product-code': 'ES', 'tick-size': '0.25' } },
      pages: [[
        tx({ symbol: '/ESH5', 'instrument-type': 'Future', 'underlying-symbol': '/ESH5', action: 'Sell', quantity: '1', price: '6000.25', 'executed-at': '2025-01-02T15:00:00.000+00:00' }),
        tx({ symbol: '/ESH5', 'instrument-type': 'Future', 'underlying-symbol': '/ESH5', action: 'Buy', quantity: '1', price: '5990.25', 'executed-at': '2025-01-02T16:00:00.000+00:00' })
      ]]
    });

    const { trades } = await runSync();
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'ESH5', instrumentType: 'future', side: 'short', pointValue: 50, underlyingAsset: 'ES',
      tickSize: 0.25, entryPrice: 6000.25, exitPrice: 5990.25
    });
  });

  test('futures fall back to the shared contract table when the instrument lookup fails', async () => {
    mockApi({
      pages: [[
        tx({ symbol: '/MNQZ4', 'instrument-type': 'Future', action: 'Buy', quantity: '3', price: '20000', 'executed-at': '2024-11-01T15:00:00.000+00:00' })
      ]]
    });
    const { trades } = await runSync();
    expect(trades[0]).toMatchObject({ symbol: 'MNQZ4', pointValue: 2, side: 'long', quantity: 3 });
  });

  test('future options parse the tastytrade symbol and use the underlying future multiplier', async () => {
    const symbol = './ESZ2 E1AZ2 221205P3720';
    mockApi({
      futures: { '/ESZ2': { 'notional-multiplier': '50.0', 'product-code': 'ES' } },
      pages: [[
        tx({ symbol, 'instrument-type': 'Future Option', 'underlying-symbol': '/ESZ2', action: 'Buy to Open', quantity: '1', price: '12.5', 'executed-at': '2022-12-01T15:00:00.000+00:00' }),
        tx({ symbol, 'instrument-type': 'Future Option', 'underlying-symbol': '/ESZ2', action: 'Sell to Close', quantity: '1', price: '20', 'executed-at': '2022-12-02T15:00:00.000+00:00' })
      ]]
    });

    const { trades } = await runSync();
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'ESZ2', instrumentType: 'option', optionType: 'put', strikePrice: 3720,
      expirationDate: '2022-12-05', contractSize: 50, entryPrice: 12.5, exitPrice: 20
    });
  });

  test('future options on an unknown contract are skipped with a warning, never priced at 100', async () => {
    mockApi({
      pages: [[tx({ symbol: './XYZZ5 QQZ5 251205C10', 'instrument-type': 'Future Option', 'underlying-symbol': '/XYZZ5', action: 'Buy to Open', quantity: '1', price: '1', 'executed-at': '2025-12-01T15:00:00.000+00:00' })]]
    });
    const result = await runSync();
    expect(result.trades).toHaveLength(0);
    expect(result.warnings.join(' ')).toMatch(/unknown multiplier/);
  });

  test('crypto keeps fractional quantities in one trade per round trip', async () => {
    const btc = (action, quantity, price, at, extra = {}) => tx({ symbol: 'BTC/USD', 'instrument-type': 'Cryptocurrency', action, quantity, price, 'executed-at': at, ...extra });
    mockApi({
      pages: [[
        btc('Buy', '0.5', '60000', '2025-01-02T15:00:00.000+00:00', { commission: '1.5', 'commission-effect': 'Debit' }),
        btc('Buy', '0.25', '62000', '2025-01-02T16:00:00.000+00:00'),
        btc('Sell', '0.3', '61000', '2025-01-03T15:00:00.000+00:00'),
        btc('Sell', '0.45', '63000', '2025-01-04T15:00:00.000+00:00'),
        btc('Sell', '0.1', '64000', '2025-01-05T15:00:00.000+00:00')
      ]]
    });

    const { trades, warnings } = await runSync();
    expect(trades).toHaveLength(1);
    const [closed, open] = trades;
    expect(closed).toMatchObject({ symbol: 'BTC', instrumentType: 'crypto', side: 'long', quantity: 0.75, exitTime: '2025-01-04T15:00:00.000+00:00' });
    expect(closed.executions.map(exec => exec.quantity)).toEqual(['0.5', '0.25', '0.3', '0.45'].map(Number));
    expect(closed.entryPrice).toBeCloseTo((0.5 * 60000 + 0.25 * 62000) / 0.75, 6);
    expect(closed.commission).toBeCloseTo(1.5, 6);
    expect(closed.executions[0].execution_id).toBe('tastytrade-1');
    // tastytrade crypto is spot only: a sell with nothing left to close is
    // never a short.
    expect(open).toBeUndefined();
    expect(warnings.join(' ')).toMatch(/1 crypto sell/);
  });

  test('a crypto fill that reverses the position is split with distinct execution ids', async () => {
    mockApi({
      pages: [[
        tx({ symbol: 'ETH/USD', 'instrument-type': 'Cryptocurrency', action: 'Buy', quantity: '1', price: '3000', 'executed-at': '2025-01-02T15:00:00.000+00:00' }),
        tx({ symbol: 'ETH/USD', 'instrument-type': 'Cryptocurrency', action: 'Sell', quantity: '1.5', price: '3100', 'executed-at': '2025-01-03T15:00:00.000+00:00' })
      ]]
    });
    const result = await runSync();
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ side: 'long', quantity: 1, exitPrice: 3100 });
    expect(result.trades[0].executions[1]).toMatchObject({ quantity: 1, execution_id: 'tastytrade-2-close' });
    // The 0.5 sold beyond the position cannot open a spot short.
    expect(result.warnings.join(' ')).toMatch(/crypto sell/i);
  });

  test('a windowed sync that misses the opening buy never turns the closing sell into a short', async () => {
    mockApi({
      pages: [[
        tx({ symbol: 'BTC/USD', 'instrument-type': 'Cryptocurrency', action: 'Sell', quantity: '0.5', price: '64000', 'executed-at': '2025-02-05T15:00:00.000+00:00' })
      ]]
    });
    const result = await runSync(emptyContext(), { startDate: '2025-02-01' });
    expect(result.trades).toHaveLength(0);
    expect(result.warnings.join(' ')).toMatch(/1 crypto sell/i);
  });

  describe('stored open crypto positions', () => {
    const storedBtc = (overrides = {}) => ({
      id: 'btc-1', symbol: 'BTC', side: 'long', quantity: 0.5, instrumentType: 'crypto', broker: 'tastytrade',
      accountIdentifier: ACCOUNT, account_identifier: ACCOUNT,
      executions: [{ action: 'buy', quantity: 0.5, price: 60000, datetime: '2025-01-05T15:00:00.000+00:00',
        commission: 0, fees: 0, order_id: '9001', execution_id: 'tastytrade-500' }],
      ...overrides
    });
    const btc = (id, action, quantity, price, at) => ({ ...tx({ symbol: 'BTC/USD', 'instrument-type': 'Cryptocurrency', action, quantity, price, 'executed-at': at }), id });

    test('a windowed sync that only sees the close updates the stored open trade', async () => {
      mockApi({ pages: [[btc(501, 'Sell', '0.5', '64000', '2025-02-05T15:00:00.000+00:00')]] });
      const context = emptyContext();
      context.existingOpenPositions = [storedBtc()];
      const result = await runSync(context, { startDate: '2025-02-01' });
      expect(result.trades).toHaveLength(1);
      expect(result.trades[0]).toMatchObject({ symbol: 'BTC', side: 'long', isUpdate: true, existingTradeId: 'btc-1', exitPrice: 64000 });
      expect(result.trades[0].executions.map(exec => exec.execution_id)).toEqual(['tastytrade-500', 'tastytrade-501']);
      expect((result.warnings || []).join(' ')).not.toMatch(/crypto sell/i);
    });

    test('a full-history sync that re-reads the opening buy still updates in place, once', async () => {
      mockApi({ pages: [[
        btc(500, 'Buy', '0.5', '60000', '2025-01-05T15:00:00.000+00:00'),
        btc(501, 'Sell', '0.5', '64000', '2025-02-05T15:00:00.000+00:00')
      ]] });
      const context = emptyContext();
      context.existingOpenPositions = [storedBtc()];
      const result = await runSync(context);
      expect(result.trades).toHaveLength(1);
      expect(result.trades[0]).toMatchObject({ isUpdate: true, existingTradeId: 'btc-1' });
      expect(result.trades[0].executions).toHaveLength(2);
    });

    test('a stored open trade with no new fills is not re-sent', async () => {
      mockApi({ pages: [[{ ...tx({ symbol: 'ETH/USD', 'instrument-type': 'Cryptocurrency', action: 'Buy', quantity: '1', price: '3000', 'executed-at': '2025-02-05T15:00:00.000+00:00' }), id: 700 }]] });
      const context = emptyContext();
      context.existingOpenPositions = [storedBtc()];
      const result = await runSync(context, { startDate: '2025-02-01' });
      expect(result.trades).toHaveLength(1);
      expect(result.trades[0]).toMatchObject({ symbol: 'ETH' });
      expect(result.trades[0].isUpdate).toBeUndefined();
    });

    test('re-reading an unchanged open position does not re-send it', async () => {
      mockApi({ pages: [[btc(500, 'Buy', '0.5', '60000', '2025-01-05T15:00:00.000+00:00')]] });
      const context = emptyContext();
      context.existingOpenPositions = [storedBtc()];
      const result = await runSync(context);
      expect(result.trades).toHaveLength(0);
    });

    test('open crypto rows of another broker or account are not continued', async () => {
      mockApi({ pages: [[btc(501, 'Sell', '0.5', '64000', '2025-02-05T15:00:00.000+00:00')]] });
      const context = emptyContext();
      context.existingOpenPositions = [
        storedBtc({ id: 'other-broker', broker: 'coinbase' }),
        storedBtc({ id: 'other-account', accountIdentifier: 'OTHER', account_identifier: 'OTHER' })
      ];
      const result = await runSync(context, { startDate: '2025-02-01' });
      expect(result.trades).toHaveLength(0);
      expect(result.warnings.join(' ')).toMatch(/1 crypto sell/i);
    });
  });

  test('scale-in and partial close on the CSV parser path keep one position', async () => {
    mockApi({
      pages: [[
        tx({ symbol: 'TSLA', action: 'Buy to Open', quantity: '10', price: '200', 'executed-at': '2025-01-02T15:00:00.000+00:00' }),
        tx({ symbol: 'TSLA', action: 'Buy to Open', quantity: '10', price: '210', 'executed-at': '2025-01-02T16:00:00.000+00:00' }),
        tx({ symbol: 'TSLA', action: 'Sell to Close', quantity: '5', price: '220', 'executed-at': '2025-01-03T15:00:00.000+00:00' })
      ]]
    });
    const { trades } = await runSync();
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ symbol: 'TSLA', side: 'long', quantity: 15 });
    expect(trades[0].exitPrice).toBeFalsy();
    expect(trades[0].executions).toHaveLength(3);
  });

  test('a lapsed access token is re-minted once mid-sync', async () => {
    mockApi({ pages: [[]] });
    const original = axios.get.getMockImplementation();
    let failed = false;
    axios.get.mockImplementation(async (url, config) => {
      if (url.includes('/transactions') && !failed) {
        failed = true;
        throw Object.assign(new Error('expired'), { response: { status: 401 } });
      }
      return original(url, config);
    });

    await runSync();
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  test('persistent server errors surface as transient', async () => {
    mockApi({
      transactionsHandler: async () => { throw Object.assign(new Error('boom'), { response: { status: 502 } }); }
    });
    await expect(runSync()).rejects.toMatchObject({ transient: true });
  });

  test('a failing token request never surfaces the axios error (client secret, refresh token)', async () => {
    const util = require('util');
    axios.post.mockRejectedValue(Object.assign(new Error('Request failed with status code 503'), {
      response: { status: 503, data: {} },
      config: { data: JSON.stringify({ client_secret: 'secret', refresh_token: 'refresh' }), headers: {} }
    }));
    const error = await runSync().catch(err => err);
    expect(error).toMatchObject({ transient: true, status: 503 });
    expect(error.config).toBeUndefined();
    expect(error.response).toBeUndefined();
    expect(util.inspect(error, { depth: 10 })).not.toMatch(/secret|refresh/);
  });

  test('a failing API request never surfaces the bearer token', async () => {
    const util = require('util');
    mockApi({
      transactionsHandler: async () => {
        throw Object.assign(new Error('Request failed with status code 404'), {
          response: { status: 404 }, config: { headers: { Authorization: 'Bearer access-1' } }
        });
      }
    });
    const error = await runSync().catch(err => err);
    expect(error.status).toBe(404);
    expect(error.transient).toBeFalsy();
    expect(util.inspect(error, { depth: 10 })).not.toMatch(/access-1|Authorization/);
  });

  test('a revoked grant during sync marks the connection expired', async () => {
    const BrokerConnection = require('../../src/models/BrokerConnection');
    axios.post.mockRejectedValue(Object.assign(new Error('bad'), { response: { status: 401 } }));
    await expect(runSync()).rejects.toMatchObject({ needsReauth: true });
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', expect.stringMatching(/reconnect/i));
  });

  test('Receive Deliver rows are ignored like the CSV parser', async () => {
    mockApi({
      pages: [[tx({
        'transaction-type': 'Receive Deliver', 'transaction-sub-type': 'Expiration', symbol: 'SPY   250117P00500000',
        'instrument-type': 'Equity Option', action: 'Buy to Close', quantity: '1', price: '0', 'executed-at': '2025-01-17T21:00:00.000+00:00'
      })]]
    });
    const { trades } = await runSync();
    expect(trades).toHaveLength(0);
  });
});

describe('tastytrade sync continuity and dedupe', () => {
  const open = () => tx({ symbol: 'AAPL', action: 'Buy to Open', quantity: '100', price: '150.0', 'executed-at': '2025-01-02T15:00:00.000+00:00' });
  const close = () => tx({ symbol: 'AAPL', action: 'Sell to Close', quantity: '100', price: '155.0', 'executed-at': '2025-01-03T15:00:00.000+00:00' });

  test('a position opened in one sync is closed on the existing trade in the next', async () => {
    mockApi({ pages: [[open()]] });
    const first = await runSync();
    expect(first.trades).toHaveLength(1);
    expect(first.trades[0].exitPrice).toBeFalsy();

    // What the database holds after the first sync.
    const stored = first.trades[0];
    const context = emptyContext();
    context.existingOpenPositions = [{
      id: 'trade-1', symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150, entryTime: stored.entryTime,
      tradeDate: stored.tradeDate, commission: 0, broker: 'tastytrade', executions: stored.executions,
      instrumentType: 'stock', accountIdentifier: ACCOUNT
    }];
    context.existingExecutions = { AAPL: [...stored.executions] };

    nextId = 1;
    mockApi({ pages: [[open(), close()]] });
    const second = await runSync(context);
    expect(second.trades).toHaveLength(1);
    // Carries the open trade's id and both fills, so ibkrService.importTrades
    // sees more executions than stored and updates trade-1 in place.
    expect(second.trades[0]).toMatchObject({ isUpdate: true, existingTradeId: 'trade-1', side: 'long', quantity: 100, exitPrice: 155 });
    expect(second.trades[0].executions).toHaveLength(2);
  });

  test('a partially closed position is closed, not left open, by a later sync', async () => {
    const partial = () => tx({ symbol: 'AAPL', action: 'Sell to Close', quantity: '40', price: '152.0', 'executed-at': '2025-01-02T18:00:00.000+00:00' });
    const rest = () => tx({ symbol: 'AAPL', action: 'Sell to Close', quantity: '60', price: '155.0', 'executed-at': '2025-01-03T15:00:00.000+00:00' });
    mockApi({ pages: [[open(), partial()]] });
    const first = await runSync();
    expect(first.trades).toHaveLength(1);
    expect(first.trades[0]).toMatchObject({ side: 'long', quantity: 60 });

    // Stored as Trade.create writes it: quantity is the 100 entered, and the
    // closing fill keeps only exitTime/exitPrice.
    const stored = first.trades[0];
    const context = emptyContext();
    context.existingOpenPositions = [{
      id: 'trade-1', symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150, entryTime: stored.entryTime,
      tradeDate: stored.tradeDate, commission: 0, broker: 'tastytrade', executions: [...stored.executions],
      instrumentType: 'stock', accountIdentifier: ACCOUNT
    }];
    context.existingExecutions = { AAPL: [...stored.executions] };

    nextId = 1;
    mockApi({ pages: [[open(), partial(), rest()]] });
    const second = await runSync(context);
    expect(second.trades).toHaveLength(1);
    expect(second.trades[0]).toMatchObject({ id: 'trade-1', side: 'long', exitPrice: 155 });
    // Entry, the stored 40 exit (not replayed) and the new 60 exit.
    expect(second.trades[0].executions).toHaveLength(3);
  });

  test('re-syncing a completed trade finds both fills already stored', async () => {
    mockApi({ pages: [[open(), close()]] });
    const first = await runSync();
    const context = emptyContext();
    context.existingExecutions = { AAPL: first.trades[0].executions };

    nextId = 1;
    mockApi({ pages: [[open(), close()]] });
    const second = await runSync(context);
    expect(second.trades).toHaveLength(0);
  });

  test('history already imported from a tastytrade CSV export is not imported again', async () => {
    const csvRecords = [
      { Date: '2025-01-02T10:00:00-0500', Type: 'Trade', Action: 'BUY_TO_OPEN', Symbol: 'SPY   250117P00500000', 'Instrument Type': 'Equity Option', Quantity: '1', 'Average Price': '-325.00', Commissions: '-1.00', Fees: '-0.14', Multiplier: '100', 'Root Symbol': 'SPY', 'Underlying Symbol': 'SPY', 'Expiration Date': '1/17/25', 'Strike Price': '500', 'Call or Put': 'PUT' },
      { Date: '2025-01-08T10:00:00-0500', Type: 'Trade', Action: 'SELL_TO_CLOSE', Symbol: 'SPY   250117P00500000', 'Instrument Type': 'Equity Option', Quantity: '1', 'Average Price': '110.00', Commissions: '0.00', Fees: '-0.14', Multiplier: '100', 'Root Symbol': 'SPY', 'Underlying Symbol': 'SPY', 'Expiration Date': '1/17/25', 'Strike Price': '500', 'Call or Put': 'PUT' }
    ];
    const csvTrades = await parseTastytradeTransactions(csvRecords, {}, {});
    expect(csvTrades).toHaveLength(1);
    const csvTrade = csvTrades[0];
    const context = emptyContext();
    context.existingExecutions = {
      [`SPY_${csvTrade.strikePrice}_${csvTrade.expirationDate}_${csvTrade.optionType}`]: csvTrade.executions
    };

    mockApi({
      pages: [[
        tx({ symbol: 'SPY   250117P00500000', 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY', action: 'Buy to Open', quantity: '1', price: '3.25', 'executed-at': '2025-01-02T15:00:00.000+00:00' }),
        tx({ symbol: 'SPY   250117P00500000', 'instrument-type': 'Equity Option', 'underlying-symbol': 'SPY', action: 'Sell to Close', quantity: '1', price: '1.10', 'executed-at': '2025-01-08T15:00:00.000+00:00' })
      ]]
    });
    const { trades } = await runSync(context);
    expect(trades).toHaveLength(0);
  });
});

describe('tastytrade symbol helpers', () => {
  test('parses OCC and future option symbols', () => {
    expect(tastytrade.parseEquityOptionSymbol('SPXW  220520C04025000')).toEqual({
      underlying: 'SPXW', expirationDate: '2022-05-20', optionType: 'call', strikePrice: 4025
    });
    expect(tastytrade.parseFutureOptionSymbol('./CLZ2 LO1X2 221104C91')).toMatchObject({
      futureSymbol: '/CLZ2', expirationDate: '2022-11-04', optionType: 'call', strikePrice: 91
    });
    expect(tastytrade.parseFutureOptionSymbol('AAPL')).toBeNull();
  });
});
