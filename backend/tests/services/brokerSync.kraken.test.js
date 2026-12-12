jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({ updateSyncLog: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn().mockResolvedValue() }));

const axios = require('axios');
const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const kraken = require('../../src/services/brokerSync/krakenService');

// Private key from Kraken's signing guide test vector.
const DOC_SECRET = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
const bundle = { api_key: 'public-key', api_secret: DOC_SECRET };
const connection = { id: 'conn', userId: 'user', apiCredentials: bundle };

const pairs = {
  error: [],
  result: {
    XXBTZUSD: { altname: 'XBTUSD', wsname: 'XBT/USD', base: 'XXBT', quote: 'ZUSD' },
    XETHZEUR: { altname: 'ETHEUR', wsname: 'ETH/EUR', base: 'XETH', quote: 'ZEUR' },
    XETHXXBT: { altname: 'ETHXBT', wsname: 'ETH/XBT', base: 'XETH', quote: 'XXBT' },
    SOLUSDT: { altname: 'SOLUSDT', wsname: 'SOL/USDT', base: 'SOL', quote: 'USDT' }
  }
};
const trade = overrides => ({
  ordertxid: 'O1', postxid: 'P1', pair: 'XXBTZUSD', time: 1790000000.1234, type: 'buy', ordertype: 'limit',
  price: '60000.0', cost: '600.0', fee: '1.56', vol: '0.01000000', margin: '0.00000', misc: '', trade_id: 1, maker: false,
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
  kraken.resetStateForTests();
  db.query.mockResolvedValue({ rows: [] });
  jest.spyOn(kraken, 'sleep').mockResolvedValue();
  axios.get.mockResolvedValue({ data: pairs });
});

test('signs requests exactly like Kraken\'s documented test vector', () => {
  const body = 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25';
  expect(kraken.sign('/0/private/AddOrder', body, '1616492376594', DOC_SECRET))
    .toBe('4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
});

test('maps wsname pairs to canonical assets', () => {
  expect(kraken.pairFromWsname('XBT/USD')).toEqual({ base: 'BTC', quote: 'USD' });
  expect(kraken.pairFromWsname('XDG/EUR')).toEqual({ base: 'DOGE', quote: 'EUR' });
  expect(kraken.pairFromWsname('NANO/USD')).toEqual({ base: 'XNO', quote: 'USD' });
  expect(kraken.pairFromWsname('bad')).toBeNull();
});

describe('validateCredentials', () => {
  test('accepts a key that can query trades, signing the exact body sent', async () => {
    axios.post.mockResolvedValue({ data: { error: [], result: { trades: {}, count: 0 } } });
    expect(await kraken.validateCredentials(bundle)).toEqual(expect.objectContaining({ valid: true }));
    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.kraken.com/0/private/TradesHistory');
    const nonce = new URLSearchParams(body).get('nonce');
    expect(config.headers['API-Key']).toBe('public-key');
    expect(config.headers['API-Sign']).toBe(kraken.sign('/0/private/TradesHistory', body, nonce, DOC_SECRET));
  });

  test('reports invalid keys and missing permission from HTTP 200 error arrays', async () => {
    axios.post.mockResolvedValueOnce({ data: { error: ['EAPI:Invalid key'] } });
    expect(await kraken.validateCredentials(bundle)).toEqual({ valid: false, message: expect.stringMatching(/rejected the API key/) });
    axios.post.mockResolvedValueOnce({ data: { error: ['EGeneral:Permission denied'] } });
    expect((await kraken.validateCredentials(bundle)).message).toMatch(/Query closed orders/);
  });

  test('reports rate limiting as transient', async () => {
    axios.post.mockResolvedValue({ data: { error: ['EAPI:Rate limit exceeded'] } });
    expect((await kraken.validateCredentials(bundle)).message).toMatch(/rate limiting/);
  });

  test('rejects a secret that is not base64 without calling Kraken', async () => {
    expect((await kraken.validateCredentials({ api_key: 'k', api_secret: 'not base64!' })).valid).toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });
});

test('nonces strictly increase and calls for one key are serialised', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  axios.post.mockImplementation(async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return { data: { error: [], result: { trades: {} } } };
  });
  await Promise.all([1, 2, 3, 4].map(() => kraken.validateCredentials(bundle)));
  expect(maxInFlight).toBe(1);
  const nonces = axios.post.mock.calls.map(([, body]) => Number(new URLSearchParams(body).get('nonce')));
  expect(nonces).toEqual([...nonces].sort((a, b) => a - b));
  expect(new Set(nonces).size).toBe(4);
});

test('paces history calls for the Starter tier counter', async () => {
  axios.post.mockResolvedValue({ data: { error: [], result: { trades: {} } } });
  for (let i = 0; i < 8; i++) await kraken.validateCredentials(bundle);
  // 8 calls x cost 2 = 16 > 15: the eighth call waits for decay.
  expect(kraken.sleep).toHaveBeenCalled();
});

test('retries a rate-limited page during sync', async () => {
  axios.post
    .mockResolvedValueOnce({ data: { error: ['EAPI:Rate limit exceeded'] } })
    .mockResolvedValueOnce({ data: { error: [], result: { trades: {}, cursor: {} } } });
  const result = await kraken.syncTrades(connection, {});
  expect(result.imported).toBe(0);
  expect(axios.post).toHaveBeenCalledTimes(2);
});

test('syncs cursor pages into canonical crypto trades', async () => {
  axios.post
    .mockResolvedValueOnce({ data: { error: [], result: { trades: {
      'T-SELL': trade({ type: 'sell', price: '62000.0', time: 1790003600, fee: '1.61', ordertxid: 'O2' }),
      'T-ETHBTC': trade({ pair: 'XETHXXBT', price: '0.05', vol: '1' })
    }, cursor: { next: 'cur-2' } } } })
    .mockResolvedValueOnce({ data: { error: [], result: { trades: {
      'T-BUY': trade({}),
      'T-EUR': trade({ pair: 'XETHZEUR', price: '2000', vol: '1', fee: '3.2', time: 1790000500 })
    }, cursor: {} } } });

  const result = await kraken.syncTrades(connection, {});
  const bodies = axios.post.mock.calls.map(([, body]) => new URLSearchParams(body));
  expect(bodies[0].get('with_cursor')).toBe('true');
  expect(bodies[0].get('limit')).toBe('100');
  expect(bodies[1].get('cursor')).toBe('cur-2');

  expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/ETH\/BTC/)]));
  expect(Trade.create).toHaveBeenCalledTimes(2);
  const [btc, eth] = Trade.create.mock.calls.map(call => call[1]).sort((a, b) => a.symbol.localeCompare(b.symbol));
  expect(btc).toEqual(expect.objectContaining({ symbol: 'BTC', side: 'long', originalCurrency: 'USD', instrumentType: 'crypto', broker_trade_id: 'kraken:T-BUY' }));
  const aggregate = computeTradePnl({ side: 'long', executions: btc.executionData }).aggregate;
  expect(aggregate.is_fully_closed).toBe(true);
  expect(aggregate.pnl).toBeCloseTo(0.01 * 2000 - 1.56 - 1.61, 8);
  expect(btc.executionData[0].datetime).toBe('2026-09-21T14:13:20.123Z');
  expect(eth).toEqual(expect.objectContaining({ symbol: 'ETH', originalCurrency: 'EUR', exitPrice: null }));
});

test('margin trades are their own market and may be short', async () => {
  axios.post.mockResolvedValueOnce({ data: { error: [], result: { trades: {
    'M-OPEN': trade({ type: 'sell', margin: '120.0', posstatus: 'closed', time: 1790000000 }),
    'M-CLOSE': trade({ type: 'buy', price: '59000.0', misc: 'closing', time: 1790001000 }),
    'S-BUY': trade({ time: 1790000100 })
  }, cursor: {} } } });
  await kraken.syncTrades(connection, {});
  const trades = Trade.create.mock.calls.map(call => call[1]);
  const short = trades.find(t => t.side === 'short');
  expect(short).toBeDefined();
  expect(computeTradePnl({ side: 'short', executions: short.executionData }).aggregate.pnl).toBeCloseTo(0.01 * 1000 - 3.12, 8);
  expect(trades.find(t => t.side === 'long').exitPrice).toBeNull();
});

describe('fetchTradePages paging end', () => {
  const page = (count, prefix, startTime = 1790000000) => Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`${prefix}-${i}`, trade({ time: startTime + i, ordertxid: `${prefix}-O${i}` })])
  );

  test('a full last page without cursor.next ends paging and never sends ofs with with_cursor', async () => {
    // Kraken omits cursor.next on the last page; ofs must be absent or 0
    // whenever with_cursor is true.
    axios.post.mockResolvedValueOnce({ data: { error: [], result: { trades: page(100, 'A'), count: 0 } } });
    const trades = await kraken.fetchTradePages(kraken.credentials(bundle), {});
    expect(trades.size).toBe(100);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  test('a server that ignores with_cursor is paged by ofs until a short page', async () => {
    // Assumed legacy behaviour (not observed live): no cursor, a non-zero
    // count, 50 trades a page.
    axios.post
      .mockResolvedValueOnce({ data: { error: [], result: { trades: page(50, 'A'), count: 120 } } })
      .mockResolvedValueOnce({ data: { error: [], result: { trades: page(50, 'B'), count: 7 } } })
      .mockResolvedValueOnce({ data: { error: [], result: { trades: page(20, 'C'), count: 7 } } });
    const trades = await kraken.fetchTradePages(kraken.credentials(bundle), {});
    expect(trades.size).toBe(120);
    const bodies = axios.post.mock.calls.map(([, body]) => new URLSearchParams(body));
    expect(bodies).toHaveLength(3);
    expect(bodies[1].get('ofs')).toBe('50');
    expect(bodies[2].get('ofs')).toBe('100');
    for (const body of bodies.slice(1)) expect(body.get('with_cursor')).toBeNull();
  });
});
