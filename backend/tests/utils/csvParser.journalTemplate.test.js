const { parseCSV } = require('../../src/utils/csv');

// Header row of the Excel journal offered at
// /blog/excel-trading-journal/, which people fill in and upload.
const HEADER = 'Trade ID,Date In,Date Out,Symbol,Direction,Entry,Exit,Quantity,Fees,Initial Stop,Status,Setup,Market Condition,Time Bucket,Execution Grade,Psychology,Gross P&L,Net P&L,Position Value,Initial Risk $,Return %,R-Multiple,Running Equity,Equity Peak,Drawdown';
const parse = (rows, context = {}) => parseCSV(Buffer.from([HEADER, ...rows].join('\n') + '\n'), 'auto', context);

describe('Excel journal template', () => {
  let log;
  beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => log.mockRestore());

  test('imports closed trades with prices, fees, stop and setup', async () => {
    const { trades } = await parse([
      '1,2026-06-01,2026-06-02,AAPL,Long,150,155,20,2,145,Closed,Breakout,Trend,Open,Planned,Calm,100,98,3000,100,0.03,0.98,98,98,0',
      '2,2026-06-02,2026-06-03,AMD,Short,100,102,15,2,104,Closed,Fade,,,,,-30,-32,,,,,,,'
    ]);
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({
      symbol: 'AAPL', side: 'long', tradeDate: '2026-06-01', entryPrice: 150, exitPrice: 155,
      quantity: 20, fees: 2, stopLoss: 145, pnl: 98, setup: 'Breakout'
    });
    expect(trades[1]).toMatchObject({ symbol: 'AMD', side: 'short', pnl: -32, setup: 'Fade' });
  });

  test('keeps a trade that is still open', async () => {
    const { trades } = await parse([
      '1,2026-06-01,2026-06-02,AAPL,Long,150,155,20,2,145,Closed,Breakout,,,,,100,98,,,,,,,',
      '2,2026-06-04,,MSFT,Long,300,,8,1,290,Open,Pullback,,,,,,,,,,,,,'
    ]);
    const open = trades.find(trade => trade.symbol === 'MSFT');
    expect(open).toMatchObject({ entryPrice: 300, quantity: 8, setup: 'Pullback' });
    expect(open.exitTime).toBeNull();
  });

  test('ignores the unused rows without reporting them as failures', async () => {
    const { trades, diagnostics } = await parse([
      '1,2026-06-01,2026-06-02,AAPL,Long,150,155,20,2,145,Closed,Breakout,,,,,100,98,,,,,,,',
      ',,,,,,,,,,,,,,,,0,0,0,0,0,0,98,98,0',
      ',,,,,,,,,,,,,,,,0,0,0,0,0,0,98,98,0'
    ]);
    expect(trades).toHaveLength(1);
    expect(diagnostics.invalidRows).toBe(0);
  });

  test('leaves other spreadsheets alone', async () => {
    const csv = 'Symbol,Side,Entry Time,Exit Time,Quantity,Entry Price,Exit Price,Entry,Setup\nAAPL,Long,2026-06-01 10:00:00,2026-06-01 10:45:00,20,150,155,999,Gap\n';
    const { trades } = await parseCSV(Buffer.from(csv), 'auto', {});
    expect(trades[0].entryPrice).toBe(150);
    expect(trades[0].setup).toBeUndefined();
  });
});
