// In-memory stand-ins for the trades table, intake receipts and the app's
// create/add-fill controllers, so the grouping mockState machine runs end to end.
const mockState = { trades: [], receipts: new Map(), nextId: 1, queries: [] };

jest.mock('../../../src/config/database', () => {
  const lockClient = { query: jest.fn(async () => ({ rows: [] })), release: jest.fn() };
  return {
    query: jest.fn(async (sql, params) => {
      mockState.queries.push(sql);
      if (sql.includes('INSERT INTO trade_intake_receipts')) {
        const key = `${params[0]}|${params[1]}`;
        if (mockState.receipts.has(key)) return { rowCount: 0, rows: [] };
        mockState.receipts.set(key, { trade_id: null });
        return { rowCount: 1, rows: [{ key_hash: params[1] }] };
      }
      if (sql.includes('UPDATE trade_intake_receipts')) {
        if (mockState.failReceiptUpdates > 0) {
          mockState.failReceiptUpdates -= 1;
          throw new Error('connection reset');
        }
        mockState.receipts.get(`${params[0]}|${params[1]}`).trade_id = params[2];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('DELETE FROM trade_intake_receipts')) {
        mockState.receipts.delete(`${params[0]}|${params[1]}`);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM trades t')) {
        const linked = new Set([...mockState.receipts.values()].map(receipt => receipt.trade_id).filter(Boolean));
        const rows = mockState.trades
          .filter(trade => trade.user_id === params[0] && trade.symbol === params[1]
            && params[2].includes(trade.instrument_type) && (trade.account_identifier || '') === params[3]
            && trade.exit_time === null && linked.has(trade.id))
          .reverse();
        return { rowCount: rows.length, rows: rows.slice(0, 1) };
      }
      throw new Error(`unexpected query: ${sql}`);
    }),
    connect: jest.fn(async () => lockClient)
  };
});

const { addQuantity: mockAddQuantity } = require('../../../src/utils/tradeQuantity');

function mockTotals(trade) {
  const entryAction = trade.side === 'long' ? 'buy' : 'sell';
  const sum = action => trade.executions.filter(e => e.action === action).reduce((t, e) => mockAddQuantity(t, e.quantity), 0);
  return { entry: sum(entryAction), exit: sum(entryAction === 'buy' ? 'sell' : 'buy') };
}

jest.mock('../../../src/controllers/trade.controller', () => ({
  createTrade: jest.fn(async (req, res) => {
    if (mockState.failNextCreate) {
      mockState.failNextCreate = false;
      throw new Error('boom');
    }
    const trade = {
      id: `trade-${mockState.nextId++}`,
      user_id: req.user.id,
      symbol: req.body.symbol.toUpperCase(),
      side: req.body.side,
      instrument_type: req.body.instrumentType || 'stock',
      account_identifier: req.body.account_identifier || null,
      executions: (req.body.executions || []).map(e => ({ ...e })),
      exit_time: null
    };
    mockState.trades.push(trade);
    res.status(201).json({ trade });
  }),
  addFill: jest.fn(async (req, res) => {
    const trade = mockState.trades.find(t => t.id === req.params.id);
    const { entry, exit } = mockTotals(trade);
    const isEntry = (trade.side === 'long') === (req.body.action === 'buy');
    if (!isEntry && mockAddQuantity(exit, req.body.quantity) > entry) {
      return res.status(400).json({ error: 'Exit quantity would exceed entry quantity' });
    }
    trade.executions.push({ ...req.body });
    const after = mockTotals(trade);
    if (after.exit >= after.entry) trade.exit_time = req.body.datetime;
    res.status(200).json({ trade });
  })
}));

const tradeController = require('../../../src/controllers/trade.controller');
const db = require('../../../src/config/database');
const { normalizeDelivery } = require('../../../src/services/tradeIntake/payload');
const { processDelivery, remainingQuantity, fillFor } = require('../../../src/services/tradeIntake/processor');

const USER = 'user-1';
const deliver = body => processDelivery(USER, normalizeDelivery(body));
const fill = (action, quantity, price, minute, extra = {}) => ({
  symbol: 'AAPL', action, quantity, price, time: `2026-03-02T14:${String(minute).padStart(2, '0')}:00Z`, ...extra
});

beforeEach(() => {
  mockState.trades = [];
  mockState.receipts = new Map();
  mockState.nextId = 1;
  mockState.queries = [];
  mockState.failNextCreate = false;
  mockState.failReceiptUpdates = 0;
  jest.clearAllMocks();
});

describe('trade intake processor', () => {
  test('an entry and a later exit in separate deliveries form one closed trade', async () => {
    const opened = await deliver(fill('buy', 10, 100, 30));
    expect(opened).toMatchObject({ created: 1, updated: 0, failed: 0 });
    expect(tradeController.createTrade).toHaveBeenCalledTimes(1);
    expect(tradeController.createTrade.mock.calls[0][0].body).toMatchObject({
      symbol: 'AAPL', side: 'long', quantity: 10, broker: 'webhook',
      executions: [expect.objectContaining({ action: 'buy', quantity: 10, price: 100 })]
    });

    const scaled = await deliver(fill('buy', 5, 101, 31));
    expect(scaled.results[0]).toMatchObject({ status: 'updated', trade_id: 'trade-1' });

    const closed = await deliver(fill('sell', 15, 105, 40));
    expect(closed.results[0]).toMatchObject({ status: 'updated', trade_id: 'trade-1' });
    expect(mockState.trades).toHaveLength(1);
    expect(new Date(mockState.trades[0].exit_time).toISOString()).toBe('2026-03-02T14:40:00.000Z');

    // The next buy starts a new round trip.
    const next = await deliver(fill('buy', 1, 106, 45));
    expect(next.results[0]).toMatchObject({ status: 'created', trade_id: 'trade-2' });
  });

  test('an oversized opposite fill closes the position and opens the reverse', async () => {
    await deliver(fill('buy', 1, 100, 30));
    const result = await deliver(fill('sell', 3, 110, 35, { commission: 3 }));

    expect(result.results[0]).toMatchObject({ status: 'reversed', trade_id: 'trade-2', closed_trade_id: 'trade-1' });
    expect(tradeController.addFill.mock.calls[0][0].body).toMatchObject({ action: 'sell', quantity: 1, commission: 1 });
    expect(tradeController.createTrade.mock.calls[1][0].body).toMatchObject({
      side: 'short', quantity: 2, executions: [expect.objectContaining({ quantity: 2, commission: 2 })]
    });
    expect(mockState.trades[0].exit_time).not.toBeNull();
    expect(mockState.trades[1].exit_time).toBeNull();
  });

  test('a batch is grouped in time order regardless of array order', async () => {
    const result = await deliver([fill('sell', 2, 105, 40), fill('buy', 2, 100, 30)]);
    expect(result.results.map(r => r.status)).toEqual(['updated', 'created']);
    expect(mockState.trades).toHaveLength(1);
    expect(mockState.trades[0].side).toBe('long');
  });

  test('replayed items are reported as duplicates, not errors', async () => {
    const body = fill('buy', 1, 100, 30, { id: 'exec-1' });
    await deliver(body);
    const replay = await deliver(body);
    expect(replay).toMatchObject({ created: 0, duplicates: 1, failed: 0 });

    const inBatch = await deliver([fill('buy', 1, 100, 31, { id: 'exec-2' }), fill('buy', 1, 100, 31, { id: 'exec-2' })]);
    expect(inBatch).toMatchObject({ updated: 1, duplicates: 1 });
  });

  test('fills sharing a TradingView order id but not economics are both applied', async () => {
    const result = await deliver([
      fill('buy', 1, 100, 30, { orderId: 'Long' }),
      fill('sell', 1, 101, 31, { orderId: 'Long' })
    ]);
    expect(result).toMatchObject({ created: 1, updated: 1, duplicates: 0 });
  });

  test('a failed item releases its receipt so a retry can succeed', async () => {
    mockState.failNextCreate = true;
    const failed = await deliver(fill('buy', 1, 100, 30, { id: 'exec-9' }));
    expect(failed.results[0]).toMatchObject({ status: 'failed', error: 'The trade could not be saved' });
    expect(mockState.receipts.size).toBe(0);

    const retried = await deliver(fill('buy', 1, 100, 30, { id: 'exec-9' }));
    expect(retried.results[0].status).toBe('created');
  });

  test('a reversal whose new side fails keeps the close and its receipt', async () => {
    await deliver(fill('buy', 1, 100, 30));
    mockState.failNextCreate = true;
    const reversal = fill('sell', 3, 110, 35, { id: 'rev-1' });
    const result = await deliver(reversal);
    expect(result.results[0]).toMatchObject({ status: 'updated', trade_id: 'trade-1' });
    expect(result.results[0].error).toContain('could not be opened');
    expect(mockState.trades[0].exit_time).not.toBeNull();

    // A retry is a duplicate, not a full-size short.
    const retry = await deliver(reversal);
    expect(retry.results[0].status).toBe('duplicate');
    expect(mockState.trades).toHaveLength(1);
  });

  test('an exit with no open intake position is refused when TradingView says one existed', async () => {
    const result = await deliver(fill('sell', 1, 100, 30, { prevMarketPosition: 'long', marketPosition: 'flat' }));
    expect(result.results[0]).toMatchObject({ status: 'failed' });
    expect(result.results[0].error).toContain('No open long AAPL position');
    expect(tradeController.createTrade).not.toHaveBeenCalled();
  });

  test('only trades linked to intake receipts are looked up', async () => {
    await deliver(fill('buy', 1, 100, 30));
    const lookup = mockState.queries.find(sql => sql.includes('FROM trades t'));
    expect(lookup).toContain('trade_intake_receipts');
    expect(lookup).toContain('t.exit_time IS NULL');
  });

  test('fractional positions close exactly instead of leaving dust', async () => {
    await deliver([fill('buy', 0.1, 100, 30), fill('buy', 0.2, 100, 31)]);
    const result = await deliver(fill('sell', 0.3, 101, 40));
    expect(result.results[0].status).toBe('updated');
    expect(mockState.trades).toHaveLength(1);
    expect(mockState.trades[0].exit_time).not.toBeNull();
  });

  test('a dust-sized partial close stays partial', async () => {
    await deliver(fill('buy', 0.00000002, 100, 30, { symbol: 'BTCUSD', instrumentType: 'crypto' }));
    const result = await deliver(fill('sell', 0.00000001, 101, 31, { symbol: 'BTCUSD', instrumentType: 'crypto' }));
    expect(result.results[0]).toMatchObject({ status: 'updated', trade_id: 'trade-1' });
    expect(tradeController.addFill.mock.calls[0][0].body.quantity).toBe(0.00000001);
    expect(mockState.trades).toHaveLength(1);
    expect(mockState.trades[0].exit_time).toBeNull();
  });

  test('a split fill never carries more than its full costs', () => {
    // A close sized up to the open position (within tolerance) must not
    // inflate the sender's commission/fees.
    const item = { action: 'sell', quantity: 1, price: 10, time: '2026-03-02T14:30:00Z', commission: 100, fees: 50 };
    expect(fillFor(item, 1 + 1e-8)).toMatchObject({ commission: 100, fees: 50 });
  });

  test('a saved item whose receipt link fails once is still linked and reported as saved', async () => {
    mockState.failReceiptUpdates = 1;
    const result = await deliver(fill('buy', 1, 100, 30, { id: 'exec-link' }));
    expect(result.results[0]).toMatchObject({ status: 'created', trade_id: 'trade-1' });
    expect([...mockState.receipts.values()][0].trade_id).toBe('trade-1');
  });

  test('a saved item keeps its receipt when linking keeps failing, so a retry is a duplicate', async () => {
    mockState.failReceiptUpdates = 2;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const body = fill('buy', 1, 100, 30, { id: 'exec-unlinked' });
    const result = await deliver(body);
    expect(result).toMatchObject({ created: 1, failed: 0 });
    expect(mockState.receipts.size).toBe(1);

    const retry = await deliver(body);
    expect(retry.results[0].status).toBe('duplicate');
    expect(tradeController.createTrade).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  test('whole trades go through the create path with exit fields', async () => {
    const result = await deliver({
      type: 'trade', symbol: 'MSFT', side: 'short', quantity: 2, entryPrice: 400, exitPrice: 390,
      entryTime: '2026-03-02T14:30:00Z', exitTime: '2026-03-02T15:00:00Z', fees: 1, strategy: 'ORB'
    });
    expect(result.created).toBe(1);
    expect(tradeController.createTrade.mock.calls[0][0].body).toMatchObject({
      symbol: 'MSFT', side: 'short', exitPrice: 390, fees: 1, strategy: 'ORB'
    });
  });

  test('deliveries hold a per-user advisory lock and release it', async () => {
    await deliver(fill('buy', 1, 100, 30));
    const client = await db.connect();
    const calls = client.query.mock.calls.map(call => call[0]);
    expect(calls.some(sql => sql.includes('pg_advisory_lock'))).toBe(true);
    expect(calls.some(sql => sql.includes('pg_advisory_unlock'))).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  test('remainingQuantity satisfies the add-fill limit exactly', () => {
    const entry = 0.1 + 0.2;
    const q = remainingQuantity({ entry, exit: 0.1 });
    expect(0.1 + q).toBeLessThanOrEqual(entry);
    expect(0.1 + q).toBe(entry);
  });
});
