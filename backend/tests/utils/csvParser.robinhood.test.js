jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));

const { parseCSV } = require('../../src/utils/csvParser');

const HEADER = '"Activity Date","Process Date","Settle Date","Instrument","Description","Trans Code","Quantity","Price","Amount"';

// Robinhood lists the newest row first and gives every row a date without a time.
function parse(rows, context = {}) {
  return parseCSV(Buffer.from([HEADER, ...rows].join('\n')), 'auto', context);
}

describe('Robinhood account history', () => {
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  test('imports option contracts apart from the shares of their underlying', async () => {
    const { trades } = await parse([
      '"2/9/2026","2/9/2026","2/10/2026","AAPL","Apple\nCUSIP: 037833100","Sell","10","$210.00","$2,100.00"',
      '"2/6/2026","2/6/2026","2/9/2026","AAPL","AAPL 2/20/2026 Put $190.00","BTC","2","$1.00","($200.08)"',
      '"2/5/2026","2/5/2026","2/6/2026","AAPL","AAPL 2/20/2026 Call $1,200.50","STC","1","$3.50","$349.95"',
      '"2/4/2026","2/4/2026","2/5/2026","AAPL","AAPL 2/20/2026 Put $190.00","STO","2","$2.50","$499.91"',
      '"2/3/2026","2/3/2026","2/4/2026","AAPL","AAPL 2/20/2026 Call $1,200.50","BTO","1","$2.00","($200.04)"',
      '"2/2/2026","2/2/2026","2/3/2026","AAPL","Apple\nCUSIP: 037833100","Buy","10","$200.00","($2,000.00)"'
    ]);

    const bySymbol = Object.fromEntries(trades.map(trade => [trade.symbol, trade]));
    expect(trades).toHaveLength(3);
    expect(bySymbol.AAPL).toMatchObject({ side: 'long', quantity: 10, pnl: 100 });
    expect(bySymbol.AAPL260220C01200500).toMatchObject({
      side: 'long', quantity: 1, pnl: expect.closeTo(149.91), instrumentType: 'option', strikePrice: 1200.5, optionType: 'call', broker: 'robinhood'
    });
    expect(bySymbol.AAPL260220P00190000).toMatchObject({
      side: 'short', quantity: 2, pnl: expect.closeTo(299.83), instrumentType: 'option', expirationDate: '2026-02-20', optionType: 'put'
    });
  });

  test('closes expired, assigned and exercised contracts at zero', async () => {
    const { trades } = await parse([
      '"2/20/2026","2/20/2026","2/20/2026","TSLA","TSLA 2/20/2026 Call $400.00","OEXCS","1S","",""',
      '"2/20/2026","2/20/2026","2/20/2026","TSLA","TSLA 2/20/2026 Put $410.00","OASGN","1","",""',
      '"2/20/2026","2/20/2026","2/20/2026","TSLA","Option Expiration for TSLA 2/20/2026 Put $300.00","OEXP","1","",""',
      '"2/20/2026","2/20/2026","2/20/2026","TSLA","Option Expiration for TSLA 2/20/2026 Call $500.00","OEXP","3S","",""',
      '"2/2/2026","2/2/2026","2/3/2026","TSLA","TSLA 2/20/2026 Call $400.00","BTO","1","$4.00","($400.04)"',
      '"2/2/2026","2/2/2026","2/3/2026","TSLA","TSLA 2/20/2026 Put $410.00","STO","1","$5.00","$499.95"',
      '"2/2/2026","2/2/2026","2/3/2026","TSLA","TSLA 2/20/2026 Put $300.00","STO","1","$2.00","$199.95"',
      '"2/2/2026","2/2/2026","2/3/2026","TSLA","TSLA 2/20/2026 Call $500.00","BTO","3","$1.00","($300.12)"'
    ]);

    expect(Object.fromEntries(trades.map(trade => [trade.symbol, [trade.side, trade.exitPrice, trade.pnl]]))).toEqual({
      TSLA260220C00400000: ['long', 0, -400.04],
      TSLA260220P00410000: ['short', 0, 499.95],
      TSLA260220P00300000: ['short', 0, 199.95],
      TSLA260220C00500000: ['long', 0, -300.12]
    });
  });

  test('reads a day trade from the bottom up, also when the file covers one day', async () => {
    const { trades } = await parse([
      '"2/2/2026","2/2/2026","2/3/2026","SPY","SPY 2/2/2026 Put $600.00","BTC","1","$0.50","($50.04)"',
      '"2/2/2026","2/2/2026","2/3/2026","SPY","SPY 2/2/2026 Put $600.00","STO","1","$1.50","$149.95"',
      '"2/2/2026","2/2/2026","2/3/2026","HOOD","Robinhood Markets\nCUSIP: 770700102","Sell","5","$90.00","$450.00"',
      '"2/2/2026","2/2/2026","2/3/2026","HOOD","Robinhood Markets\nCUSIP: 770700102","Buy","5","$100.00","($500.00)"'
    ]);

    expect(trades.map(trade => [trade.symbol, trade.side, trade.pnl]).sort()).toEqual([
      ['HOOD', 'long', -50],
      ['SPY260202P00600000', 'short', 99.91]
    ]);
  });

  test('an expiration only closes a position that is open', async () => {
    const rows = ['"2/20/2026","2/20/2026","2/20/2026","AMD","Option Expiration for AMD 2/20/2026 Put $150.00","OEXP","2","",""'];
    expect((await parse(rows)).trades).toEqual([]);

    const { trades } = await parse(rows, {
      existingPositions: {
        'AMD_150_2026-02-20_put': {
          id: 'open-put', side: 'short', quantity: 2, entryPrice: 1.25,
          entryTime: '2026-02-02T14:30:00Z', tradeDate: '2026-02-02', instrumentType: 'option',
          executions: [{ action: 'sell', quantity: 2, price: 1.25, datetime: '2026-02-02T14:30:00Z' }]
        }
      }
    });
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ side: 'short', quantity: 2, exitPrice: 0, pnl: 250, existingTradeId: 'open-put' });
  });

  test('splits an oversized close without reversing and assigns each contract its share of fees', async () => {
    const { trades } = await parse([
      '"2/3/2026","2/3/2026","2/4/2026","AMD","AMD 2/20/2026 Put $150.00","STC","2","$3.00","$599.90"',
      '"2/2/2026","2/2/2026","2/3/2026","AMD","AMD 2/20/2026 Put $150.00","BTO","1","$2.00",""'
    ]);
    expect(trades).toHaveLength(2);
    expect(trades).toEqual(expect.arrayContaining([
      expect.objectContaining({ side: 'long', quantity: 1, entryPrice: 2, exitPrice: 3, fees: 0.05, pnl: 99.95 }),
      expect.objectContaining({ side: 'long', quantity: 1, entryPrice: null, exitPrice: 3, fees: 0.05, pnl: null })
    ]));
  });

  test('an expiration cannot increase a position or use already closed contracts', async () => {
    const { trades, diagnostics } = await parse([
      '"2/20/2026","2/20/2026","2/20/2026","AMD","AMD 2/20/2026 Put $150.00","OEXP","2S","",""',
      '"2/20/2026","2/20/2026","2/20/2026","AMD","AMD 2/20/2026 Put $150.00","OEXP","1","",""'
    ], {
      existingPositions: {
        'AMD_150_2026-02-20_put': {
          id: 'existing', side: 'long', quantity: 2, entryPrice: 2, tradeDate: '2026-02-02',
          entryTime: '2026-02-02T14:30:00Z', instrumentType: 'option',
          executions: [
            { action: 'buy', quantity: 2, price: 2, datetime: '2026-02-02T14:30:00Z' },
            { action: 'sell', quantity: 1, price: 3, datetime: '2026-02-03T14:30:00Z' }
          ]
        }
      }
    });
    expect(trades).toHaveLength(1);
    expect(trades[0].executions.at(-1)).toMatchObject({ action: 'sell', quantity: 1, price: 0 });
    expect(diagnostics.warnings).toHaveLength(2);
  });

  test('counts other activity as skipped and leaves custom mappings alone', async () => {
    const rows = [
      '"2/3/2026","2/3/2026","2/3/2026","AAPL","Cash Div: R/D 2026-02-02 P/D 2026-02-03 - 10 shares at 0.26","CDIV","","","$2.60"',
      '"2/2/2026","2/2/2026","2/2/2026","","ACH Deposit","ACH","","","$500.00"',
      '"2/2/2026","2/2/2026","2/2/2026","AAPL","Unreadable contract","OEXP","10","",""',
      '"2/2/2026","2/2/2026","2/3/2026","AAPL","Apple\nCUSIP: 037833100","Buy","10","$200.00","($2,000.00)"'
    ];
    const { trades, diagnostics } = await parse(rows);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ symbol: 'AAPL', quantity: 10, exitPrice: null });
    expect(diagnostics).toMatchObject({ skippedRows: 3, expected_skipped_rows: 3, invalidRows: 0 });

    const mapped = await parse(rows, {
      customMapping: {
        mapping_name: 'Mine', symbol_column: 'Instrument', side_column: 'Trans Code',
        quantity_column: 'Quantity', entry_price_column: 'Price', entry_date_column: 'Activity Date'
      }
    });
    expect(mapped.trades[0]).toMatchObject({ symbol: 'AAPL', broker: 'custom' });
  });
});
