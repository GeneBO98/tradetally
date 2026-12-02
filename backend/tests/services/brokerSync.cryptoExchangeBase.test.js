jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({ updateSyncLog: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn().mockResolvedValue('UTC') }));
jest.mock('../../src/services/achievementService', () => ({ checkAndAwardAchievements: jest.fn().mockResolvedValue() }));

const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const { CryptoExchangeBase, buildPositionCycles, settlementCurrency, normalizeAsset } = require('../../src/services/brokerSync/cryptoExchangeBase');

const fill = (overrides) => ({
  marketKey: 'BTC-USD', symbol: 'BTC', currency: 'USD', allowShort: false, fees: 0, orderId: null, ...overrides
});

class FakeExchange extends CryptoExchangeBase {
  constructor(fills) {
    super({ brokerType: 'fakex', displayName: 'Fake', logPrefix: 'FAKE' });
    this.fills = fills;
  }
  async fetchFills() { return { fills: this.fills, warnings: [] }; }
}

const connection = { id: 'conn', userId: 'user', apiCredentials: { key: 'x' } };

function engine(tradeData) {
  return computeTradePnl({ side: tradeData.side, instrumentType: 'crypto', executions: tradeData.executionData }).aggregate;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockResolvedValue({ rows: [] });
});

describe('currency and asset helpers', () => {
  test('maps stablecoins to USD, keeps fiat, rejects crypto quotes', () => {
    expect(settlementCurrency('USDC')).toBe('USD');
    expect(settlementCurrency('usdt')).toBe('USD');
    expect(settlementCurrency('EUR')).toBe('EUR');
    expect(settlementCurrency('XBT')).toBeNull();
    expect(normalizeAsset('XBT')).toBe('BTC');
    expect(normalizeAsset('xdg')).toBe('DOGE');
  });
});

describe('buildPositionCycles', () => {
  test('scale-out of one entry stays one cycle with each fill once', () => {
    const { cycles } = buildPositionCycles([
      fill({ action: 'buy', quantity: 1, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'b1', fees: 0.5 }),
      fill({ action: 'sell', quantity: 0.4, price: 110, time: '2026-10-01T11:00:00Z', executionId: 's1', fees: 0.2 }),
      fill({ action: 'sell', quantity: 0.6, price: 120, time: '2026-10-02T11:00:00Z', executionId: 's2', fees: 0.3 })
    ]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].fills.map(f => f.executionId)).toEqual(['b1', 's1', 's2']);
    expect(cycles[0].closedAt).toBe('2026-10-02T11:00:00Z');
  });

  test('spot sells with nothing to close are dropped, never shorted', () => {
    const { cycles, stats } = buildPositionCycles([
      fill({ action: 'sell', quantity: 2, price: 100, time: '2026-10-01T10:00:00Z', executionId: 's0' }),
      fill({ action: 'buy', quantity: 1, price: 100, time: '2026-10-02T10:00:00Z', executionId: 'b1' }),
      fill({ action: 'sell', quantity: 1.5, price: 110, time: '2026-10-03T10:00:00Z', executionId: 's1', fees: 1.5 })
    ]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].side).toBe('long');
    const exit = cycles[0].fills[1];
    expect(exit.quantity).toBe(1);
    expect(exit.fees).toBeCloseTo(1);
    expect(exit.executionId).toBe('s1:close');
    expect(stats.unmatchedSellFills).toBe(2);
  });

  test('a fill that crosses zero is split when shorts are allowed', () => {
    const { cycles } = buildPositionCycles([
      fill({ allowShort: true, action: 'buy', quantity: 1, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'a' }),
      fill({ allowShort: true, action: 'sell', quantity: 3, price: 90, time: '2026-10-01T11:00:00Z', executionId: 'b', fees: 3 })
    ]);
    expect(cycles.map(c => [c.side, c.closedAt])).toEqual([['long', '2026-10-01T11:00:00Z'], ['short', null]]);
    expect(cycles[1].fills[0]).toEqual(expect.objectContaining({ executionId: 'b:open', quantity: 2, fees: 2 }));
  });

  test('positions opened before the visible history are skipped until flat', () => {
    const { cycles, stats } = buildPositionCycles([
      fill({ allowShort: true, startPosition: 2, action: 'sell', quantity: 1, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'x1' }),
      fill({ allowShort: true, startPosition: 1, action: 'sell', quantity: 3, price: 100, time: '2026-10-01T11:00:00Z', executionId: 'x2' })
    ]);
    expect(stats.orphanFills).toBe(2);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toEqual(expect.objectContaining({ side: 'short' }));
    expect(cycles[0].fills[0]).toEqual(expect.objectContaining({ executionId: 'x2:open', quantity: 2 }));
  });

  test('markets never net against each other', () => {
    const { cycles } = buildPositionCycles([
      fill({ action: 'buy', quantity: 1, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'u' }),
      fill({ marketKey: 'BTC-EUR', currency: 'EUR', action: 'sell', quantity: 1, price: 95, time: '2026-10-01T11:00:00Z', executionId: 'e' })
    ]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].closedAt).toBeNull();
  });
});

describe('syncTrades import', () => {
  const scaleOut = [
    fill({ action: 'buy', quantity: 0.6, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'b1', orderId: 'o1', fees: 0.6 }),
    fill({ action: 'buy', quantity: 0.4, price: 105, time: '2026-10-01T10:05:00Z', executionId: 'b2', orderId: 'o1', fees: 0.4 }),
    fill({ action: 'sell', quantity: 0.5, price: 110, time: '2026-10-01T12:00:00Z', executionId: 's1', orderId: 'o2', fees: 0.55 }),
    fill({ action: 'sell', quantity: 0.5, price: 120, time: '2026-10-01T13:00:00Z', executionId: 's2', orderId: 'o3', fees: 0.6 })
  ];

  test('creates one closed crypto trade whose engine P&L matches the fills', async () => {
    const result = await new FakeExchange(scaleOut).syncTrades(connection, {});
    expect(result).toEqual(expect.objectContaining({ imported: 1, duplicates: 0, failed: 0 }));
    const [, data] = Trade.create.mock.calls[0];
    expect(data).toEqual(expect.objectContaining({
      symbol: 'BTC', side: 'long', instrumentType: 'crypto', broker: 'fakex', originalCurrency: 'USD',
      broker_trade_id: 'fakex:b1', brokerConnectionId: 'conn', quantity: 1
    }));
    const aggregate = engine(data);
    // (0.5*110 + 0.5*120) - (0.6*100 + 0.4*105) - fees 2.15
    expect(aggregate.quantity).toBeCloseTo(1, 10);
    expect(aggregate.is_fully_closed).toBe(true);
    expect(aggregate.fees).toBeCloseTo(2.15, 10);
    expect(aggregate.pnl).toBeCloseTo(115 - 102 - 2.15, 8);
  });

  const storedAs = (id, tradeData) => {
    const head = tradeData.executionData[0];
    db.query.mockImplementation(async sql => (/broker_trade_id IS NOT NULL/.test(sql)
      ? { rows: [{ id, broker_trade_id: tradeData.broker_trade_id, fingerprint: head.sync_fingerprint, fill_ids: head.sync_fill_ids }] }
      : { rows: [] }));
  };

  test('an open trade is updated in place when it closes on a later sync', async () => {
    await new FakeExchange(scaleOut.slice(0, 3)).syncTrades(connection, {});
    const opened = Trade.create.mock.calls[0][1];
    expect(engine(opened).is_fully_closed).toBe(false);
    expect(opened.executionData[0].sync_fill_ids).toEqual(['b1', 'b2', 's1']);

    storedAs('trade-1', opened);
    const result = await new FakeExchange(scaleOut).syncTrades(connection, {});
    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(Trade.update).toHaveBeenCalledWith('trade-1', 'user', { executions: expect.any(Array) }, expect.objectContaining({ skipApiCalls: true }));
    const closed = Trade.update.mock.calls[0][2].executions;
    expect(engine({ side: 'long', executionData: closed }).is_fully_closed).toBe(true);
    expect(result).toEqual(expect.objectContaining({ updated: 1, imported: 1 }));

    // Same fills again: duplicate, nothing written.
    storedAs('trade-1', { broker_trade_id: 'fakex:b1', executionData: closed });
    const again = await new FakeExchange(scaleOut).syncTrades(connection, {});
    expect(again).toEqual(expect.objectContaining({ imported: 0, duplicates: 1 }));
    expect(Trade.update).toHaveBeenCalledTimes(1);
  });

  test('an end date before the close never truncates a stored closed trade', async () => {
    await new FakeExchange(scaleOut).syncTrades(connection, {});
    const full = Trade.create.mock.calls[0][1];
    storedAs('trade-1', full);
    const exchange = new FakeExchange(scaleOut);
    const fetch = jest.spyOn(exchange, 'fetchFills');
    // The cycle closes 2026-10-01 13:00; an end date of 09-30 excludes it whole.
    const result = await exchange.syncTrades(connection, { endDate: '2026-09-30' });
    expect(fetch).toHaveBeenCalledWith(connection, { startDate: undefined });
    expect(Trade.update).not.toHaveBeenCalled();
    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBe(1);

    // A truncated fetch (fills missing) is refused rather than shrinking the row.
    const truncated = new FakeExchange(scaleOut.slice(0, 3));
    const outcome = await truncated.syncTrades(connection, {});
    expect(Trade.update).not.toHaveBeenCalled();
    expect(outcome.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/left unchanged/)]));
  });

  test('a later sync start that re-cuts a cycle does not create a second trade', async () => {
    await new FakeExchange(scaleOut).syncTrades(connection, {});
    storedAs('trade-1', Trade.create.mock.calls[0][1]);
    // Only b2 onward is visible: a new first fill id, same underlying fills.
    const recut = [scaleOut[1], { ...scaleOut[2], quantity: 0.4 }];
    const result = await new FakeExchange(recut).syncTrades(connection, { startDate: '2026-10-01' });
    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ imported: 0 }));
  });

  test('import limit caps creates only', async () => {
    const fills = [
      fill({ action: 'buy', quantity: 1, price: 1, time: '2026-10-01T10:00:00Z', executionId: 'a1' }),
      fill({ action: 'sell', quantity: 1, price: 2, time: '2026-10-01T11:00:00Z', executionId: 'a2' }),
      fill({ action: 'buy', quantity: 1, price: 1, time: '2026-10-02T10:00:00Z', executionId: 'c1' }),
      fill({ action: 'sell', quantity: 1, price: 2, time: '2026-10-02T11:00:00Z', executionId: 'c2' })
    ];
    const result = await new FakeExchange(fills).syncTrades(connection, { importLimit: 1 });
    expect(result).toEqual(expect.objectContaining({ imported: 1, importLimitReached: true, importLimitSkipped: 1 }));
  });

  test('applies the date window to whole cycles', async () => {
    const result = await new FakeExchange(scaleOut).syncTrades(connection, { startDate: '2026-10-05' });
    expect(result).toEqual(expect.objectContaining({ imported: 0, skipped: 1 }));
    expect(Trade.create).not.toHaveBeenCalled();
  });

  test('a transient write error aborts the sync instead of being counted', async () => {
    const error = new Error('db down');
    error.transient = true;
    Trade.create.mockRejectedValueOnce(error);
    await expect(new FakeExchange(scaleOut).syncTrades(connection, {})).rejects.toThrow('db down');
  });
});

describe('stored identity is scoped to the connection', () => {
  // Two connections of one exchange can report the same fill id (both sides
  // of a self-match between a master account and its sub-account share a
  // Hyperliquid tid). The emulated query honours the connection filter the
  // service sends; without one it returns every synced row for the broker.
  function storeRows(rows) {
    db.query.mockImplementation(async (sql, params = []) => {
      if (!/broker_trade_id IS NOT NULL/.test(sql)) return { rows: [] };
      const scoped = /broker_connection_id = \$3/.test(sql);
      return {
        rows: rows
          .filter(row => row.user_id === params[0] && row.broker === params[1])
          .filter(row => !scoped || row.broker_connection_id === params[2] || row.broker_connection_id == null)
          .map(({ id, broker_trade_id, fingerprint, fill_ids }) => ({ id, broker_trade_id, fingerprint, fill_ids }))
      };
    });
  }
  const roundTrip = [
    fill({ action: 'buy', quantity: 1, price: 100, time: '2026-10-01T10:00:00Z', executionId: 'shared-1' }),
    fill({ action: 'sell', quantity: 1, price: 110, time: '2026-10-01T11:00:00Z', executionId: 'shared-2' })
  ];

  test('a fill id another live connection owns does not block or overwrite this connection', async () => {
    storeRows([{ id: 'other-trade', user_id: 'user', broker: 'fakex', broker_connection_id: 'conn-other',
      broker_trade_id: 'fakex:shared-1', fingerprint: 'different', fill_ids: ['shared-1'] }]);
    const result = await new FakeExchange(roundTrip).syncTrades(connection, {});
    expect(db.query.mock.calls.find(([sql]) => /sync_fingerprint/.test(sql))[1]).toEqual(['user', 'fakex', 'conn']);
    expect(Trade.update).not.toHaveBeenCalled();
    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ imported: 1, updated: 0 }));
  });

  test('rows left by a deleted connection (broker_connection_id NULL) still count after reconnecting', async () => {
    await new FakeExchange(roundTrip).syncTrades(connection, {});
    const head = Trade.create.mock.calls[0][1].executionData[0];
    Trade.create.mockClear();
    storeRows([{ id: 'kept', user_id: 'user', broker: 'fakex', broker_connection_id: null,
      broker_trade_id: 'fakex:shared-1', fingerprint: head.sync_fingerprint, fill_ids: head.sync_fill_ids }]);
    const result = await new FakeExchange(roundTrip).syncTrades({ ...connection, id: 'conn-new' }, {});
    expect(Trade.create).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ duplicates: 1 }));
  });
});

describe('getUnsyncedTrades date range', () => {
  const { getUnsyncedTrades } = require('../../src/services/brokerSync/positionCycles');

  test('covers the last fill of an open cycle and accepts Date exit times', async () => {
    await getUnsyncedTrades('user', [
      { tradeDate: '2026-10-01', exitTime: null, lastFillTime: '2026-12-15T10:00:00Z' },
      { tradeDate: '2026-10-03', exitTime: new Date('2026-10-04T10:00:00Z'), lastFillTime: new Date('2026-10-04T10:00:00Z') }
    ]);
    expect(db.query.mock.calls[0][1]).toEqual(['user', '2026-10-01', '2026-12-15']);
  });
});

describe('stored trades are fed back into the cycles', () => {
  // A minimal trades table: the stored-row seed query and the identity query.
  let rows;
  beforeEach(() => {
    rows = [];
    db.query.mockImplementation(async (sql, params = []) => {
      if (/sync_fingerprint/.test(sql)) {
        return { rows: rows.filter(row => row.broker_trade_id).map(row => ({
          id: row.id, broker_trade_id: row.broker_trade_id,
          fingerprint: row.executions[0].sync_fingerprint, fill_ids: row.executions[0].sync_fill_ids,
          fill_legs: row.executions[0].sync_fill_legs
        })) };
      }
      if (/exit_time IS NULL/.test(sql)) {
        const since = params[3] ? Date.parse(`${params[3]}T00:00:00Z`) - 86400000 : null;
        return { rows: rows.filter(row => row.exit_time == null
          || (since != null && row.broker_trade_id && Date.parse(row.exit_time) >= since)) };
      }
      return { rows: [] };
    });
    Trade.create.mockImplementation(async (userId, data) => {
      const row = { id: `row-${rows.length + 1}`, symbol: data.symbol, side: data.side, account_identifier: data.accountIdentifier,
        instrument_type: 'crypto', broker_trade_id: data.broker_trade_id, original_currency: data.originalCurrency,
        exit_time: data.exitTime, executions: data.executionData };
      rows.push(row);
      return row;
    });
  });

  const margin = overrides => fill({ marketKey: 'margin:BTC-USD', allowShort: true, ...overrides });

  test('a later window that only sees the close updates the stored open trade, never a phantom short', async () => {
    await new FakeExchange([margin({ action: 'buy', quantity: 1, price: 60000, time: '2026-10-05T10:00:00Z', executionId: 'b1' })])
      .syncTrades(connection, {});
    expect(Trade.create).toHaveBeenCalledTimes(1);

    const result = await new FakeExchange([margin({ action: 'sell', quantity: 1, price: 62000, time: '2026-10-12T10:00:00Z', executionId: 's1' })])
      .syncTrades(connection, { startDate: '2026-10-06' });

    expect(Trade.create).toHaveBeenCalledTimes(1);
    expect(Trade.update).toHaveBeenCalledWith('row-1', 'user', { executions: expect.any(Array) }, expect.anything());
    const executions = Trade.update.mock.calls[0][2].executions;
    expect(executions.map(e => [e.action, e.execution_id])).toEqual([['buy', 'b1'], ['sell', 's1']]);
    expect(engine({ side: 'long', executionData: executions }).pnl).toBeCloseTo(2000, 8);
    expect(result).toEqual(expect.objectContaining({ updated: 1 }));
  });

  test('an orphaned open trade of another wallet is never continued by this connection', async () => {
    class WalletExchange extends FakeExchange {
      accountIdentifier(conn) { return `wallet:${conn.id}`; }
    }
    // Wallet A's open long stays behind (broker_connection_id NULL) after A is
    // removed; wallet B then sells the same market.
    await new WalletExchange([fill({ action: 'buy', quantity: 1, price: 60000, time: '2026-10-05T10:00:00Z', executionId: 'a1' })])
      .syncTrades({ ...connection, id: 'wallet-a' }, {});
    const result = await new WalletExchange([fill({ action: 'sell', quantity: 1, price: 62000, time: '2026-10-12T10:00:00Z', executionId: 'b9' })])
      .syncTrades({ ...connection, id: 'wallet-b' }, { startDate: '2026-10-06' });
    expect(Trade.update).not.toHaveBeenCalled();
    expect(result.warnings.join(' ')).toMatch(/no matching buy/);
  });

  test('a cycle synced in two windows is stored exactly as one full-window sync stores it', async () => {
    Trade.update.mockImplementation(async (id, userId, data) => {
      const row = rows.find(r => r.id === id);
      row.executions = data.executions;
      row.exit_time = data.executions[data.executions.length - 1].datetime;
      return row;
    });
    // Offset times that toIso would rewrite.
    const b1 = margin({ action: 'buy', quantity: 1, price: 60000, time: '2026-10-05T12:00:00+02:00', executionId: 'b1', extra: { coin: 'BTC' } });
    const s1 = margin({ action: 'sell', quantity: 1, price: 62000, time: '2026-10-12T12:00:00+02:00', executionId: 's1', extra: { coin: 'BTC' } });

    await new FakeExchange([{ ...b1 }, { ...s1 }]).syncTrades(connection, {});
    const fullWindow = Trade.create.mock.calls[0][1].executionData;
    rows = [];
    Trade.create.mockClear();

    await new FakeExchange([{ ...b1 }]).syncTrades(connection, {});
    await new FakeExchange([{ ...s1 }]).syncTrades(connection, { startDate: '2026-10-06' });
    const twoWindows = Trade.update.mock.calls[0][2].executions;
    expect(twoWindows).toEqual(fullWindow);

    const again = await new FakeExchange([{ ...b1 }, { ...s1 }]).syncTrades(connection, {});
    expect(again).toEqual(expect.objectContaining({ duplicates: 1, updated: 0, imported: 0 }));
  });

  test('a spot close outside the stored trade\'s window is matched to it instead of dropped', async () => {
    await new FakeExchange([fill({ action: 'buy', quantity: 0.5, price: 3000, time: '2026-10-05T10:00:00Z', executionId: 'e1', extra: { coin: 'ETH/USD' } })])
      .syncTrades(connection, {});
    const result = await new FakeExchange([fill({ action: 'sell', quantity: 0.5, price: 3100, time: '2026-10-12T10:00:00Z', executionId: 'e2' })])
      .syncTrades(connection, { startDate: '2026-10-06' });
    expect(result.warnings.join(' ')).not.toMatch(/no matching buy/);
    const executions = Trade.update.mock.calls[0][2].executions;
    expect(executions[0]).toEqual(expect.objectContaining({ execution_id: 'e1', coin: 'ETH/USD' }));
  });
});
