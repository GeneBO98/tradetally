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

process.env.BROKER_ENCRYPTION_KEY = process.env.BROKER_ENCRYPTION_KEY || 'test-encryption-key-that-is-at-least-32-chars';

const axios = require('axios');
const BrokerConnection = require('../../src/models/BrokerConnection');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const etrade = require('../../src/services/brokerSync/etradeService');

const freshCredentials = () => ({ accessToken: 'access', accessTokenSecret: 'access-secret', issuedAt: new Date().toISOString() });

function emptyContext() {
  return { existingPositions: {}, existingOpenPositions: [], existingExecutions: {}, userId: 'user-1' };
}

function order(orderId, executedTime, instruments, totalCommission = 0) {
  return {
    orderId,
    orderType: instruments.length > 1 ? 'IRON_CONDOR' : 'EQ',
    totalCommission,
    OrderDetail: [{ executedTime, status: 'EXECUTED', Instrument: instruments }]
  };
}

function equity(symbol, orderAction, filledQuantity, averageExecutionPrice) {
  return { orderAction, filledQuantity, averageExecutionPrice, Product: { symbol, securityType: 'EQ' } };
}

function option(symbol, callPut, strikePrice, orderAction, filledQuantity, averageExecutionPrice) {
  return {
    orderAction, filledQuantity, averageExecutionPrice,
    Product: { symbol, securityType: 'OPTN', callPut, expiryYear: 2025, expiryMonth: 1, expiryDay: 17, strikePrice }
  };
}

function mockApi({ orderPages = [[]], accounts = [{ accountId: '840104290', accountIdKey: 'KEY1', accountName: 'Individual Brokerage', accountStatus: 'ACTIVE', institutionType: 'BROKERAGE' }] } = {}) {
  axios.get.mockImplementation(async (url, config = {}) => {
    if (url.endsWith('/oauth/request_token')) return { data: 'oauth_token=req%2Ftoken&oauth_token_secret=req-secret&oauth_callback_confirmed=false' };
    if (url.endsWith('/oauth/access_token')) return { data: 'oauth_token=acc-token&oauth_token_secret=acc-secret' };
    if (url.endsWith('/oauth/renew_access_token')) return { data: 'Access Token has been renewed' };
    if (url.endsWith('/v1/accounts/list')) return { data: { AccountListResponse: { Accounts: { Account: accounts } } } };
    const match = url.match(/\/v1\/accounts\/([^/]+)\/orders$/);
    if (match) {
      const page = config.params.marker ? Number(config.params.marker.replace('m', '')) : 0;
      const marker = page + 1 < orderPages.length ? `m${page + 1}` : undefined;
      return { status: 200, data: { OrdersResponse: { Order: orderPages[page] || [], ...(marker ? { marker } : {}) } } };
    }
    throw new Error(`Unexpected E*TRADE request ${url}`);
  });
}

async function runSync(context = emptyContext(), connectionOverrides = {}) {
  ibkrService.getExistingContext.mockResolvedValue(context);
  ibkrService.importTrades.mockImplementation(async (userId, trades) => ({ imported: trades.length, trades }));
  return etrade.syncTrades({ id: 'conn-1', userId: 'user-1', brokerType: 'etrade', apiCredentials: freshCredentials(), ...connectionOverrides }, {});
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ETRADE_CONSUMER_KEY = 'consumer-key';
  process.env.ETRADE_CONSUMER_SECRET = 'consumer-secret';
  delete process.env.ETRADE_SANDBOX;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(etrade, 'sleep').mockResolvedValue();
});

afterEach(() => {
  console.log.mockRestore();
});

describe('E*TRADE OAuth 1.0a', () => {
  test('signature matches the OAuth Core 1.0 appendix A.5 test vector', () => {
    const signature = etrade.signRequest({
      method: 'GET',
      url: 'http://photos.example.net/photos',
      params: {
        file: 'vacation.jpg', size: 'original',
        oauth_consumer_key: 'dpf43f3p2l4k3l03', oauth_token: 'nnch734d00sl2jdk',
        oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: '1191242096',
        oauth_nonce: 'kllo9940pd9333jh', oauth_version: '1.0'
      },
      consumerSecret: 'kd94hf93k423kf44',
      tokenSecret: 'pfkkdhi9sl3r4s00'
    });
    expect(signature).toBe('tR3+Ty81lMeYAr/Fid0kMTYa/WM=');
  });

  test('percent-encodes reserved characters the way RFC 3986 requires', () => {
    expect(etrade.percentEncode("a b!*'()~")).toBe('a%20b%21%2A%27%28%29~');
  });

  test('is hidden without the operator consumer key and secret', () => {
    delete process.env.ETRADE_CONSUMER_SECRET;
    expect(etrade.isEnabled()).toBe(false);
    process.env.ETRADE_CONSUMER_SECRET = 'consumer-secret';
    expect(etrade.isEnabled()).toBe(true);
  });

  test('the generic credential form cannot create a connection', async () => {
    expect(etrade.descriptor.credentialFields).toEqual([]);
    expect(etrade.descriptor.connectFlow).toBe('oauth1_verifier');
    const result = await etrade.validateCredentials({});
    expect(result.valid).toBe(false);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('start returns the authorize URL and an opaque pending blob; finish stores the access token', async () => {
    mockApi();
    const started = await etrade.startAuthorization('user-1');

    const [requestUrl, requestConfig] = axios.get.mock.calls[0];
    expect(requestUrl).toBe('https://api.etrade.com/oauth/request_token');
    expect(requestConfig.headers.Authorization).toMatch(/^OAuth realm="",/);
    expect(requestConfig.headers.Authorization).toContain('oauth_callback="oob"');
    expect(requestConfig.headers.Authorization).toContain('oauth_signature_method="HMAC-SHA1"');
    expect(started.authorizeUrl).toBe('https://us.etrade.com/e/t/etws/authorize?key=consumer-key&token=req%2Ftoken');
    expect(started.pending).not.toContain('req-secret');

    const finished = await etrade.completeAuthorization('user-1', started.pending, 'ABC12');
    const accessCall = axios.get.mock.calls.find(([url]) => url.endsWith('/oauth/access_token'));
    expect(accessCall[1].headers.Authorization).toContain('oauth_verifier="ABC12"');
    expect(accessCall[1].headers.Authorization).toContain('oauth_token="req%2Ftoken"');
    expect(finished).toMatchObject({
      valid: true,
      accountId: '840104290',
      accountLabel: 'E*TRADE Individual Brokerage',
      credentials: { accessToken: 'acc-token', accessTokenSecret: 'acc-secret' }
    });
    expect(finished.metadata.accounts[0].account).toBe('****4290');
  });

  test('a pending blob cannot be finished by another user or after five minutes', async () => {
    mockApi();
    const started = await etrade.startAuthorization('user-1');
    expect((await etrade.completeAuthorization('user-2', started.pending, 'ABC12')).valid).toBe(false);

    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    try {
      const late = await etrade.completeAuthorization('user-1', started.pending, 'ABC12');
      expect(late).toMatchObject({ valid: false });
      expect(late.message).toMatch(/five minutes/);
    } finally {
      Date.now = realNow;
    }
    expect(axios.get.mock.calls.some(([url]) => url.endsWith('/oauth/access_token'))).toBe(false);
  });

  test('tampered blobs and malformed verifiers are rejected', async () => {
    expect((await etrade.completeAuthorization('user-1', 'not-a-blob', 'ABC12')).valid).toBe(false);
    expect((await etrade.completeAuthorization('user-1', 'x', 'bad code!')).valid).toBe(false);
  });

  test('a failed request-token call does not leak the signed request', async () => {
    axios.get.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 503 }, config: { headers: { Authorization: 'OAuth oauth_consumer_key="consumer-key"' } } }));
    const error = await etrade.startAuthorization('user-1').catch(err => err);
    expect(error.message).toBe('E*TRADE could not start authorization. Please try again shortly.');
    expect(error.config).toBeUndefined();
    expect(error.transient).toBe(true);
  });

  test('disconnect revokes the access token', async () => {
    mockApi();
    axios.get.mockResolvedValueOnce({ data: 'Revoked Access Token' });
    await expect(etrade.revokeAuthorization(freshCredentials())).resolves.toBe(true);
    expect(axios.get.mock.calls[0][0]).toBe('https://api.etrade.com/oauth/revoke_access_token');
  });

  test('evening fills keep their US Eastern trade date', async () => {
    mockApi({ orderPages: [[order(5, Date.parse('2025-01-03T01:30:00Z'), [equity('NVDA', 'BUY', 1, 100)])]] });
    const { trades } = await runSync();
    expect(trades[0].tradeDate).toBe('2025-01-02');
  });

  test('a token from a previous US Eastern day is expired', () => {
    const credentials = { accessToken: 'a', accessTokenSecret: 'b', issuedAt: '2026-06-01T15:00:00Z' };
    expect(etrade.isSessionExpired(credentials, new Date('2026-06-01T23:00:00Z'))).toBe(false);
    expect(etrade.isSessionExpired(credentials, new Date('2026-06-02T04:30:00Z'))).toBe(true);
  });
});

describe('E*TRADE sync', () => {
  test('an expired session marks the connection for re-authorization without calling E*TRADE', async () => {
    await expect(runSync(emptyContext(), {
      apiCredentials: { accessToken: 'a', accessTokenSecret: 'b', issuedAt: '2020-01-01T15:00:00Z' }
    })).rejects.toMatchObject({ needsReauth: true });
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', etrade.REAUTH_MESSAGE);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('a 401 mid-sync also asks for re-authorization', async () => {
    mockApi();
    axios.get.mockImplementation(async url => {
      if (url.endsWith('/oauth/renew_access_token')) return { data: '' };
      throw Object.assign(new Error('unauthorized'), { response: { status: 401 } });
    });
    await expect(runSync()).rejects.toMatchObject({ needsReauth: true });
    expect(BrokerConnection.updateStatus).toHaveBeenCalledWith('conn-1', 'expired', etrade.REAUTH_MESSAGE);
  });

  test('pages executed orders by marker and pairs a stock round trip with split commission', async () => {
    mockApi({
      orderPages: [
        [order(1, Date.parse('2025-01-02T15:00:00Z'), [equity('AAPL', 'BUY', 100, 150)], 0)],
        [order(2, Date.parse('2025-01-03T15:00:00Z'), [equity('AAPL', 'SELL', 100, 155)], 1)]
      ]
    });

    const result = await runSync();
    const orderCalls = axios.get.mock.calls.filter(([url]) => url.endsWith('/orders'));
    expect(orderCalls).toHaveLength(2);
    expect(orderCalls[0][1].params).toMatchObject({ status: 'EXECUTED', count: 100 });
    expect(orderCalls[0][1].params.fromDate).toMatch(/^\d{8}$/);
    expect(orderCalls[1][1].params.marker).toBe('m1');
    expect(orderCalls[0][1].headers.Authorization).toContain('oauth_token="access"');

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({
      symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150, exitPrice: 155,
      broker: 'etrade', brokerConnectionId: 'conn-1', accountIdentifier: '****4290'
    });
    expect(result.trades[0].commission).toBe(1);
  });

  test('a four-leg option order imports as four OCC-symbol trades', async () => {
    const opened = Date.parse('2025-01-02T15:00:00Z');
    mockApi({
      orderPages: [[order(7, opened, [
        option('SPY', 'PUT', 480, 'BUY_OPEN', 1, 0.5),
        option('SPY', 'PUT', 490, 'SELL_OPEN', 1, 1.0),
        option('SPY', 'CALL', 520, 'SELL_OPEN', 1, 1.1),
        option('SPY', 'CALL', 530, 'BUY_OPEN', 1, 0.4)
      ], 2.6)]]
    });

    const { trades } = await runSync();
    expect(trades).toHaveLength(4);
    expect(trades.map(trade => trade.symbol).sort()).toEqual([
      'SPY250117C00520000', 'SPY250117C00530000', 'SPY250117P00480000', 'SPY250117P00490000'
    ]);
    const shortPut = trades.find(trade => trade.symbol === 'SPY250117P00490000');
    expect(shortPut).toMatchObject({ side: 'short', instrumentType: 'option', strikePrice: 490, optionType: 'put' });
    expect(trades.reduce((sum, trade) => sum + trade.commission, 0)).toBeCloseTo(2.6, 6);
  });

  test('re-syncing finds stored entry and exit fills', async () => {
    const pages = [[
      order(1, Date.parse('2025-01-02T15:00:00Z'), [equity('MSFT', 'BUY', 10, 400)]),
      order(2, Date.parse('2025-01-03T15:00:00Z'), [equity('MSFT', 'SELL', 10, 410)])
    ]];
    mockApi({ orderPages: pages });
    const first = await runSync();
    expect(first.trades).toHaveLength(1);

    const context = emptyContext();
    context.existingExecutions = { MSFT: first.trades[0].executions };
    mockApi({ orderPages: pages });
    const second = await runSync(context);
    expect(second.trades).toHaveLength(0);
  });

  test('an option opened earlier continues the stored open trade', async () => {
    mockApi({ orderPages: [[order(3, Date.parse('2025-01-08T15:00:00Z'), [option('SPY', 'PUT', 500, 'BUY_CLOSE', 1, 1.1)])]] });
    const context = emptyContext();
    context.existingOpenPositions = [{
      id: 'trade-9', symbol: 'SPY250117P00500000', side: 'short', quantity: 1, entryPrice: 3.25,
      entryTime: '2025-01-02T15:00:00.000Z', tradeDate: '2025-01-02', commission: 0,
      executions: [{ action: 'sell', quantity: 1, price: 3.25, datetime: '2025-01-02T15:00:00.000Z' }],
      instrumentType: 'option', strikePrice: 500, expirationDate: '2025-01-17', optionType: 'put', accountIdentifier: '****4290'
    }];

    const { trades } = await runSync(context);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ existingTradeId: 'trade-9', side: 'short' });
    expect(trades[0].executions).toHaveLength(2);
  });

  test('an option stored under its underlying symbol never swallows a stock fill on that underlying', async () => {
    // Another importer stored an AAPL call with symbol 'AAPL'; both positions
    // have no account, so a single-account sync seeds both.
    mockApi({ orderPages: [[order(5, Date.parse('2025-01-08T15:00:00Z'), [equity('AAPL', 'SELL', 100, 155)])]] });
    const context = emptyContext();
    context.existingOpenPositions = [
      {
        id: 'stock-1', symbol: 'AAPL', side: 'long', quantity: 100, entryPrice: 150,
        entryTime: '2025-01-02T15:00:00.000Z', tradeDate: '2025-01-02', commission: 0,
        executions: [{ action: 'buy', quantity: 100, price: 150, datetime: '2025-01-02T15:00:00.000Z' }],
        instrumentType: 'stock', accountIdentifier: null
      },
      {
        id: 'option-1', symbol: 'AAPL', side: 'long', quantity: 1, entryPrice: 2.5,
        entryTime: '2025-01-03T15:00:00.000Z', tradeDate: '2025-01-03', commission: 0,
        executions: [{ action: 'buy', quantity: 1, price: 2.5, datetime: '2025-01-03T15:00:00.000Z' }],
        instrumentType: 'option', strikePrice: 150, expirationDate: '2025-01-17', optionType: 'call', accountIdentifier: null
      }
    ];
    const { trades } = await runSync(context);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ existingTradeId: 'stock-1', symbol: 'AAPL', exitPrice: 155 });
  });

  test('an option stored under its underlying symbol still continues from its contract fields', async () => {
    mockApi({ orderPages: [[order(6, Date.parse('2025-01-08T15:00:00Z'), [option('AAPL', 'CALL', 150, 'SELL_CLOSE', 1, 3)])]] });
    const context = emptyContext();
    context.existingOpenPositions = [{
      id: 'option-1', symbol: 'AAPL', side: 'long', quantity: 1, entryPrice: 2.5,
      entryTime: '2025-01-03T15:00:00.000Z', tradeDate: '2025-01-03', commission: 0,
      executions: [{ action: 'buy', quantity: 1, price: 2.5, datetime: '2025-01-03T15:00:00.000Z' }],
      instrumentType: 'option', strikePrice: '150.0000', expirationDate: '2025-01-17', optionType: 'call', accountIdentifier: '****4290'
    }];
    const { trades } = await runSync(context);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ existingTradeId: 'option-1', exitPrice: 3 });

    // Next sync re-reads the same window. The row is closed now and still
    // stored as 'AAPL'; getExistingContext keys its fills by the composite
    // option key, which must reach the parser's OCC lookup.
    mockApi({ orderPages: [[order(6, Date.parse('2025-01-08T15:00:00Z'), [option('AAPL', 'CALL', 150, 'SELL_CLOSE', 1, 3)])]] });
    const next = emptyContext();
    next.existingExecutions = { 'AAPL_150_2025-01-17_call': trades[0].executions };
    const again = await runSync(next);
    expect(again.trades).toHaveLength(0);
  });

  test('a failed API call never surfaces the signed OAuth header', async () => {
    const util = require('util');
    mockApi();
    const original = axios.get.getMockImplementation();
    axios.get.mockImplementation(async (url, config) => {
      if (url.endsWith('/orders')) {
        throw Object.assign(new Error('Request failed with status code 404'), {
          response: { status: 404 }, config: { headers: config.headers }
        });
      }
      return original(url, config);
    });
    const error = await runSync().catch(err => err);
    expect(error.status).toBe(404);
    expect(error.config).toBeUndefined();
    expect(util.inspect(error, { depth: 10 })).not.toMatch(/oauth_token|consumer-key|access-secret/);
  });

  test('a failed session renewal never surfaces the signed OAuth header', async () => {
    const util = require('util');
    mockApi();
    axios.get.mockImplementation(async (url, config) => {
      throw Object.assign(new Error('Request failed with status code 503'), {
        response: { status: 503 }, config: { headers: config.headers }
      });
    });
    const error = await runSync().catch(err => err);
    expect(error.transient).toBe(true);
    expect(util.inspect(error, { depth: 10 })).not.toMatch(/oauth_token|consumer-key/);
  });

  describe('date window', () => {
    afterEach(() => jest.useRealTimers());
    const sync = options => {
      ibkrService.getExistingContext.mockResolvedValue(emptyContext());
      ibkrService.importTrades.mockImplementation(async (userId, trades) => ({ imported: trades.length, trades }));
      return etrade.syncTrades({ id: 'conn-1', userId: 'user-1', brokerType: 'etrade', apiCredentials: freshCredentials() }, options);
    };

    test('"today" is the US Eastern date, not the UTC one', async () => {
      // 01:30 UTC on June 11 is 21:30 on June 10 in New York.
      jest.useFakeTimers({ now: new Date('2025-06-11T01:30:00Z'), doNotFake: ['setTimeout', 'nextTick', 'setImmediate'] });
      mockApi();
      await sync({});
      const orders = axios.get.mock.calls.find(([url]) => url.endsWith('/orders'));
      expect(orders[1].params.toDate).toBe('06102025');
      expect(orders[1].params.fromDate).toBe('06112023');
    });

    test('an end date older than the history floor fetches nothing instead of sending fromDate > toDate', async () => {
      jest.useFakeTimers({ now: new Date('2025-06-11T15:00:00Z'), doNotFake: ['setTimeout', 'nextTick', 'setImmediate'] });
      mockApi();
      const result = await sync({ startDate: '2020-01-01', endDate: '2021-01-31' });
      expect(axios.get.mock.calls.some(([url]) => url.endsWith('/orders'))).toBe(false);
      expect(result.trades).toEqual([]);
    });

    test('an end date in the future is clamped to today', async () => {
      jest.useFakeTimers({ now: new Date('2025-06-11T15:00:00Z'), doNotFake: ['setTimeout', 'nextTick', 'setImmediate'] });
      mockApi();
      await sync({ endDate: '2025-07-01' });
      const orders = axios.get.mock.calls.find(([url]) => url.endsWith('/orders'));
      expect(orders[1].params.toDate).toBe('06112025');
    });
  });

  test('non-equity, non-option products are skipped', async () => {
    mockApi({ orderPages: [[order(4, Date.parse('2025-01-02T15:00:00Z'), [{ orderAction: 'BUY', filledQuantity: 5, averageExecutionPrice: 10, Product: { symbol: 'VFIAX', securityType: 'MF' } }])]] });
    const { trades } = await runSync();
    expect(trades).toHaveLength(0);
  });
});
