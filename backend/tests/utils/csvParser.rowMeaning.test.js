// Rows whose order or action decides whether a position is long or short.
const { parseCSV } = require('../../src/utils/csvParser');

const parse = async (text, broker = 'auto') => (await parseCSV(Buffer.from(text), broker, {})).trades;
const summary = trades => trades.map(trade => [trade.side, Number(trade.quantity), trade.entryPrice, trade.exitPrice]);

beforeAll(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
afterAll(() => jest.restoreAllMocks());

const ACTIVITIES = [
  '2026-03-03 12:00:00 AM,2026-03-04 12:00:00 AM,Buy,ABC,ABC INC,50,10,-500,0,-500,USD,1,Trades,Margin',
  '2026-03-04 12:00:00 AM,2026-03-05 12:00:00 AM,Sell,ABC,ABC INC,-50,10.5,525,0,525,USD,1,Trades,Margin',
  '2026-03-05 12:00:00 AM,2026-03-06 12:00:00 AM,Buy,ABC,ABC INC,100,11,-1100,0,-1100,USD,1,Trades,Margin',
  '2026-03-05 12:00:00 AM,2026-03-06 12:00:00 AM,Sell,ABC,ABC INC,-100,12,1200,0,1200,USD,1,Trades,Margin'
];

test.each([['oldest', ACTIVITIES], ['newest', [...ACTIVITIES].reverse()]])(
  'a Questrade activity file listed %s first gives long day trades', async (_, rows) => {
    const header = 'Transaction Date,Settlement Date,Action,Symbol,Description,Quantity,Price,Gross Amount,Commission,Net Amount,Currency,Account #,Activity Type,Account Type';
    const trades = await parse([header, ...rows].join('\n'), 'questrade');
    expect(summary(trades)).toEqual([['long', 50, 10, 10.5], ['long', 100, 11, 12]]);
  });

const TRADING212 = 'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total,Currency (Total)';

test('Trading 212 split rows restate earlier buys and are not trades', async () => {
  const [trade, ...others] = await parse(`${TRADING212}
Market buy,2026-05-12 14:30:00,US0000000001,ACME,Acme,3000,0.10,USD,1,300,USD
Stock split close,2026-05-20 08:00:00,US0000000001,ACME,Acme,3000,0.11,USD,1,330,USD
Stock split open,2026-05-20 08:00:00,US0000000001,ACME,Acme,100,3.30,USD,1,330,USD
Market sell,2026-05-21 14:30:00,US0000000001,ACME,Acme,100,4,USD,1,400,USD`);
  expect(others).toEqual([]);
  expect(trade).toMatchObject({ side: 'long' });
  expect(Number(trade.quantity)).toBeCloseTo(100, 6);
  expect(trade.pnl).toBeCloseTo(100, 6);
  expect(trade.executions[0]).toMatchObject({ split: { events: [{ date: '2026-05-20' }], original: { quantity: 3000, price: 0.1 } } });
});

test('a TransactionType column decides buys and sells', async () => {
  const trades = await parse(`Transaction Date,Symbol,Quantity,Price,Amount,Commission,TransactionType
2026-01-05,XYZ,10,5,-50,1,Buy
2026-01-06,XYZ,10,6,60,1,Sell`);
  expect(summary(trades)).toEqual([['long', 10, 5, 6]]);
});
