const { parseCSV } = require('../../src/utils/csvParser');

const TV = 'Symbol,Side,Type,Quantity,Limit price,Stop price,Fill price,Status,Commission,Placing time,Closing time,Order ID,Level ID,Leverage,Margin';
const tv = (rows, context = {}) => parseCSV(Buffer.from([TV, ...rows].join('\n')), 'tradingview', context);

const TRADOVATE = 'orderId,Account,Order ID,B/S,Contract,Product,Product Description,avgPrice,filledQty,Fill Time,lastCommandId,Status,Timestamp,Date,Quantity,Text,Type,Limit Price,Stop Price,decimalLimit,decimalStop,Filled Qty,Avg Fill Price,decimalFillAvg';
const tradovateRow = ({ id, side, status = 'Filled', price = '', fill = '', at, type, limit = '', stop = '' }) =>
  `${id},,${id},${side},MESM6,MES,Micro E-mini S&P 500,${price},${price ? 1 : ''},${fill},${id}, ${status},${at},4/23/26,1,,${type},${limit},${stop},${limit},${stop},${price ? 1 : ''},${price},${price}`;

describe('stops and targets from order history', () => {
  test('TradingView: a filled bracket stop and its cancelled target', async () => {
    const { trades, diagnostics } = await tv([
      'NASDAQ:AAPL,Buy,Market,10,,,200,Filled,,2026-09-22 09:35:01,2026-09-22 09:35:01,1,,,',
      'NASDAQ:AAPL,Sell,Limit,10,206,,,Cancelled,,2026-09-22 09:35:01,2026-09-22 10:55:44,2,,,',
      'NASDAQ:AAPL,Sell,Stop,10,,198,197.9,Filled,,2026-09-22 09:35:01,2026-09-22 10:55:44,3,,,'
    ]);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ side: 'long', stopLoss: 198, takeProfit: 206 });
    expect(diagnostics.order_levels).toEqual({ stops: 1, targets: 1 });
  });

  test('TradingView: legs placed with a limit entry that filled much later', async () => {
    const { trades } = await tv([
      'NASDAQ:AAPL,Sell,Limit,10,200,,200,Filled,,2026-09-22 09:35:00,2026-09-22 11:00:00,1,,,',
      'NASDAQ:AAPL,Buy,Take Profit,10,195,,195,Filled,,2026-09-22 09:35:00,2026-09-22 12:00:00,2,,,',
      'NASDAQ:AAPL,Buy,Stop Loss,10,,203,,Cancelled,,2026-09-22 09:35:00,2026-09-22 12:00:00,3,,,'
    ]);
    expect(trades[0]).toMatchObject({ side: 'short', stopLoss: 203, takeProfit: 195 });
  });

  test.each([
    ['moved to breakeven', 'Sell,Stop,10,,200,200,Filled,,2026-09-22 09:35:01,2026-09-22 10:00:00'],
    ['trailed into profit', 'Sell,Stop,10,,204,204,Filled,,2026-09-22 09:35:01,2026-09-22 10:00:00'],
    ['trailing stop', 'Sell,Trailing Stop,10,,198,198,Filled,,2026-09-22 09:35:01,2026-09-22 10:00:00'],
    ['placed long after the entry', 'Sell,Stop,10,,198,198,Filled,,2026-09-22 09:55:00,2026-09-22 10:00:00']
  ])('TradingView: no stop when it was %s', async (_name, row) => {
    const { trades } = await tv([
      'NASDAQ:AAPL,Buy,Market,10,,,200,Filled,,2026-09-22 09:35:01,2026-09-22 09:35:01,1,,,',
      `NASDAQ:AAPL,${row},2,,,`
    ]);
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].stopLoss).toBeUndefined();
  });

  test('TradingView: orders from an earlier trade, rejected orders and breakout entries are ignored', async () => {
    const { trades } = await tv([
      // Sell-stop breakout entry order, cancelled before the long was opened.
      'NASDAQ:AAPL,Sell,Stop,10,,197,,Cancelled,,2026-09-22 09:00:00,2026-09-22 09:30:00,1,,,',
      'NASDAQ:AAPL,Buy,Market,10,,,200,Filled,,2026-09-22 09:35:01,2026-09-22 09:35:01,2,,,',
      'NASDAQ:AAPL,Sell,Stop,10,,198,,Rejected,,2026-09-22 09:35:01,2026-09-22 09:35:01,3,,,',
      'NASDAQ:AAPL,Sell,Market,10,,,201,Filled,,2026-09-22 10:00:00,2026-09-22 10:00:00,4,,,',
      'NASDAQ:MSFT,Sell,Stop,10,,390,,Cancelled,,2026-09-22 09:35:01,2026-09-22 10:00:00,5,,,'
    ]);
    expect(trades).toHaveLength(1);
    expect(trades[0].stopLoss).toBeUndefined();
  });

  test('a position already stored keeps its own stop', async () => {
    const { trades } = await tv([
      'NASDAQ:AAPL,Buy,Market,10,,,200,Filled,,2026-09-22 09:35:01,2026-09-22 09:35:01,1,,,',
      'NASDAQ:AAPL,Sell,Stop,20,,190,190,Filled,,2026-09-22 09:35:01,2026-09-22 10:00:00,2,,,'
    ], {
      existingPositions: {
        AAPL: { id: 't1', side: 'long', quantity: 10, entryPrice: 200, entryTime: '2026-09-22T09:35:00', tradeDate: '2026-09-22', executions: [{ action: 'buy', quantity: 10, price: 200, datetime: '2026-09-22T09:35:00', orderId: '0', fees: 0 }] }
      }
    });
    expect(trades[0].isUpdate).toBe(true);
    expect(trades[0]).not.toHaveProperty('stopLoss');
  });

  test('merged trades average their stops, or have none if one had none', async () => {
    const rows = [
      'NASDAQ:AAPL,Buy,Market,10,,,200,Filled,,2026-09-22 09:35:01,2026-09-22 09:35:01,1,,,',
      'NASDAQ:AAPL,Sell,Stop,10,,198,198,Filled,,2026-09-22 09:35:01,2026-09-22 09:40:00,2,,,',
      'NASDAQ:AAPL,Buy,Market,30,,,202,Filled,,2026-09-22 09:45:00,2026-09-22 09:45:00,3,,,',
      'NASDAQ:AAPL,Sell,Market,30,,,203,Filled,,2026-09-22 09:50:00,2026-09-22 09:50:00,4,,,'
    ];
    const context = { tradeGroupingSettings: { enabled: true, timeGapMinutes: 60 } };
    const without = await tv(rows, context);
    expect(without.trades).toHaveLength(1);
    expect(without.trades[0].stopLoss).toBeNull();

    const both = await tv([...rows,
      'NASDAQ:AAPL,Sell,Stop,30,,200,,Cancelled,,2026-09-22 09:45:00,2026-09-22 09:50:00,5,,,'], context);
    expect(both.trades[0].stopLoss).toBe(199.5);
  });

  test('Tradovate: takes a stop untouched since the entry', async () => {
    const { trades } = await parseCSV(Buffer.from([TRADOVATE,
      tradovateRow({ id: 1, side: 'Buy', price: 7150, fill: '04/23/2026 10:00:00', at: '04/23/2026 10:00:00', type: 'Market' }),
      tradovateRow({ id: 2, side: 'Sell', status: 'Canceled', at: '04/23/2026 10:00:01', type: 'Stop', stop: 7140 }),
      tradovateRow({ id: 3, side: 'Sell', price: 7170, fill: '04/23/2026 10:20:00', at: '04/23/2026 10:00:01', type: 'Limit', limit: 7170 })
    ].join('\n')), 'tradovate', {});
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ side: 'long', stopLoss: 7140, takeProfit: 7170 });
  });

  test('Tradovate: Timestamp is the last change, so a stop tightened a minute later is not the original', async () => {
    const { trades } = await parseCSV(Buffer.from([TRADOVATE,
      tradovateRow({ id: 1, side: 'Buy', price: 7150, fill: '04/23/2026 10:00:00', at: '04/23/2026 10:00:00', type: 'Market' }),
      tradovateRow({ id: 2, side: 'Sell', price: 7149, fill: '04/23/2026 10:20:00', at: '04/23/2026 10:01:00', type: 'Stop', stop: 7149 })
    ].join('\n')), 'tradovate', {});
    expect(trades).toHaveLength(1);
    expect(trades[0].stopLoss).toBeUndefined();
  });
});
