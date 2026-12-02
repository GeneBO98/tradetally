/**
 * Regression coverage for the Schwab API-payload -> TradeTally trade mapping layer.
 *
 * Pins the behavior of:
 *  - parseTransactionDetails (single transaction -> normalized fill)
 *  - parseTransactions / matchTransactions / groupTrades (fills -> complete trades)
 *  - _parseSchwabOptionSymbol (OCC-style option symbol parsing)
 *  - isDuplicateTrade dedupe key construction (exit orderId|datetime)
 */

jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn()
}));

jest.mock('../../src/models/Trade', () => ({
  create: jest.fn()
}));

jest.mock('../../src/models/BrokerConnection', () => ({
  updateSyncLog: jest.fn(),
  updateSchwabTokens: jest.fn(),
  updateStatus: jest.fn()
}));

jest.mock('../../src/services/analyticsCache', () => ({
  invalidateUserCache: jest.fn(),
  invalidate: jest.fn()
}));

jest.mock('../../src/utils/cache', () => ({
  data: {},
  del: jest.fn()
}));

jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));

jest.mock('../../src/services/optionStrategyGroupingService', () => ({
  rebuildUserGroupsSafe: jest.fn().mockResolvedValue()
}));

jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue()
}));

const schwabService = require('../../src/services/brokerSync/schwabService');
const { schwab_closing_remainder_cases } = require('../../../tests/fixtures/trading-calculation-contracts.json');

/**
 * Builds a realistic Schwab /transactions payload entry.
 * Shape mirrors what parseTransactionDetails consumes: type, transferItems with
 * an instrument item plus fee items, orderId/activityId, time + tradeDate.
 */
function schwabEquityTx({
  orderId,
  time,
  tradeDate,
  symbol = 'AAPL',
  cusip = '037833100',
  price,
  amount,
  positionEffect,
  netAmount,
  commissionCost = 0,
  feeItems = [],
  accountIdentifier = '****1234'
}) {
  const transferItems = [
    {
      instrument: { assetType: 'EQUITY', symbol, cusip },
      price,
      amount,
      cost: -(price * amount),
      positionEffect
    }
  ];
  if (commissionCost) {
    transferItems.push({
      instrument: { assetType: 'CURRENCY', symbol: 'USD' },
      feeType: 'COMMISSION',
      cost: -Math.abs(commissionCost)
    });
  }
  for (const fee of feeItems) {
    transferItems.push({
      instrument: { assetType: 'CURRENCY', symbol: 'USD' },
      feeType: fee.feeType,
      cost: -Math.abs(fee.cost)
    });
  }

  return {
    activityId: Number(String(orderId).replace(/\D/g, '') || 1),
    type: 'TRADE',
    status: 'VALID',
    orderId,
    time,
    tradeDate: tradeDate || time,
    netAmount,
    _accountIdentifier: accountIdentifier,
    transferItems
  };
}

function schwabOptionTx({
  orderId,
  time,
  symbol,
  putCall,
  strikePrice,
  expirationDate,
  underlyingSymbol,
  price,
  amount,
  positionEffect,
  netAmount,
  commissionCost = 0,
  accountIdentifier = '****1234'
}) {
  const instrument = { assetType: 'OPTION', symbol };
  if (putCall !== undefined) instrument.putCall = putCall;
  if (strikePrice !== undefined) instrument.strikePrice = strikePrice;
  if (expirationDate !== undefined) instrument.expirationDate = expirationDate;
  if (underlyingSymbol !== undefined) instrument.underlyingSymbol = underlyingSymbol;

  const transferItems = [
    { instrument, price, amount, positionEffect }
  ];
  if (commissionCost) {
    transferItems.push({
      instrument: { assetType: 'CURRENCY', symbol: 'USD' },
      feeType: 'COMMISSION',
      cost: -Math.abs(commissionCost)
    });
  }

  return {
    type: 'TRADE',
    orderId,
    time,
    tradeDate: time,
    netAmount,
    _accountIdentifier: accountIdentifier,
    transferItems
  };
}

describe('Schwab parseTransactionDetails (single transaction mapping)', () => {
  test('maps an equity buy (OPENING, positive amount) field-by-field', () => {
    const parsed = schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 1006200000001,
      time: '2026-03-06T14:30:05Z',
      tradeDate: '2026-03-06T14:30:05+0000',
      symbol: 'AAPL',
      price: 100.25,
      amount: 10,
      positionEffect: 'OPENING',
      netAmount: -1004.04,
      commissionCost: 1.5,
      feeItems: [{ feeType: 'SEC_FEE', cost: 0.04 }]
    }));

    expect(parsed).toEqual({
      symbol: 'AAPL',
      side: 'long',
      quantity: 10,
      price: 100.25,
      time: '2026-03-06T14:30:05Z',
      matchingSymbol: 'AAPL',
      positionEffect: 'OPENING',
      commission: 1.5,
      fees: 0.04,
      netAmount: -1004.04,
      instrumentType: 'stock',
      optionType: null,
      strikePrice: null,
      expirationDate: null,
      underlyingSymbol: null,
      cusip: '037833100',
      orderId: '1006200000001',
      accountIdentifier: '****1234'
    });
  });

  test('maps a short-sale entry (OPENING, negative amount) to side short with absolute quantity', () => {
    const parsed = schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 1006200000010,
      time: '2026-03-06T15:10:00Z',
      symbol: 'TSLA',
      price: 200,
      amount: -50,
      positionEffect: 'OPENING',
      netAmount: 10000
    }));

    expect(parsed).toMatchObject({
      symbol: 'TSLA',
      side: 'short',
      quantity: 50,
      price: 200,
      positionEffect: 'OPENING'
    });
  });

  test('sums multiple non-commission fee items separately from commission', () => {
    const parsed = schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 1006200000011,
      time: '2026-03-06T15:20:00Z',
      price: 10,
      amount: 100,
      positionEffect: 'OPENING',
      commissionCost: 0.65,
      feeItems: [
        { feeType: 'SEC_FEE', cost: 0.02 },
        { feeType: 'TAF_FEE', cost: 0.01 }
      ]
    }));

    expect(parsed.commission).toBeCloseTo(0.65, 10);
    expect(parsed.fees).toBeCloseTo(0.03, 10);
  });

  test('maps option fields from the instrument when Schwab provides them', () => {
    const parsed = schwabService.parseTransactionDetails(schwabOptionTx({
      orderId: 'opt-open-1',
      time: '2026-06-01T14:35:00Z',
      symbol: 'SPY   260618C00500000',
      putCall: 'CALL',
      strikePrice: 500,
      expirationDate: '2026-06-18',
      underlyingSymbol: 'SPY',
      price: 3.5,
      amount: 2,
      positionEffect: 'OPENING'
    }));

    expect(parsed).toMatchObject({
      symbol: 'SPY',
      matchingSymbol: 'SPY 260618C00500000',
      side: 'long',
      quantity: 2,
      price: 3.5,
      instrumentType: 'option',
      optionType: 'call',
      strikePrice: 500,
      expirationDate: '2026-06-18',
      underlyingSymbol: 'SPY'
    });
  });

  test('normalizes lowercase/padded underlying symbols from the instrument', () => {
    const parsed = schwabService.parseTransactionDetails(schwabOptionTx({
      orderId: 'opt-open-case',
      time: '2026-06-01T14:35:00Z',
      symbol: 'MRVL  260220P00065000',
      putCall: 'PUT',
      strikePrice: 65,
      expirationDate: '2026-02-20',
      underlyingSymbol: ' mrvl ',
      price: 1.5,
      amount: 1,
      positionEffect: 'OPENING'
    }));

    expect(parsed.underlyingSymbol).toBe('MRVL');
    expect(parsed.symbol).toBe('MRVL');
  });

  test('falls back to OCC symbol parsing when instrument lacks option metadata', () => {
    const parsed = schwabService.parseTransactionDetails(schwabOptionTx({
      orderId: 'opt-open-2',
      time: '2026-01-05T16:00:00Z',
      symbol: 'TSLA  260116P00200500',
      price: 4.1,
      amount: 1,
      positionEffect: 'OPENING'
    }));

    expect(parsed).toMatchObject({
      symbol: 'TSLA',
      instrumentType: 'option',
      optionType: 'put',
      strikePrice: 200.5,
      expirationDate: '2026-01-16',
      underlyingSymbol: 'TSLA'
    });
  });

  test('returns null for non-TRADE types, fee-only items, currency symbols, and zero price/amount', () => {
    expect(schwabService.parseTransactionDetails({
      type: 'DIVIDEND_OR_INTEREST',
      transferItems: [{ instrument: { assetType: 'EQUITY', symbol: 'AAPL' }, price: 1, amount: 1 }]
    })).toBeNull();

    expect(schwabService.parseTransactionDetails({
      type: 'TRADE',
      transferItems: [{ instrument: { assetType: 'CURRENCY', symbol: 'USD' }, feeType: 'COMMISSION', cost: -1 }]
    })).toBeNull();

    expect(schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 'x', time: '2026-03-06T15:00:00Z', symbol: 'USD', price: 1, amount: 1, positionEffect: 'OPENING'
    }))).toBeNull();

    expect(schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 'x', time: '2026-03-06T15:00:00Z', price: 0, amount: 10, positionEffect: 'OPENING'
    }))).toBeNull();

    expect(schwabService.parseTransactionDetails(schwabEquityTx({
      orderId: 'x', time: '2026-03-06T15:00:00Z', price: 10, amount: 0, positionEffect: 'OPENING'
    }))).toBeNull();
  });

  test('falls back to tradeDate when time is missing, preferring whichever has intraday precision', () => {
    const tx = schwabEquityTx({
      orderId: 'no-time-1',
      time: undefined,
      tradeDate: '2026-03-06T14:45:30+0000',
      price: 10,
      amount: 5,
      positionEffect: 'OPENING'
    });
    delete tx.time;

    const parsed = schwabService.parseTransactionDetails(tx);
    expect(parsed.time).toBe('2026-03-06T14:45:30+0000');
  });
});

describe('Schwab parseTransactions (full payload -> trades)', () => {
  test('stock round trip: buy then sell produces one long trade with exact fields', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 1006200000001,
        time: '2026-03-06T14:30:05Z',
        symbol: 'AAPL',
        price: 100.25,
        amount: 10,
        positionEffect: 'OPENING',
        netAmount: -1004.04,
        commissionCost: 1.5,
        feeItems: [{ feeType: 'SEC_FEE', cost: 0.04 }]
      }),
      schwabEquityTx({
        orderId: 1006200000002,
        time: '2026-03-06T19:45:30Z',
        symbol: 'AAPL',
        price: 103.75,
        amount: -10,
        positionEffect: 'CLOSING',
        netAmount: 1035.94,
        commissionCost: 1.5,
        feeItems: [{ feeType: 'SEC_FEE', cost: 0.06 }]
      })
    ]);

    expect(trades).toHaveLength(1);
    const trade = trades[0];

    expect(trade.symbol).toBe('AAPL');
    expect(trade.side).toBe('long');
    expect(trade.quantity).toBe(10);
    expect(trade.entryPrice).toBe(100.25);
    expect(trade.exitPrice).toBe(103.75);
    // Times and tradeDate are taken from the payload strings verbatim - no timezone shift.
    expect(trade.entryTime).toBe('2026-03-06T14:30:05Z');
    expect(trade.exitTime).toBe('2026-03-06T19:45:30Z');
    expect(trade.tradeDate).toBe('2026-03-06');
    expect(trade.commission).toBe(3); // 1.50 entry + 1.50 exit
    expect(trade.fees).toBeCloseTo(0.1, 10); // 0.04 entry + 0.06 exit
    expect(trade.pnl).toBe(35); // (103.75 - 100.25) * 10
    expect(trade.broker).toBe('schwab');
    expect(trade.instrumentType).toBe('stock');
    expect(trade.optionType).toBeNull();
    expect(trade.strikePrice).toBeNull();
    expect(trade.expirationDate).toBeNull();
    expect(trade.cusip).toBe('037833100');
    expect(trade.accountIdentifier).toBe('****1234');

    expect(trade.executionData).toEqual([
      {
        datetime: '2026-03-06T14:30:05Z',
        price: 100.25,
        quantity: 10,
        side: 'long',
        action: 'buy',
        type: 'entry',
        orderId: '1006200000001'
      },
      {
        datetime: '2026-03-06T19:45:30Z',
        price: 103.75,
        quantity: 10,
        side: 'short', // CLOSING with negative amount maps to a sell-direction execution
        action: 'sell', // stated explicitly so the P&L engine never infers it from side
        type: 'exit',
        orderId: '1006200000002'
      }
    ]);
  });

  test('partial exits split the entry commission pro rata without double counting', () => {
    // Regression: the entry commission was prorated against the lot's
    // REMAINING quantity without being consumed, so a 50/50 split of a
    // 100-share lot ($1.00 entry commission) attributed $0.50 + $1.00 = $1.50.
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 1006300000001,
        time: '2026-03-09T14:30:00Z',
        symbol: 'AAPL',
        price: 100,
        amount: 100,
        positionEffect: 'OPENING',
        netAmount: -10001,
        commissionCost: 1.0
      }),
      schwabEquityTx({
        orderId: 1006300000002,
        time: '2026-03-10T15:00:00Z',
        symbol: 'AAPL',
        price: 101,
        amount: -50,
        positionEffect: 'CLOSING',
        netAmount: 5050
      }),
      schwabEquityTx({
        orderId: 1006300000003,
        time: '2026-03-11T15:00:00Z',
        symbol: 'AAPL',
        price: 102,
        amount: -50,
        positionEffect: 'CLOSING',
        netAmount: 5100
      })
    ]);

    const closedTrades = trades.filter(t => t.exitPrice != null);
    expect(closedTrades).toHaveLength(2);
    expect(closedTrades[0].commission).toBeCloseTo(0.5, 10);
    expect(closedTrades[1].commission).toBeCloseTo(0.5, 10);
    const totalEntryCommission = closedTrades.reduce((sum, t) => sum + t.commission, 0);
    expect(totalEntryCommission).toBeCloseTo(1.0, 10);
  });

  test('separate same-day partial sell orders remain distinct trades', () => {
    const opening = schwabEquityTx({
      orderId: 'buy-200',
      time: '2026-09-17T13:43:39Z',
      symbol: 'TQQQ',
      price: 70.65,
      amount: 200,
      positionEffect: 'OPENING'
    });
    const firstSale = schwabEquityTx({
      orderId: 'sell-first',
      time: '2026-09-17T15:35:42Z',
      symbol: 'TQQQ',
      price: 71.15,
      amount: -100,
      positionEffect: 'CLOSING'
    });
    const secondSale = schwabEquityTx({
      orderId: 'sell-second',
      time: '2026-09-17T16:20:00Z',
      symbol: 'TQQQ',
      price: 71.15,
      amount: -100,
      positionEffect: 'CLOSING'
    });

    const firstSync = schwabService.parseTransactions([opening, firstSale]);
    expect(firstSync).toHaveLength(2);
    expect(firstSync.find(trade => trade.exitPrice !== null).quantity).toBe(100);
    expect(firstSync.find(trade => trade.exitPrice === null).quantity).toBe(100);

    const secondSync = schwabService.parseTransactions([opening, firstSale, secondSale]);
    const closed = secondSync.filter(trade => trade.exitPrice !== null);
    expect(closed).toHaveLength(2);
    expect(closed.map(trade => trade.quantity)).toEqual([100, 100]);

    const existingFirst = {
      ...closed[0],
      trade_date: closed[0].tradeDate,
      entry_price: closed[0].entryPrice,
      exit_price: closed[0].exitPrice,
      instrument_type: closed[0].instrumentType,
      account_identifier: closed[0].accountIdentifier,
      executions: closed[0].executionData
    };
    expect(schwabService.isDuplicateTrade(closed[0], [existingFirst])).toBe(true);
    expect(schwabService.isDuplicateTrade(closed[1], [existingFirst])).toBe(false);
  });

  test('same-symbol positions and exits are matched within their Schwab account', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'ira-open',
        time: '2026-03-09T14:00:00Z',
        symbol: 'AAPL',
        price: 50,
        amount: 100,
        positionEffect: 'OPENING',
        accountIdentifier: '****1111'
      }),
      schwabEquityTx({
        orderId: 'taxable-open',
        time: '2026-03-09T14:30:00Z',
        symbol: 'AAPL',
        price: 100,
        amount: 25,
        positionEffect: 'OPENING',
        accountIdentifier: '****2222'
      }),
      schwabEquityTx({
        orderId: 'taxable-close',
        time: '2026-03-10T15:00:00Z',
        symbol: 'AAPL',
        price: 110,
        amount: -25,
        positionEffect: 'CLOSING',
        accountIdentifier: '****2222'
      })
    ]);

    expect(trades).toHaveLength(2);

    const iraTrade = trades.find(trade => trade.accountIdentifier === '****1111');
    expect(iraTrade).toMatchObject({
      symbol: 'AAPL',
      quantity: 100,
      entryPrice: 50,
      exitPrice: null,
      pnl: 0
    });

    const taxableTrade = trades.find(trade => trade.accountIdentifier === '****2222');
    expect(taxableTrade).toMatchObject({
      symbol: 'AAPL',
      quantity: 25,
      entryPrice: 100,
      exitPrice: 110,
      pnl: 250
    });
    expect(taxableTrade.executionData.map(execution => execution.orderId)).toEqual([
      'taxable-open',
      'taxable-close'
    ]);
  });

  test('short round trip: sell-to-open then buy-to-cover produces one short trade with inverted P&L', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'short-open-1',
        time: '2026-03-09T14:00:00Z',
        symbol: 'TSLA',
        price: 200,
        amount: -50,
        positionEffect: 'OPENING',
        netAmount: 10000
      }),
      schwabEquityTx({
        orderId: 'short-close-1',
        time: '2026-03-09T18:30:00Z',
        symbol: 'TSLA',
        price: 195.5,
        amount: 50,
        positionEffect: 'CLOSING',
        netAmount: -9775
      })
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'TSLA',
      side: 'short',
      quantity: 50,
      entryPrice: 200,
      exitPrice: 195.5,
      entryTime: '2026-03-09T14:00:00Z',
      exitTime: '2026-03-09T18:30:00Z',
      tradeDate: '2026-03-09',
      pnl: 225 // short: -(195.50 - 200) * 50
    });
  });

  test('option round trip: 100x contract multiplier and option metadata carried onto the trade', () => {
    const trades = schwabService.parseTransactions([
      schwabOptionTx({
        orderId: 'opt-open-1',
        time: '2026-06-01T14:35:00Z',
        symbol: 'SPY   260618C00500000',
        putCall: 'CALL',
        strikePrice: 500,
        expirationDate: '2026-06-18',
        underlyingSymbol: 'SPY',
        price: 3.5,
        amount: 2,
        positionEffect: 'OPENING',
        netAmount: -701.3,
        commissionCost: 1.3
      }),
      schwabOptionTx({
        orderId: 'opt-close-1',
        time: '2026-06-01T19:10:00Z',
        symbol: 'SPY   260618C00500000',
        putCall: 'CALL',
        strikePrice: 500,
        expirationDate: '2026-06-18',
        underlyingSymbol: 'SPY',
        price: 4.25,
        amount: -2,
        positionEffect: 'CLOSING',
        netAmount: 848.7,
        commissionCost: 1.3
      })
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'SPY', // trade symbol is the underlying ticker
      side: 'long',
      quantity: 2,
      entryPrice: 3.5,
      exitPrice: 4.25,
      entryTime: '2026-06-01T14:35:00Z',
      exitTime: '2026-06-01T19:10:00Z',
      tradeDate: '2026-06-01',
      commission: 2.6,
      pnl: 150, // (4.25 - 3.50) * 2 contracts * 100
      instrumentType: 'option',
      optionType: 'call',
      strikePrice: 500,
      expirationDate: '2026-06-18',
      underlyingSymbol: 'SPY',
      accountIdentifier: '****1234'
    });
  });

  test('tradeDate is the exit timestamp date string verbatim, even just after midnight UTC', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'late-open',
        time: '2026-07-03T20:00:00Z',
        symbol: 'AMD',
        price: 150,
        amount: 10,
        positionEffect: 'OPENING'
      }),
      schwabEquityTx({
        orderId: 'late-close',
        time: '2026-07-04T01:30:00Z',
        symbol: 'AMD',
        price: 151,
        amount: -10,
        positionEffect: 'CLOSING'
      })
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0].tradeDate).toBe('2026-07-04');
    expect(trades[0].entryTime).toBe('2026-07-03T20:00:00Z');
    expect(trades[0].exitTime).toBe('2026-07-04T01:30:00Z');
  });

  test('closing transaction with no open position becomes a trade with null entry and netAmount P&L', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'orphan-close',
        time: '2026-03-10T15:00:00Z',
        symbol: 'NVDA',
        price: 900,
        amount: -5,
        positionEffect: 'CLOSING',
        netAmount: 4500
      })
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'NVDA',
      quantity: 5,
      entryPrice: null,
      exitPrice: 900,
      entryTime: null,
      exitTime: '2026-03-10T15:00:00Z',
      tradeDate: '2026-03-10',
      pnl: 4500
    });
  });

  test('a close larger than the in-window lots keeps the unmatched remainder as its own trade', () => {
    // Regression: a 100-share sale against a 70-share synced lot matched 70
    // and silently dropped the other 30 (opened before the sync window).
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'mstr-buy-70',
        time: '2026-01-05T15:49:00Z',
        symbol: 'MSTR',
        price: 166.57,
        amount: 70,
        positionEffect: 'OPENING',
        netAmount: -11659.9,
        feeItems: [{ feeType: 'SEC_FEE', cost: 0.1 }]
      }),
      schwabEquityTx({
        orderId: 'mstr-sell-100',
        time: '2026-11-04T12:39:00Z',
        symbol: 'MSTR',
        price: 136.71,
        amount: -100,
        positionEffect: 'CLOSING',
        netAmount: 13671,
        commissionCost: 1,
        feeItems: [{ feeType: 'SEC_FEE', cost: 0.2 }]
      })
    ]);

    expect(trades).toHaveLength(2);
    const matched = trades.find(t => t.entryPrice !== null);
    const remainder = trades.find(t => t.entryPrice === null);

    expect(matched).toMatchObject({
      symbol: 'MSTR',
      quantity: 70,
      entryPrice: 166.57,
      exitPrice: 136.71,
      exitTime: '2026-11-04T12:39:00Z'
    });
    expect(matched.commission).toBeCloseTo(0.7, 10); // 70% of the $1 exit commission
    expect(matched.fees).toBeCloseTo(0.1 + 0.14, 10); // all entry fee + 70% of exit fee

    expect(remainder).toMatchObject({
      symbol: 'MSTR',
      side: 'long',
      quantity: 30,
      entryPrice: null,
      exitPrice: 136.71,
      entryTime: null,
      exitTime: '2026-11-04T12:39:00Z',
      tradeDate: '2026-11-04'
    });
    expect(remainder.commission).toBeCloseTo(0.3, 10);
    expect(remainder.fees).toBeCloseTo(0.06, 10);
    expect(remainder.pnl).toBeCloseTo(13671 * 0.3, 6);
    expect(remainder.executionData).toEqual([
      expect.objectContaining({ type: 'exit', quantity: 30, action: 'sell', orderId: 'mstr-sell-100' })
    ]);

    // Nothing is left open: the 70-share lot was fully consumed.
    expect(trades.filter(t => t.exitPrice === null)).toHaveLength(0);
  });

  test('unclosed opening transaction maps to an open trade with null exit fields', () => {
    const trades = schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 'still-open',
        time: '2026-03-11T14:31:00Z',
        symbol: 'MSFT',
        price: 410,
        amount: 25,
        positionEffect: 'OPENING',
        commissionCost: 1
      })
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'MSFT',
      side: 'long',
      quantity: 25,
      entryPrice: 410,
      exitPrice: null,
      entryTime: '2026-03-11T14:31:00Z',
      exitTime: null,
      tradeDate: '2026-03-11',
      commission: 1,
      // groupTrades coerces the open trade's null P&L to 0 (totalPnL starts at 0
      // and 0 !== null); pinning current behavior.
      pnl: 0
    });
  });
});

describe('Schwab option symbol parsing', () => {
  test('_parseSchwabOptionSymbol decodes underlying, expiration, type, and strike exactly', () => {
    expect(schwabService._parseSchwabOptionSymbol('SPY   260618C00500000')).toEqual({
      underlyingSymbol: 'SPY',
      expirationDate: '2026-06-18',
      optionType: 'call',
      strikePrice: 500,
      contractSize: 100
    });

    expect(schwabService._parseSchwabOptionSymbol('TSLA  260116P00200500')).toEqual({
      underlyingSymbol: 'TSLA',
      expirationDate: '2026-01-16',
      optionType: 'put',
      strikePrice: 200.5,
      contractSize: 100
    });

    expect(schwabService._parseSchwabOptionSymbol('AAPL')).toBeNull();
    expect(schwabService._parseSchwabOptionSymbol('SPY 261332C00500000')).toBeNull(); // month 13 invalid
  });
});

describe('Schwab closing remainder imports', () => {
  const Trade = require('../../src/models/Trade');
  const db = require('../../src/config/database');
  const AnalyticsCache = require('../../src/services/analyticsCache');
  let stored_rows;

  function as_existing_row(trade) {
    return {
      symbol: trade.symbol,
      side: trade.side,
      quantity: trade.quantity,
      entry_price: trade.entryPrice,
      exit_price: trade.exitPrice,
      entry_time: trade.entryTime,
      exit_time: trade.exitTime,
      trade_date: trade.tradeDate,
      pnl: trade.pnl,
      instrument_type: trade.instrumentType,
      account_identifier: trade.accountIdentifier,
      executions: JSON.stringify(trade.executionData)
    };
  }

  function parse_case(fixture) {
    return schwabService.parseTransactions([
      schwabEquityTx({
        orderId: fixture.entry.order_id,
        time: fixture.entry.datetime,
        symbol: fixture.symbol,
        price: fixture.entry.price,
        amount: fixture.entry.quantity,
        positionEffect: 'OPENING',
        accountIdentifier: fixture.account_identifier
      }),
      schwabEquityTx({
        orderId: fixture.exit.order_id,
        time: fixture.exit.datetime,
        symbol: fixture.symbol,
        price: fixture.exit.price,
        amount: -fixture.exit.quantity,
        positionEffect: 'CLOSING',
        netAmount: fixture.exit.price * fixture.exit.quantity,
        accountIdentifier: fixture.account_identifier
      })
    ]);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    stored_rows = [];
    db.query.mockResolvedValue({ rows: [] });
    jest.spyOn(schwabService, 'getExistingTrades').mockImplementation(async () => [...stored_rows]);
    Trade.create.mockImplementation(async (user_id, trade) => {
      stored_rows.push(as_existing_row(trade));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test.each(schwab_closing_remainder_cases)('$id: imports both portions once', async (fixture) => {
    const trades = parse_case(fixture);
    expect(trades.map(trade => trade.quantity)).toEqual([
      fixture.expected.matched_quantity, fixture.expected.remainder_quantity
    ]);

    const first_sync = await schwabService.importTrades('user-1', 'conn-1', trades);
    expect(first_sync).toMatchObject({ imported: 2, duplicates: 0, failed: 0 });
    expect(stored_rows.reduce((sum, row) => sum + row.quantity, 0)).toBe(fixture.expected.total_quantity);

    const second_sync = await schwabService.importTrades('user-1', 'conn-1', parse_case(fixture));
    expect(second_sync).toMatchObject({ imported: 0, duplicates: 2, failed: 0 });
    expect(Trade.create).toHaveBeenCalledTimes(2);
    expect(AnalyticsCache.invalidate).toHaveBeenCalledWith('user-1');
  });

  test.each(schwab_closing_remainder_cases)('$id: recovers the remainder beside a previously imported sale', async (fixture) => {
    const trades = parse_case(fixture);
    stored_rows.push(as_existing_row(trades.find(trade => trade.entryPrice !== null)));

    const recovery = await schwabService.importTrades('user-1', 'conn-1', trades);
    expect(recovery).toMatchObject({ imported: 1, duplicates: 1, failed: 0 });
    expect(Trade.create).toHaveBeenCalledWith('user-1', expect.objectContaining({
      quantity: fixture.expected.remainder_quantity, entryPrice: null
    }), expect.any(Object));
    expect(stored_rows.reduce((sum, row) => sum + row.quantity, 0)).toBe(fixture.expected.total_quantity);

    const repeat = await schwabService.importTrades('user-1', 'conn-1', parse_case(fixture));
    expect(repeat).toMatchObject({ imported: 0, duplicates: 2, failed: 0 });
  });

  test('does not confuse equal portions when the exit-only portion is imported first', async () => {
    const trades = parse_case(schwab_closing_remainder_cases[1]).reverse();
    const result = await schwabService.importTrades('user-1', 'conn-1', trades);
    expect(result).toMatchObject({ imported: 2, duplicates: 0, failed: 0 });
  });

  test('keeps a remainder deduplicated after its manual entry price and fill are supplied', async () => {
    const fixture = schwab_closing_remainder_cases[1];
    await schwabService.importTrades('user-1', 'conn-1', parse_case(fixture));
    const remainder = stored_rows.find(row => row.entry_price === null);
    remainder.entry_price = 120;
    remainder.entry_time = '2025-12-01T15:00:00Z';
    remainder.executions = JSON.stringify([
      { type: 'entry', action: 'buy', quantity: fixture.expected.remainder_quantity,
        price: 120, datetime: remainder.entry_time },
      ...JSON.parse(remainder.executions)
    ]);

    const repeat = await schwabService.importTrades('user-1', 'conn-1', parse_case(fixture));
    expect(repeat).toMatchObject({ imported: 0, duplicates: 2, failed: 0 });
    expect(Trade.create).toHaveBeenCalledTimes(2);
  });
});

describe('Schwab dedupe key construction (exit orderId|datetime)', () => {
  function buildRoundTripTrade() {
    return schwabService.parseTransactions([
      schwabEquityTx({
        orderId: 1006200000001,
        time: '2026-03-06T14:30:05Z',
        symbol: 'AAPL',
        price: 100.25,
        amount: 10,
        positionEffect: 'OPENING'
      }),
      schwabEquityTx({
        orderId: 1006200000002,
        time: '2026-03-06T19:45:30Z',
        symbol: 'AAPL',
        price: 103.75,
        amount: -10,
        positionEffect: 'CLOSING'
      })
    ])[0];
  }

  function asExistingRow(trade) {
    return {
      symbol: trade.symbol,
      side: trade.side,
      quantity: trade.quantity,
      entry_price: trade.entryPrice,
      exit_price: trade.exitPrice,
      entry_time: trade.entryTime,
      exit_time: trade.exitTime,
      trade_date: trade.tradeDate,
      pnl: trade.pnl,
      instrument_type: trade.instrumentType,
      account_identifier: trade.accountIdentifier,
      executions: trade.executionData
    };
  }

  test('same input produces a stable dedupe decision (re-sync of identical payload is a duplicate)', () => {
    const trade = buildRoundTripTrade();
    const existing = [asExistingRow(buildRoundTripTrade())];

    expect(schwabService.isDuplicateTrade(trade, existing)).toBe(true);
    // Stability: same input evaluated again yields the same result
    expect(schwabService.isDuplicateTrade(trade, existing)).toBe(true);
  });

  test('a different fill (new exit orderId/datetime, different qty and price) is NOT a duplicate', () => {
    // Partial-exit scenario: buy 15, sell 5 (already imported), then sell 10 later.
    // The second exit shares the entry order but has a distinct exit order ID.
    const existing = [{
      symbol: 'AAPL',
      side: 'long',
      quantity: 5,
      entry_price: 100,
      exit_price: 105,
      entry_time: '2026-03-06T14:30:00Z',
      exit_time: '2026-03-06T15:00:00Z',
      trade_date: '2026-03-06',
      pnl: 25,
      instrument_type: 'stock',
      account_identifier: '****1234',
      executions: [
        { datetime: '2026-03-06T14:30:00Z', price: 100, quantity: 5, side: 'long', type: 'entry', orderId: 'entry-1' },
        { datetime: '2026-03-06T15:00:00Z', price: 105, quantity: 5, side: 'short', type: 'exit', orderId: 'exit-1' }
      ]
    }];

    const laterPartialExit = {
      symbol: 'AAPL',
      side: 'long',
      quantity: 10,
      entryPrice: 100,
      exitPrice: 106,
      entryTime: '2026-03-06T14:30:00Z',
      exitTime: '2026-03-06T16:30:00Z',
      tradeDate: '2026-03-06',
      pnl: 60,
      instrumentType: 'stock',
      accountIdentifier: '****1234',
      executionData: [
        { datetime: '2026-03-06T14:30:00Z', price: 100, quantity: 10, side: 'long', type: 'entry', orderId: 'entry-1' },
        { datetime: '2026-03-06T16:30:00Z', price: 106, quantity: 10, side: 'short', type: 'exit', orderId: 'exit-2' }
      ]
    };

    expect(schwabService.isDuplicateTrade(laterPartialExit, existing)).toBe(false);
  });

  test('same exit orderId at a different datetime is NOT matched (key includes both parts)', () => {
    const trade = buildRoundTripTrade();
    const shiftedExisting = asExistingRow(buildRoundTripTrade());
    // Same order ID, but different exit timestamp, quantity, prices, and P&L
    shiftedExisting.executions[1].datetime = '2026-03-06T19:59:59Z';
    shiftedExisting.exit_time = '2026-03-06T19:59:59Z';
    shiftedExisting.quantity = 7;
    shiftedExisting.entry_price = 95;
    shiftedExisting.exit_price = 99;
    shiftedExisting.pnl = 28;

    expect(schwabService.isDuplicateTrade(trade, shiftedExisting ? [shiftedExisting] : [])).toBe(false);
  });

  test('trades in different accounts are not considered duplicates of each other', () => {
    const trade = buildRoundTripTrade();
    const otherAccount = asExistingRow(buildRoundTripTrade());
    otherAccount.account_identifier = '****9999';

    expect(schwabService.isDuplicateTrade(trade, [otherAccount])).toBe(false);
  });

  // Schwab reports delisted equities by CUSIP. The first sync stored
  // 00507V109, the resolver renamed it to ATVI, and the next sync re-imported
  // the same fills because the raw symbols no longer matched.
  test('a re-synced CUSIP trade matches the row already renamed to its ticker', () => {
    const trade = buildRoundTripTrade();
    trade.symbol = '00507V109';
    trade.cusip = '00507V109';
    const existing = asExistingRow(buildRoundTripTrade());
    existing.symbol = 'ATVI';

    // Without a known alias the raw symbols differ and nothing else can tie them together.
    expect(schwabService.isDuplicateTrade(trade, [existing])).toBe(false);

    trade.resolvedSymbol = 'ATVI';
    expect(schwabService.isDuplicateTrade(trade, [existing])).toBe(true);
  });

  test('an incoming ticker trade matches a stored row that still carries its CUSIP', () => {
    const trade = buildRoundTripTrade();
    trade.symbol = 'ATVI';
    trade.cusip = '00507V109';
    const existing = asExistingRow(buildRoundTripTrade());
    existing.symbol = '00507V109';

    expect(schwabService.isDuplicateTrade(trade, [existing])).toBe(true);
  });

  test('CUSIP aliases never bridge option trades to an equity row', () => {
    const trade = buildRoundTripTrade();
    trade.symbol = '00507V109';
    trade.resolvedSymbol = 'ATVI';
    trade.instrumentType = 'option';
    const existing = asExistingRow(buildRoundTripTrade());
    existing.symbol = 'ATVI';

    expect(schwabService.isDuplicateTrade(trade, [existing])).toBe(false);
  });

  test('annotateCusipAliases attaches known tickers to incoming CUSIP symbols only', async () => {
    const db = require('../../src/config/database');
    db.query.mockResolvedValueOnce({ rows: [{ cusip: '00507V109', ticker: 'ATVI' }] });

    const cusipTrade = { symbol: '00507V109' };
    const tickerTrade = { symbol: 'AAPL' };
    const unknownCusip = { symbol: '92840Q103' };

    await schwabService.annotateCusipAliases('user-1', [cusipTrade, tickerTrade, unknownCusip]);

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual([['00507V109', '92840Q103'], 'user-1']);
    expect(cusipTrade.resolvedSymbol).toBe('ATVI');
    expect(tickerTrade.resolvedSymbol).toBeUndefined();
    expect(unknownCusip.resolvedSymbol).toBeUndefined();
  });

  test('annotateCusipAliases skips the lookup when no incoming symbol is a CUSIP', async () => {
    const db = require('../../src/config/database');
    db.query.mockClear();

    await schwabService.annotateCusipAliases('user-1', [{ symbol: 'AAPL' }, { symbol: 'MSFT' }]);

    expect(db.query).not.toHaveBeenCalled();
  });
});
