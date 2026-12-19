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
const hyperliquid = require('../../src/services/brokerSync/hyperliquidService');

const ADDRESS = '0xAbCdEf0123456789abcdef0123456789ABCDEF01';
const connection = { id: 'conn', userId: 'user', apiCredentials: { address: ADDRESS.toLowerCase() } };
const T0 = Date.parse('2026-10-01T10:00:00Z');

let tid = 1;
const hlFill = overrides => ({
  coin: 'BTC', px: '60000', sz: '0.1', side: 'B', time: T0, startPosition: '0', dir: 'Open Long',
  closedPnl: '0.0', hash: '0x1', oid: 1, crossed: true, fee: '2.7', feeToken: 'USDC', tid: tid++, ...overrides
});
const created = () => Trade.create.mock.calls.map(call => call[1]);
const aggregateOf = trade => computeTradePnl({ side: trade.side, executions: trade.executionData }).aggregate;

function respondWith(pages, spotMeta) {
  axios.post.mockImplementation(async (url, body) => {
    if (body.type === 'spotMeta') return { data: spotMeta };
    if (body.type === 'userFillsByTime') {
      const page = pages.find(candidate => candidate.startTime === body.startTime);
      return { data: page ? page.fills : [] };
    }
    throw new Error(`unexpected ${body.type}`);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  hyperliquid.resetStateForTests();
  db.query.mockResolvedValue({ rows: [] });
  jest.spyOn(hyperliquid, 'sleep').mockResolvedValue();
});

describe('validateCredentials', () => {
  test('rejects malformed addresses without a request', async () => {
    expect((await hyperliquid.validateCredentials({ address: '0x123' })).valid).toBe(false);
    expect((await hyperliquid.validateCredentials({ address: 'zz'.repeat(21) })).valid).toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('accepts a user address and stores it normalised', async () => {
    axios.post.mockResolvedValue({ data: { role: 'user' } });
    const result = await hyperliquid.validateCredentials({ address: ADDRESS });
    expect(result).toEqual(expect.objectContaining({ valid: true, accountId: ADDRESS.toLowerCase(), credentials: { address: ADDRESS.toLowerCase() } }));
    expect(axios.post).toHaveBeenCalledWith('https://api.hyperliquid.xyz/info', { type: 'userRole', user: ADDRESS.toLowerCase() }, expect.objectContaining({ maxRedirects: 0 }));
  });

  test('explains agent wallets and unknown addresses', async () => {
    axios.post.mockResolvedValueOnce({ data: { role: 'agent', data: { user: '0x1' } } });
    expect((await hyperliquid.validateCredentials({ address: ADDRESS })).message).toMatch(/agent/);
    axios.post.mockResolvedValueOnce({ data: { role: 'missing' } });
    expect((await hyperliquid.validateCredentials({ address: ADDRESS })).message).toMatch(/no account/);
  });

  test('reports transient failures after retrying', async () => {
    axios.post.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 502 } }));
    const result = await hyperliquid.validateCredentials({ address: ADDRESS });
    expect(result.valid).toBe(false);
    expect(axios.post).toHaveBeenCalledTimes(2);
  });
});

describe('perpetuals', () => {
  test('stored P&L equals Hyperliquid closedPnl minus fees, not FIFO', async () => {
    // HL realises against its own average entry (rounded), which differs from
    // FIFO on the partial close; the sum over the cycle is what HL reports.
    const fills = [
      hlFill({ px: '60000', sz: '0.1', time: T0, fee: '2.7' }),
      hlFill({ px: '61000', sz: '0.1', time: T0 + 60000, startPosition: '0.1', fee: '2.745' }),
      hlFill({ px: '62000', sz: '0.15', side: 'A', dir: 'Close Long', time: T0 + 120000, startPosition: '0.2', closedPnl: '224.9', fee: '4.185' }),
      hlFill({ px: '59000', sz: '0.05', side: 'A', dir: 'Close Long', time: T0 + 180000, startPosition: '0.05', closedPnl: '-75.2', fee: '1.3275' })
    ];
    respondWith([{ startTime: 0, fills }, { startTime: T0 + 180000, fills: [fills[3]] }]);
    const result = await hyperliquid.syncTrades(connection, {});
    expect(result.imported).toBe(1);
    const [trade] = created();
    expect(trade).toEqual(expect.objectContaining({ symbol: 'BTC', side: 'long', instrumentType: 'crypto', broker: 'hyperliquid', accountIdentifier: '0xabcd…ef01' }));
    const aggregate = aggregateOf(trade);
    const fees = 2.7 + 2.745 + 4.185 + 1.3275;
    expect(aggregate.is_fully_closed).toBe(true);
    expect(aggregate.quantity).toBeCloseTo(0.2, 12);
    expect(aggregate.fees).toBeCloseTo(fees, 10);
    expect(aggregate.pnl).toBeCloseTo(224.9 - 75.2 - fees, 8);
    expect(trade.executionData.map(leg => leg.broker_closed_pnl)).toEqual([224.9, -75.2]);
  });

  test('a flip closes the long and opens a short from the same fill', async () => {
    const fills = [
      hlFill({ px: '100', sz: '1', coin: 'SOL', fee: '0.05' }),
      hlFill({ px: '110', sz: '3', coin: 'SOL', side: 'A', dir: 'Long > Short', startPosition: '1', closedPnl: '10', fee: '0.3', time: T0 + 1000 })
    ];
    respondWith([{ startTime: 0, fills }]);
    await hyperliquid.syncTrades(connection, {});
    const [long, short] = created().sort((a, b) => a.side.localeCompare(b.side));
    expect(aggregateOf(long).pnl).toBeCloseTo(10 - 0.05 - 0.1, 10);
    expect(short.executionData).toEqual([expect.objectContaining({ quantity: 2, entry_price: 110, exit_price: null, fees: expect.closeTo(0.2, 10) })]);
    expect(aggregateOf(short).is_fully_closed).toBe(false);
  });

  test('positions opened before the available history are skipped with a warning', async () => {
    respondWith([{ startTime: 0, fills: [
      hlFill({ coin: 'ETH', side: 'A', dir: 'Close Long', startPosition: '2', sz: '2', closedPnl: '50' })
    ] }]);
    const result = await hyperliquid.syncTrades(connection, {});
    expect(Trade.create).not.toHaveBeenCalled();
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/opened before the available history/)]));
  });

  test('HIP-3 and k-prefixed coins keep their own names', () => {
    expect(hyperliquid.mapFill(hlFill({ coin: 'xyz:XYZ100' }), new Map()).symbol).toBe('XYZ:XYZ100');
    expect(hyperliquid.mapFill(hlFill({ coin: 'kPEPE' }), new Map())).toEqual(expect.objectContaining({ symbol: 'kPEPE', marketKey: 'perp:kPEPE' }));
  });
});

describe('pagination', () => {
  test('pages from the last time, de-duplicates on tid and stops when nothing is new', async () => {
    const a = hlFill({ coin: 'ETH', px: '2000', sz: '1', time: T0 });
    const b = hlFill({ coin: 'ETH', px: '2100', sz: '1', side: 'A', dir: 'Close Long', startPosition: '1', closedPnl: '100', time: T0 + 5000 });
    respondWith([
      { startTime: Date.parse('2026-09-01T00:00:00Z'), fills: [a, b] },
      { startTime: T0 + 5000, fills: [b] }
    ]);
    await hyperliquid.syncTrades(connection, { startDate: '2026-09-01' });
    const calls = axios.post.mock.calls.map(([, body]) => body);
    expect(calls.map(body => body.startTime)).toEqual([Date.parse('2026-09-01T00:00:00Z'), T0 + 5000]);
    expect(calls[0]).toEqual(expect.objectContaining({ type: 'userFillsByTime', user: ADDRESS.toLowerCase() }));
    expect(Trade.create).toHaveBeenCalledTimes(1);
  });

  test('keeps spot dust conversions that share tid 0 as separate fills', () => {
    const dust = overrides => hlFill({ coin: '@272', dir: 'Spot Dust Conversion', tid: 0, hash: '0x0', fee: '0', ...overrides });
    const ids = [dust({ oid: 1, time: T0 }), dust({ oid: 2, time: T0 + 1 })].map(hyperliquid.fillId);
    expect(new Set(ids).size).toBe(2);
    expect(hyperliquid.fillId(hlFill({ tid: 42 }))).toBe('42');
  });
});

describe('spot', () => {
  const spotMeta = {
    tokens: [{ name: 'USDC', index: 0 }, { name: 'HYPE', index: 150 }, { name: 'UBTC', index: 197 }, { name: 'PURR', index: 1 }],
    universe: [{ name: '@107', tokens: [150, 0], index: 107 }, { name: '@142', tokens: [197, 0], index: 142 }, { name: 'PURR/USDC', tokens: [1, 0], index: 0 }]
  };

  test('resolves @n coins, nets base-token buy fees out of the size, and closes the cycle', async () => {
    const fills = [
      hlFill({ coin: '@107', px: '40', sz: '10', dir: 'Buy', fee: '0.004', feeToken: 'HYPE', startPosition: '0' }),
      hlFill({ coin: '@107', px: '45', sz: '9.996', side: 'A', dir: 'Sell', fee: '0.17', feeToken: 'USDC', startPosition: '9.996', closedPnl: '49.98', time: T0 + 1000 }),
      hlFill({ coin: '@142', px: '60000', sz: '0.001', dir: 'Buy', fee: '0.0000001', feeToken: 'UBTC', time: T0 + 2000 })
    ];
    respondWith([{ startTime: 0, fills }], spotMeta);
    await hyperliquid.syncTrades(connection, {});
    const trades = created();
    const hype = trades.find(t => t.symbol === 'HYPE');
    expect(hype.executionData[0]).toEqual(expect.objectContaining({ quantity: 9.996, price: 40, fees: expect.closeTo(0.16, 10) }));
    const aggregate = aggregateOf(hype);
    expect(aggregate.is_fully_closed).toBe(true);
    // Paid 400 USDC for 9.996 HYPE, sold for 449.82 less 0.17 fee.
    expect(aggregate.pnl).toBeCloseTo(9.996 * 45 - 400 - 0.17, 8);
    expect(trades.find(t => t.symbol === 'BTC')).toEqual(expect.objectContaining({ exitPrice: null, originalCurrency: 'USD' }));
  });
});

describe('fetchRawFills paging past a saturated millisecond', () => {
  test('keeps paging after a full page stuck on one millisecond and warns', async () => {
    const busy = Array.from({ length: 500 }, (_, i) => hlFill({ time: T0, tid: 50000 + i, oid: 9 }));
    const later = [
      hlFill({ time: T0 + 60000, side: 'A', dir: 'Close Long', tid: 60001, oid: 10 }),
      hlFill({ time: T0 + 120000, tid: 60002, oid: 11 })
    ];
    const dayStart = Date.parse('2026-10-01T00:00:00Z');
    // startTime is inclusive, so the page at T0 repeats the same 500 fills.
    respondWith([
      { startTime: dayStart, fills: busy },
      { startTime: T0, fills: busy },
      { startTime: T0 + 1, fills: later },
      { startTime: T0 + 120000, fills: [later[1]] }
    ]);

    const { fills, stuck } = await hyperliquid.fetchRawFills(ADDRESS.toLowerCase(), { startDate: '2026-10-01' });
    expect(stuck).toBe(true);
    expect(fills.map(fill => fill.tid)).toEqual(expect.arrayContaining([60001, 60002]));
    expect(fills).toHaveLength(502);
  });
});

test('rounds the net spot fill once and normalizes perpetual sells', () => {
  const markets = new Map([['@107', { base: 'HYPE', quote: 'USDC', symbol: 'HYPE' }]]);
  const buy = hlFill({ coin: '@107', side: 'B', sz: '1.000000006', fee: '0.000000004', feeToken: 'HYPE' });
  expect(hyperliquid.mapFill(buy, markets).quantity).toBe(1);
  expect(hyperliquid.mapFill(hlFill({ side: 'A', sz: '1.000000006' }), markets).quantity).toBe(1.00000001);
});
