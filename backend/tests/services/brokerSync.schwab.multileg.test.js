/**
 * Schwab multi-leg option orders (vertical spreads) through sync:
 *  - every leg of a transaction is parsed, with the order's costs split
 *  - sibling transactions that repeat the same legs are read once
 *  - closes match lots stored by an earlier sync (seeding)
 *  - stored-position linking (attach / hand-closed / inherit)
 *  - deletion tombstones and the closed-vs-open-snapshot dedup rule
 */

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn(), update: jest.fn(), delete: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateSchwabTokens: jest.fn(),
  updateStatus: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ data: {}, del: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({
  rebuildUserGroupsSafe: jest.fn().mockResolvedValue()
}));
jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue()
}));

const schwabService = require('../../src/services/brokerSync/schwabService');
const { schwab_spread_close_cases } = require('../../../tests/fixtures/trading-calculation-contracts.json');
const Trade = require('../../src/models/Trade');
const db = require('../../src/config/database');

const ACCOUNT = '****1234';
const LONG_PUT = { symbol: 'CCL   270115P00022000', strike: 22 };
const SHORT_PUT = { symbol: 'CCL   270115P00020000', strike: 20 };

function optionItem(leg, { price, amount, positionEffect }) {
  return {
    instrument: {
      assetType: 'OPTION',
      symbol: leg.symbol,
      putCall: 'PUT',
      strikePrice: leg.strike,
      expirationDate: '2027-01-15',
      underlyingSymbol: 'CCL'
    },
    price,
    amount,
    cost: -(price * amount * 100),
    positionEffect
  };
}

function commission(cost) {
  return { instrument: { assetType: 'CURRENCY', symbol: 'USD' }, feeType: 'COMMISSION', cost: -cost };
}

function tradeTx({ orderId, activityId, time, items, netAmount }) {
  return {
    activityId,
    type: 'TRADE',
    orderId,
    time,
    tradeDate: time,
    netAmount,
    _accountIdentifier: ACCOUNT,
    transferItems: items
  };
}

// Bear put spread on CCL: long the 22 put, short the 20 put, two contracts.
const openTransactions = [
  tradeTx({
    orderId: 5001, activityId: 1, time: '2026-11-02T15:00:00Z', netAmount: -221.3,
    items: [optionItem(LONG_PUT, { price: 1.10, amount: 2, positionEffect: 'OPENING' }), commission(1.3)]
  }),
  tradeTx({
    orderId: 5001, activityId: 2, time: '2026-11-02T15:00:00Z', netAmount: 78.7,
    items: [optionItem(SHORT_PUT, { price: 0.40, amount: -2, positionEffect: 'OPENING' }), commission(1.3)]
  })
];

const closeLegs = () => [
  optionItem(LONG_PUT, { price: 0.35, amount: -2, positionEffect: 'CLOSING' }),
  optionItem(SHORT_PUT, { price: 0.07, amount: 2, positionEffect: 'CLOSING' })
];

// Schwab's shape that corrupted the close: one transaction per leg, each
// listing both legs of the order.
const repeatedCloseTransactions = [
  tradeTx({
    orderId: 6001, activityId: 3, time: '2026-12-01T16:00:00Z', netAmount: 68.7,
    items: [...closeLegs(), commission(1.3)]
  }),
  tradeTx({
    orderId: 6001, activityId: 4, time: '2026-12-01T16:00:00Z', netAmount: -15.3,
    items: [...closeLegs(), commission(1.3)]
  })
];

function byStrike(trades, strike) {
  return trades.filter(trade => Number(trade.strikePrice) === strike);
}

describe('Schwab multi-leg transaction parsing', () => {
  test('a transaction listing both legs yields both legs with their own action and price', () => {
    const legs = schwabService.parseTransactionLegs(tradeTx({
      orderId: 7001, activityId: 9, time: '2026-12-01T16:00:00Z', netAmount: 53.4,
      items: [...closeLegs(), commission(2.6)]
    }));

    expect(legs).toHaveLength(2);
    expect(legs.map(leg => [leg.strikePrice, leg.side, leg.price, leg.quantity, leg.positionEffect])).toEqual([
      [22, 'short', 0.35, 2, 'CLOSING'],
      [20, 'long', 0.07, 2, 'CLOSING']
    ]);
    // Costs are split by notional, and the split keeps the order's totals.
    const total = field => legs.reduce((sum, leg) => sum + leg[field], 0);
    expect(total('commission')).toBeCloseTo(2.6, 10);
    expect(total('netAmount')).toBeCloseTo(53.4, 10);
    expect(legs[0].commission).toBeGreaterThan(legs[1].commission);
  });

  test('parseTransactionDetails still returns the first leg for single-leg callers', () => {
    const parsed = schwabService.parseTransactionDetails(openTransactions[0]);
    expect(parsed).toMatchObject({ strikePrice: 22, side: 'long', price: 1.10, quantity: 2, commission: 1.3 });
  });

  test('sibling transactions repeating the same legs close each leg once, with the right price', () => {
    const trades = schwabService.parseTransactions([...openTransactions, ...repeatedCloseTransactions]);

    expect(trades).toHaveLength(2);
    const [longLeg] = byStrike(trades, 22);
    const [shortLeg] = byStrike(trades, 20);

    expect(longLeg).toMatchObject({ side: 'long', quantity: 2, entryPrice: 1.10, exitPrice: 0.35 });
    expect(shortLeg).toMatchObject({ side: 'short', quantity: 2, entryPrice: 0.40, exitPrice: 0.07 });
    expect(longLeg.executionData.find(e => e.type === 'exit')).toMatchObject({ action: 'sell', price: 0.35 });
    expect(shortLeg.executionData.find(e => e.type === 'exit')).toMatchObject({ action: 'buy', price: 0.07 });
    // (1.10 - 0.35) * 2 * 100 lost on the long put, (0.40 - 0.07) * 2 * 100 kept on the short.
    expect(longLeg.pnl).toBeCloseTo(-150, 6);
    expect(shortLeg.pnl).toBeCloseTo(66, 6);
    // No close-only leftovers.
    expect(trades.every(trade => trade.entryPrice !== null)).toBe(true);
    // Both transactions' commissions survive the collapse.
    const closeCommission = trades.reduce((sum, trade) =>
      sum + trade.commission, 0) - 2.6;
    expect(closeCommission).toBeCloseTo(2.6, 2);
  });

  test('two single-leg fills of the same leg at the same price are two fills, not a repeat', () => {
    const fill = activityId => tradeTx({
      orderId: 8001, activityId, time: '2026-12-01T16:00:00Z', netAmount: 35,
      items: [optionItem(LONG_PUT, { price: 0.35, amount: -1, positionEffect: 'CLOSING' })]
    });
    const trades = schwabService.parseTransactions([openTransactions[0], fill(5), fill(6)]);

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ quantity: 2, entryPrice: 1.10, exitPrice: 0.35 });
  });
});

describe.each(schwab_spread_close_cases)('Schwab spread close contract: $id', fixture => {
  test('each leg closes once at its own price and the spread P&L matches', () => {
    const legDefs = fixture.legs.map(leg => ({ ...leg, symbol: leg.symbol }));
    const qty = fixture.contracts;
    const signed = (leg, opening) => (leg.side === 'long') === opening ? qty : -qty;
    const opening = legDefs.map((leg, index) => tradeTx({
      orderId: 9001, activityId: 100 + index, time: '2026-11-02T15:00:00Z', netAmount: 0,
      items: [optionItem(leg, { price: leg.open_price, amount: signed(leg, true), positionEffect: 'OPENING' })]
    }));
    const allCloseLegs = () => legDefs.map(leg =>
      optionItem(leg, { price: leg.close_price, amount: signed(leg, false), positionEffect: 'CLOSING' }));
    const closing = legDefs.map((leg, index) => tradeTx({
      orderId: 9002, activityId: 200 + index, time: '2026-12-01T16:00:00Z', netAmount: 0, items: allCloseLegs()
    }));

    const trades = schwabService.parseTransactions([...opening, ...closing]);
    expect(trades).toHaveLength(legDefs.length);
    for (const leg of legDefs) {
      const [trade] = byStrike(trades, leg.strike);
      expect(trade).toMatchObject({ side: leg.side, quantity: qty, entryPrice: leg.open_price, exitPrice: leg.close_price });
      expect(trade.executionData.find(e => e.type === 'exit').action).toBe(leg.close_action);
      expect(trade.pnl).toBeCloseTo(leg.expected_gross_pnl, 6);
    }
    expect(trades.reduce((sum, trade) => sum + trade.pnl, 0)).toBeCloseTo(fixture.expected_spread_gross_pnl, 6);
  });
});

describe('Schwab closes match lots stored by an earlier sync', () => {
  const storedRow = (id, leg, side, price) => ({
    id,
    symbol: 'CCL',
    side,
    quantity: '2.00000000',
    account_identifier: ACCOUNT,
    instrument_type: 'option',
    option_type: 'put',
    strike_price: String(leg.strike),
    expiration_date: '2027-01-15',
    underlying_symbol: 'CCL',
    executions: [{
      datetime: '2026-11-02T15:00:00.000Z', price, quantity: 2, side,
      action: side === 'long' ? 'buy' : 'sell', type: 'entry', orderId: '5001', commission: 1.3
    }]
  });

  const storedOpenRows = [
    storedRow('row-long', LONG_PUT, 'long', 1.10),
    storedRow('row-short', SHORT_PUT, 'short', 0.40)
  ];

  test('a close whose open is outside the window matches the stored lot instead of landing close-only', () => {
    const trades = schwabService.parseTransactions(repeatedCloseTransactions, { storedOpenRows });

    expect(trades).toHaveLength(2);
    expect(byStrike(trades, 22)[0]).toMatchObject({ side: 'long', entryPrice: 1.10, exitPrice: 0.35, quantity: 2 });
    expect(byStrike(trades, 20)[0]).toMatchObject({ side: 'short', entryPrice: 0.40, exitPrice: 0.07, quantity: 2 });
    for (const trade of trades) {
      expect(trade.executionData.find(e => e.type === 'entry').orderId).toBe('5001');
    }
  });

  test('a stored lot is not seeded when its opening order is inside the window', () => {
    const trades = schwabService.parseTransactions(
      [...openTransactions, ...repeatedCloseTransactions],
      { storedOpenRows }
    );
    // Seeding as well would leave an extra open lot per leg.
    expect(trades).toHaveLength(2);
    expect(trades.every(trade => trade.exitPrice !== null)).toBe(true);
  });

  test('a stored lot nothing closed is not re-emitted as a new open trade', () => {
    const trades = schwabService.parseTransactions([], { storedOpenRows });
    expect(trades).toEqual([]);
  });

  test('a partial close of a stored lot emits the open remainder', () => {
    const partial = tradeTx({
      orderId: 6100, activityId: 7, time: '2026-12-01T16:00:00Z', netAmount: 35,
      items: [optionItem(LONG_PUT, { price: 0.35, amount: -1, positionEffect: 'CLOSING' })]
    });
    const trades = schwabService.parseTransactions([partial], { storedOpenRows: [storedOpenRows[0]] });

    expect(trades).toHaveLength(2);
    expect(trades.find(trade => trade.exitPrice !== null)).toMatchObject({ quantity: 1, entryPrice: 1.10 });
    expect(trades.find(trade => trade.exitPrice === null)).toMatchObject({ quantity: 1, entryPrice: 1.10 });
  });

  test('rows a user partly closed by hand are not seeded', () => {
    const handled = storedRow('row-hand', LONG_PUT, 'long', 1.10);
    handled.executions.push({ datetime: '2026-11-20T15:00:00Z', price: 0.5, quantity: 1, action: 'sell', type: 'exit' });
    const trades = schwabService.parseTransactions(repeatedCloseTransactions, { storedOpenRows: [handled] });
    // Without a lot the long leg's close stays close-only rather than
    // double-counting against the hand-entered exit.
    expect(byStrike(trades, 22)[0].entryPrice).toBeNull();
  });
});

describe('Schwab stored-position linking', () => {
  const closedLong = {
    symbol: 'CCL', side: 'long', quantity: 2, entryPrice: 1.10, exitPrice: 0.35,
    instrumentType: 'option', optionType: 'put', strikePrice: 22, expirationDate: '2027-01-15',
    underlyingSymbol: 'CCL', accountIdentifier: ACCOUNT,
    executionData: [
      { type: 'entry', orderId: '5001', datetime: '2026-11-02T15:00:00Z', price: 1.10, quantity: 2 },
      { type: 'exit', orderId: '6001', datetime: '2026-12-01T16:00:00Z', price: 0.35, quantity: 2 }
    ]
  };
  const row = overrides => ({
    id: 'row-1', symbol: 'CCL', side: 'long', account_identifier: ACCOUNT,
    instrument_type: 'option', option_type: 'put', strike_price: '22', expiration_date: '2027-01-15',
    underlying_symbol: 'CCL', exit_price: null, exit_time: null,
    executions: [{ type: 'entry', orderId: '5001', datetime: '2026-11-02T15:00:00Z', price: 1.10, quantity: 2 }],
    ...overrides
  });

  test('an open snapshot holding the entry order is attached', () => {
    expect(schwabService.findStoredPosition(closedLong, [row()], new Set())).toMatchObject({ type: 'attach' });
  });

  test('a different strike is never linked', () => {
    expect(schwabService.findStoredPosition(closedLong, [row({ strike_price: '20' })], new Set())).toBeNull();
  });

  test('a lot the user closed by hand blocks a second synced close', () => {
    const handClosed = row({
      exit_price: '0.35', exit_time: '2026-12-01T16:00:00Z',
      executions: [
        ...row().executions,
        { type: 'exit', datetime: '2026-12-01T16:00:00Z', price: 0.35, quantity: 2 }
      ]
    });
    expect(schwabService.findStoredPosition(closedLong, [handClosed], new Set())).toMatchObject({ type: 'manually_closed' });
  });

  test('a lot already closed by a broker fill is a separate exit, not a hand close', () => {
    const brokerClosed = row({
      exit_price: '0.50', exit_time: '2026-11-20T16:00:00Z',
      executions: [...row().executions, { type: 'exit', orderId: '5999', datetime: '2026-11-20T16:00:00Z', price: 0.5, quantity: 1 }]
    });
    expect(schwabService.findStoredPosition(closedLong, [brokerClosed], new Set())).toBeNull();
  });

  test('a later piece of an attached lot inherits from it', () => {
    expect(schwabService.findStoredPosition(closedLong, [row()], new Set(['row-1']))).toMatchObject({ type: 'inherit' });
  });

  test('inherit copies only journal fields the user set', () => {
    const trade = { symbol: 'CCL' };
    schwabService._inheritJournalFields(trade, { strategy: 'bear_put_spread', manual_override: true, setup: 'Earnings', tags: ['spread'] });
    expect(trade).toMatchObject({ strategy: 'bear_put_spread', setup: 'Earnings', tags: ['spread'] });

    const auto = { symbol: 'CCL' };
    schwabService._inheritJournalFields(auto, { strategy: 'day_trading', manual_override: false, tags: [] });
    expect(auto.strategy).toBeUndefined();
    expect(auto.tags).toBeUndefined();
  });
});

describe('Schwab dedup and tombstones', () => {
  const closed = {
    symbol: 'CCL', side: 'long', quantity: 2, entryPrice: 1.10, exitPrice: 0.35, tradeDate: '2026-12-01',
    instrumentType: 'option', optionType: 'put', strikePrice: 22, expirationDate: '2027-01-15',
    underlyingSymbol: 'CCL', accountIdentifier: ACCOUNT,
    executionData: [
      { type: 'entry', orderId: '5001', datetime: '2026-12-01T14:00:00Z', price: 1.10, quantity: 2 },
      { type: 'exit', orderId: '6001', datetime: '2026-12-01T16:00:00Z', price: 0.35, quantity: 2 }
    ]
  };
  const sameDayOpenSnapshot = {
    symbol: 'CCL', side: 'long', quantity: '2', entry_price: '1.10', exit_price: null, exit_time: null,
    trade_date: '2026-12-01', instrument_type: 'option', option_type: 'put', strike_price: '22',
    expiration_date: '2027-01-15', underlying_symbol: 'CCL', account_identifier: ACCOUNT,
    broker_connection_id: 'conn-1',
    executions: [{ type: 'entry', orderId: '5001', datetime: '2026-12-01T14:00:00Z', price: 1.10, quantity: 2 }]
  };

  test('a same-day close is not a duplicate of its own connection\'s open snapshot', () => {
    expect(schwabService.isDuplicateTrade(closed, [sameDayOpenSnapshot], 'conn-1')).toBe(false);
  });

  test('an open snapshot from elsewhere keeps the old date/qty/price rule', () => {
    expect(schwabService.isDuplicateTrade(closed, [{ ...sameDayOpenSnapshot, broker_connection_id: null }], 'conn-1')).toBe(true);
  });

  const closeOnlyTombstone = {
    symbol: 'CCL', side: 'long', account_identifier: ACCOUNT, entry_price: null, quantity: '2',
    entry_time: '2026-12-01T09:30:00Z',
    executions: [{ type: 'exit', orderId: '6001', datetime: '2026-12-01T16:00:00Z', price: 0.35, quantity: 2 }]
  };

  test('a deleted close-only row stays deleted', () => {
    const closeOnly = {
      ...closed, entryPrice: null,
      executionData: [closed.executionData[1]]
    };
    expect(schwabService.isExcludedTrade(closeOnly, [closeOnlyTombstone])).toBe(true);
  });

  test('deleting a close-only row does not block the same close from attaching to its position', () => {
    expect(schwabService.isExcludedTrade(closed, [closeOnlyTombstone])).toBe(false);
  });
});

describe('Schwab importTrades attaches closes to stored positions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [] });
  });

  test('a close updates the stored open row in place instead of creating a new trade', async () => {
    const storedOpen = {
      id: 'row-long', symbol: 'CCL', side: 'long', quantity: '2', account_identifier: ACCOUNT,
      instrument_type: 'option', option_type: 'put', strike_price: '22', expiration_date: '2027-01-15',
      underlying_symbol: 'CCL', entry_price: '1.10', exit_price: null, exit_time: null,
      strategy: 'bear_put_spread', manual_override: true, tags: ['spread'], setup: null,
      executions: [{ type: 'entry', orderId: '5001', datetime: '2026-11-02T15:00:00Z', price: 1.10, quantity: 2 }]
    };
    db.query.mockImplementation(async sql => {
      if (/FROM trades\s+WHERE .*AND user_id = \$1 AND broker_connection_id = \$2\s+AND UPPER\(symbol\)/.test(sql)) {
        expect(sql).toContain(require('../../src/utils/sampleDataSql').realTradeSql());
        return { rows: [storedOpen] };
      }
      return { rows: [] };
    });

    const trades = schwabService.parseTransactions(repeatedCloseTransactions, {
      storedOpenRows: [storedOpen]
    });
    const result = await schwabService.importTrades('user-1', 'conn-1', trades);

    expect(Trade.update).toHaveBeenCalledTimes(1);
    const [id, , updates, options] = Trade.update.mock.calls[0];
    expect(id).toBe('row-long');
    expect(updates).toMatchObject({ exitPrice: 0.35, quantity: 2, entryPrice: 1.10 });
    expect(updates).not.toHaveProperty('strategy');
    expect(options).toMatchObject({ skipApiCalls: true });
    expect(result).toMatchObject({ updated: 1 });
    // The short leg had no stored row in this mock, so it is still imported
    // (as a close-only row) rather than dropped.
    expect(Trade.create).toHaveBeenCalledTimes(1);
  });
});

test('Schwab zero-price expirations share costs equally without losing or duplicating fees', () => {
  const legs = [{ price: 0, quantity: 5 }, { price: 0, quantity: 1 }];
  schwabService._apportionLegCosts(legs, { commission: 2, fees: 0.5, netAmount: -2.5 });
  for (const leg of legs) expect(leg).toMatchObject({ commission: 1, fees: 0.25, netAmount: -1.25 });
});
