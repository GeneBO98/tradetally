/**
 * Import interpretation bugs that produced wrong P&L: contracts read as shares,
 * shares read as contracts, mirrored shorts, costs counted twice, and fills
 * attached to the wrong position. P&L is checked on what Trade.create stores
 * (computeTradePnl over the parsed executions), not on the parser's own figure.
 *
 * Re-import cases load the stored rows back through getExistingContext and must
 * not write anything new, including for rows saved before these fixes.
 */
jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), logImport: jest.fn(), logWarn: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn().mockReturnValue(null), set: jest.fn(), del: jest.fn(), data: {} }));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));
jest.mock('../../src/models/BrokerConnection', () => ({ updateSyncLog: jest.fn(), updateStatus: jest.fn(), updateApiCredentials: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ hasBrokerSyncBetaAccess: jest.fn(async () => false) }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidateUserCache: jest.fn(), invalidate: jest.fn() }));

const db = require('../../src/config/database');
const { parseCSV } = require('../../src/utils/csvParser');
const { computeTradePnl } = require('../../src/services/pnlEngine');
const { getFuturesPointValue } = require('../../src/utils/futuresUtils');
const ibkrService = require('../../src/services/brokerSync/ibkrService');
const { buildExistingTradeIndex, classifyImportTrade } = require('../../src/utils/importDuplicateDetection');

const parse = async (lines, broker, context = {}) => (await parseCSV(Buffer.from(lines.join('\n')), broker, context)).trades;

function stored(trade) {
  const open = { action: trade.side === 'short' ? 'sell' : 'buy', quantity: trade.quantity, price: trade.entryPrice, datetime: trade.entryTime };
  const close = { action: trade.side === 'short' ? 'buy' : 'sell', quantity: trade.quantity, price: trade.exitPrice, datetime: trade.exitTime };
  return computeTradePnl({
    side: trade.side,
    instrumentType: trade.instrumentType || 'stock',
    contractSize: trade.contractSize,
    pointValue: trade.pointValue,
    fallbackCommission: trade.commission,
    fallbackFees: trade.fees,
    executions: trade.executions || trade.executionData || (trade.exitPrice != null ? [open, close] : [open])
  });
}
const pnl = trade => stored(trade).aggregate.pnl;

function row(trade, id, overrides = {}) {
  const { annotatedExecutions, aggregate } = stored(trade);
  const iso = value => (value == null ? null : new Date(value).toISOString());
  return {
    id, symbol: trade.symbol, side: trade.side, broker: trade.broker,
    quantity: String(aggregate.quantity), entry_price: String(trade.entryPrice),
    exit_price: trade.exitPrice != null ? String(trade.exitPrice) : null,
    entry_time: iso(trade.entryTime), exit_time: trade.exitPrice != null ? iso(trade.exitTime) : null,
    trade_date: trade.tradeDate, commission: String(trade.commission || 0),
    executions: JSON.parse(JSON.stringify(annotatedExecutions)),
    instrument_type: trade.instrumentType || 'stock',
    strike_price: trade.strikePrice != null ? trade.strikePrice.toFixed(4) : null,
    expiration_date: trade.expirationDate || null, option_type: trade.optionType || null,
    underlying_symbol: trade.underlyingSymbol || null, conid: null, account_identifier: trade.accountIdentifier || null,
    ...overrides
  };
}

/** Trades the import controller would write, given what is already stored. */
async function writes(lines, broker, rows, context = {}) {
  const copy = predicate => ({ rows: JSON.parse(JSON.stringify(rows.filter(predicate))) });
  db.query.mockImplementation(async sql => (/exit_price IS NULL\s+AND exit_time IS NULL/.test(sql)
    ? copy(item => item.exit_price == null)
    : copy(item => item.exit_price != null)));
  const existing = await ibkrService.getExistingContext('user-1');
  const trades = await parse(lines, broker, { ...existing, ...context });
  const index = buildExistingTradeIndex(rows);
  return trades.filter(trade => {
    if (trade.isUpdate && trade.existingTradeId) {
      const target = rows.find(item => item.id === trade.existingTradeId);
      return trade.executions.length !== target.executions.length;
    }
    const verdict = classifyImportTrade(trade, index);
    if (verdict.is_duplicate) return false;
    trade.existingTradeId = verdict.update_target?.id;
    return true;
  });
}

async function expectNothingNew(lines, broker, context = {}) {
  const first = await parse(lines, broker, context);
  expect(first.length).toBeGreaterThan(0);
  expect(await writes(lines, broker, first.map((trade, i) => row(trade, `t${i}`)), context)).toEqual([]);
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  db.query.mockReset().mockResolvedValue({ rows: [] });
});
afterEach(() => jest.restoreAllMocks());

const SCHWAB = 'Date,Action,Symbol,Description,Quantity,Price,Fees & Comm,Amount';
const SCHWAB_OPTION = [
  SCHWAB,
  '02/03/2026,Sell to Close,AAPL 03/20/2026 200.00 C,CALL APPLE INC,2,$3.50,$1.32,$698.68',
  '02/02/2026,Buy to Open,AAPL 03/20/2026 200.00 C,CALL APPLE INC,2,$2.00,$1.32,-$401.32'
];

describe('Schwab option symbols', () => {
  test('are valued per 100-share contract and saved under the underlying', async () => {
    const [trade, ...rest] = await parse(SCHWAB_OPTION, 'schwab');
    expect(rest).toEqual([]);
    expect(trade).toMatchObject({
      symbol: 'AAPL', side: 'long', quantity: 2, entryPrice: 2, exitPrice: 3.5,
      instrumentType: 'option', underlyingSymbol: 'AAPL', strikePrice: 200,
      expirationDate: '2026-03-20', optionType: 'call', contractSize: 100
    });
    expect(trade.pnl).toBeCloseTo(297.36, 8);
    expect(pnl(trade)).toBeCloseTo(297.36, 8);
  });

  test('realized gain/loss rows use the same multiplier', async () => {
    const [trade] = await parse([
      'Symbol,Quantity,Cost Per Share,Proceeds Per Share,Opened Date,Closed Date,Gain/Loss ($),Gain/Loss (%),Term,Wash Sale?',
      'AAPL 03/20/2026 200.00 P,2,$2.00,$3.50,02/02/2026,02/03/2026,$300.00,75%,Short Term,No'
    ], 'schwab');
    expect(trade).toMatchObject({ symbol: 'AAPL', instrumentType: 'option', optionType: 'put' });
    expect(pnl(trade)).toBeCloseTo(300, 8);
  });

  test.each(['America/New_York', undefined])('re-importing the file writes nothing (timezone %s)', async userTimezone => {
    await expectNothingNew(SCHWAB_OPTION, 'schwab', { userTimezone });
    await expectNothingNew([SCHWAB, SCHWAB_OPTION[2]], 'schwab', { userTimezone });
  });

  // Rows saved before the fix: full contract symbol, typed as a stock.
  const legacy = trade => ({
    symbol: 'AAPL 03/20/2026 200.00 C', instrument_type: 'stock', strike_price: null,
    expiration_date: null, option_type: null, underlying_symbol: null, id: trade
  });

  test('a file first imported before the fix is still recognised', async () => {
    const [closed] = await parse(SCHWAB_OPTION, 'schwab');
    expect(await writes(SCHWAB_OPTION, 'schwab', [row(closed, 't1', legacy('t1'))])).toEqual([]);
    const opening = [SCHWAB, SCHWAB_OPTION[2]];
    const [open] = await parse(opening, 'schwab');
    expect(await writes(opening, 'schwab', [row(open, 't1', legacy('t1'))])).toEqual([]);
  });

  test('a later close completes an open row saved before the fix', async () => {
    const [open] = await parse([SCHWAB, SCHWAB_OPTION[2]], 'schwab');
    const [update, ...rest] = await writes([SCHWAB, SCHWAB_OPTION[1]], 'schwab', [row(open, 't1', legacy('t1'))]);
    expect(rest).toEqual([]);
    expect(update).toMatchObject({ existingTradeId: 't1', symbol: 'AAPL', instrumentType: 'option', exitPrice: 3.5 });
    expect(pnl(update)).toBeCloseTo(297.36, 8);
  });

  test('another strike filled the same day is not mistaken for a duplicate', async () => {
    const lines = strike => [
      SCHWAB,
      `02/02/2026,Sell to Close,AAPL 03/20/2026 ${strike} C,CALL APPLE INC,1,$3.00,$0.66,$299.34`,
      `02/02/2026,Buy to Open,AAPL 03/20/2026 ${strike} C,CALL APPLE INC,1,$2.00,$0.66,-$200.66`
    ];
    const [first] = await parse(lines('200.00'), 'schwab');
    expect(await writes(lines('210.00'), 'schwab', [row(first, 't1')])).toHaveLength(1);
  });

  test.each([
    ['SPY 20 DEC 2026 $600 CALL', { underlyingSymbol: 'SPY', strikePrice: 600, expirationDate: '2026-12-20', optionType: 'call' }],
    ['AAPL DEC 19, 2026 1,250.00 PUT', { underlyingSymbol: 'AAPL', strikePrice: 1250, expirationDate: '2026-12-19', optionType: 'put' }],
    ['BRK.B 1/16/26 500 P', { underlyingSymbol: 'BRK.B', strikePrice: 500, expirationDate: '2026-01-16', optionType: 'put' }]
  ])('%s is an option', (symbol, expected) => {
    const { parseInstrumentData } = require('../../src/utils/csv/shared');
    expect(parseInstrumentData(symbol)).toMatchObject({ instrumentType: 'option', contractSize: 100, ...expected });
  });
});

describe('compact option symbols', () => {
  const { parseInstrumentData } = require('../../src/utils/csv/shared');
  const option = (underlyingSymbol, expirationDate, optionType, strikePrice, contractSize = 100) => ({
    instrumentType: 'option', underlyingSymbol, expirationDate, optionType, strikePrice, contractSize
  });

  test.each([
    ['PG251017C160', option('PG', '2025-10-17', 'call', 160)],
    ['SPXW240307C5150', option('SPXW', '2024-03-07', 'call', 5150)],
    ['-EBAY240419P50', option('EBAY', '2024-04-19', 'put', 50)],
    ['M240621P15', option('M', '2024-06-21', 'put', 15)],
    ['AAPL_2026-03-20_C200', option('AAPL', '2026-03-20', 'call', 200)],
    ['PG251017C162.5', option('PG', '2025-10-17', 'call', 162.5)],
    // OCC form: eight digits are thousandths of a dollar.
    ['GDX250801C00056500', option('GDX', '2025-08-01', 'call', 56.5)],
    ['-GDX250801C00056500', option('GDX', '2025-08-01', 'call', 56.5)],
    ['SEDG  250801P00025000', option('SEDG', '2025-08-01', 'put', 25)]
  ])('%s', (symbol, expected) => {
    expect(parseInstrumentData(symbol)).toEqual(expected);
  });

  test.each([
    ['MNQ 260612P29640', 'MNQ', 2], ['MES 260612P6000', 'MES', 5], ['MES260612P6000', 'MES', 5],
    ['MES 260612P06000000', 'MES', 5], ['MES 12JUN26 6000 PUT', 'MES', 5], ['M2K 260612P2200', 'M2K', 5],
    ['6E 260612P1.1', '6E', 125000], ['MYM 260612P44000', 'MYM', 0.5],
    ['ESM6 260612P6000', 'ESM6', 50], ['ESH7 261218P6000', 'ESH7', 50], ['CLN26 260612P70', 'CLN26', 1000]
  ])('%s is an option on a future', (symbol, underlying, contract_size) => {
    expect(parseInstrumentData(symbol)).toMatchObject({ instrumentType: 'option', underlyingSymbol: underlying, contractSize: contract_size });
  });

  test.each(['ES 260612P60', 'CL260612C90', 'MCD 260612C300', 'SI 260612C20', 'CLF1 260612C10'])(
    '%s stays a 100-share option, unless the broker calls it a future', symbol => {
      expect(parseInstrumentData(symbol).contractSize).toBe(100);
      expect(parseInstrumentData(symbol, { is_future: true }).contractSize).not.toBe(100);
    }
  );

  test.each(['AB241399C10', 'AB241399C00010000', 'AAA 99JAN26 99 C', 'ABC 10XYZ25 5 C', 'AAPL_2026-13-20_C200', 'PG251017X160', 'ABCDEFG251017C160', 'PG251017C1234567', '-ESM6', '-AAPL'])('%s is not an option', symbol => {
    expect(parseInstrumentData(symbol)).toEqual({ instrumentType: 'stock' });
  });

  const fills = symbol => [
    'Symbol,Date,Side,Quantity,Price', `${symbol},2026-02-02 10:00:00,Buy,2,3`, `${symbol},2026-02-03 10:00:00,Sell,2,4.5`
  ];

  test.each([['PG260320C160', 300], ['-EBAY260320P50', 300], ['MNQ 260612P29640', 6], ['MES 260612P6000', 15]])(
    '%s is stored with the right P&L', async (symbol, expected) => {
      const [trade, ...rest] = await parse(fills(symbol), 'generic');
      expect(rest).toEqual([]);
      expect(pnl(trade)).toBeCloseTo(expected, 8);
    }
  );

  test.each(['PG260320C160', '-EBAY260320P50', 'MNQ 260612P29640'])('%s rows saved as stock are not imported again', async symbol => {
    const as_stock = {
      symbol, instrument_type: 'stock', strike_price: null, expiration_date: null, option_type: null, underlying_symbol: null
    };
    for (const lines of [fills(symbol), fills(symbol).slice(0, 2)]) {
      await expectNothingNew(lines, 'generic');
      const [trade] = await parse(lines, 'generic');
      expect(await writes(lines, 'generic', [row(trade, 't1', as_stock)])).toEqual([]);
    }
    const [open] = await parse(fills(symbol).slice(0, 2), 'generic');
    const closing = [fills(symbol)[0], fills(symbol)[2]];
    expect(await writes(closing, 'generic', [row(open, 't1', as_stock)])).toMatchObject([{ existingTradeId: 't1', instrumentType: 'option' }]);
  });

  test('a multiplier the database cannot hold is reported instead of rounded', async () => {
    const result = await parseCSV(Buffer.from(fills('MYM 260612P44000').join('\n')), 'generic', {});
    expect(result.trades).toEqual([]);
    expect(result.diagnostics.skippedReasons).toEqual([expect.objectContaining({ reason: expect.stringMatching(/0\.5 per point/) })]);
  });
});

describe('newest-first files without clock times', () => {
  const FIDELITY = 'Run Date,Action,Symbol,Description,Type,Quantity,Price ($),Commission ($),Fees ($),Accrued Interest ($),Amount ($),Settlement Date';

  test('a Schwab day trade listed newest first stays long', async () => {
    const lines = [
      SCHWAB,
      '02/03/2026,Buy,MSFT,MICROSOFT,1,$400.00,,-$400.00',
      '02/02/2026,Sell,AAPL,APPLE INC,10,$105.00,,$1050.00',
      '02/02/2026,Buy,AAPL,APPLE INC,10,$100.00,,-$1000.00'
    ];
    const trade = (await parse(lines, 'schwab')).find(item => item.symbol === 'AAPL');
    expect(trade).toMatchObject({ side: 'long', entryPrice: 100, exitPrice: 105 });
    expect(pnl(trade)).toBeCloseTo(50, 8);
    await expectNothingNew(lines, 'schwab');
  });

  test('a single-day Schwab file is read from its open and close labels', async () => {
    const newest = [
      SCHWAB,
      '02/02/2026,Buy to Close,AAPL 03/20/2026 200.00 C,CALL,1,$1.00,,-$100.00',
      '02/02/2026,Sell to Open,AAPL 03/20/2026 200.00 C,CALL,1,$2.00,,$200.00'
    ];
    for (const lines of [newest, [SCHWAB, newest[2], newest[1]]]) {
      const [trade] = await parse(lines, 'schwab');
      expect(trade).toMatchObject({ side: 'short', entryPrice: 2, exitPrice: 1 });
      expect(pnl(trade)).toBeCloseTo(100, 8);
    }
  });

  test('an oldest-first Schwab file keeps its order', async () => {
    const [trade] = (await parse([
      SCHWAB,
      '02/02/2026,Sell Short,AAPL,APPLE INC,10,$105.00,,$1050.00',
      '02/02/2026,Buy,AAPL,APPLE INC,10,$100.00,,-$1000.00',
      '02/03/2026,Buy,MSFT,MICROSOFT,1,$400.00,,-$400.00'
    ], 'schwab')).filter(item => item.symbol === 'AAPL');
    expect(trade).toMatchObject({ side: 'short', entryPrice: 105, exitPrice: 100 });
  });

  test('a file whose trades were saved in reversed order is still recognised', async () => {
    const lines = [
      SCHWAB,
      '02/03/2026,Buy,MSFT,MICROSOFT,1,$400.00,,-$400.00',
      '02/02/2026,Sell,AAPL,APPLE INC,10,$105.00,,$1050.00',
      '02/02/2026,Sell,AAPL,APPLE INC,5,$104.00,,$520.00',
      '02/02/2026,Buy,AAPL,APPLE INC,15,$100.00,,-$1500.00'
    ];
    const at = second => `2026-02-02T09:30:0${second}`;
    const reversed = row({
      symbol: 'AAPL', side: 'short', broker: 'schwab', quantity: 15, entryPrice: 104.67, exitPrice: 100,
      entryTime: at(0), exitTime: at(2), tradeDate: '2026-02-02',
      executions: [
        { action: 'sell', quantity: 10, price: 105, datetime: at(0) },
        { action: 'sell', quantity: 5, price: 104, datetime: at(1) },
        { action: 'buy', quantity: 15, price: 100, datetime: at(2) }
      ]
    }, 't1');
    expect((await writes(lines, 'schwab', [reversed])).map(trade => trade.symbol)).toEqual(['MSFT']);
  });

  test('a Fidelity day trade listed newest first stays long', async () => {
    const lines = [
      FIDELITY,
      '02/03/2026,YOU BOUGHT MICROSOFT,MSFT,MICROSOFT,Cash,1,400,,,,-400,02/04/2026',
      '02/02/2026,YOU SOLD APPLE INC,AAPL,APPLE INC,Cash,-10,105,,,,1050,02/03/2026',
      '02/02/2026,YOU BOUGHT APPLE INC,AAPL,APPLE INC,Cash,10,100,,,,-1000,02/03/2026'
    ];
    const trade = (await parse(lines, 'fidelity')).find(item => item.symbol === 'AAPL');
    expect(trade).toMatchObject({ side: 'long', entryPrice: 100, exitPrice: 105 });
    await expectNothingNew(lines, 'fidelity');
  });
});

describe('listed tickers shaped like futures contracts', () => {
  const IBKR = 'AssetClass,Symbol,UnderlyingSymbol,Multiplier,Buy/Sell,Date/Time,Quantity,Price,Commission';

  test.each(['PAH3', 'HEN3', 'SIX2', 'SRT3'])('IBKR shares of %s are not multiplied', async symbol => {
    const [trade] = await parse([
      IBKR,
      `STK,${symbol},,1,BUY,20260202;100000,10,70,-1`,
      `STK,${symbol},,1,SELL,20260203;100000,-10,72,-1`
    ], 'ibkr');
    expect(trade.instrumentType).toBe('stock');
    expect(pnl(trade)).toBeCloseTo(18, 8);
  });

  test('the broker label also wins for a symbol that is a real contract', async () => {
    const [trade] = await parse([
      IBKR,
      'STK,ESM6,,1,BUY,20260202;100000,10,70,0',
      'STK,ESM6,,1,SELL,20260203;100000,-10,72,0'
    ], 'ibkr');
    expect(pnl(trade)).toBeCloseTo(20, 8);
  });

  test('IBKR futures of the same name keep their multiplier', async () => {
    const [trade] = await parse([
      IBKR,
      'FUT,PAH3,PA,100,BUY,20230102;100000,1,1700,0',
      'FUT,PAH3,PA,100,SELL,20230103;100000,-1,1701,0'
    ], 'ibkr');
    expect(trade).toMatchObject({ instrumentType: 'future', contractMonth: '03', pointValue: 100 });
    expect(pnl(trade)).toBeCloseTo(100, 8);
  });

  test('generic rows of such tickers are shares', async () => {
    const [trade] = await parse([
      'Symbol,Date,Side,Quantity,Price',
      'PAH3,2026-02-02 10:00:00,Buy,10,70',
      'PAH3,2026-02-03 10:00:00,Sell,10,72'
    ], 'generic');
    expect(trade.instrumentType || 'stock').toBe('stock');
    expect(pnl(trade)).toBeCloseTo(20, 8);
  });

  test('rows saved as futures before the fix are not imported again', async () => {
    const lines = ['Symbol,Entry Date,Exit Date,Side,Quantity,Entry Price,Exit Price', 'PAH3,2026-02-02 10:00:00,2026-02-03 10:00:00,Buy,10,70,72'];
    const [trade] = await parse(lines, 'generic');
    expect(trade.instrumentType || 'stock').toBe('stock');
    expect(await writes(lines, 'generic', [row(trade, 't1', { instrument_type: 'future' })])).toEqual([]);
  });

  test.each([
    ['ESZ5', 'ES'], ['MESZ25', 'MES'], ['6EZ5', '6E'], ['M2KM6', 'M2K'], ['CLF30', 'CL'], ['ESH98', 'ES'],
    ['/PAH3', 'PA'], ['CME:ESH2026', 'ES'], ['SIH6', 'SI'], ['HEN6', 'HE'], ['FDXMZ5', 'FDXM']
  ])('%s is still a contract', (symbol, root) => {
    const { parseInstrumentData } = require('../../src/utils/csv/shared');
    expect(parseInstrumentData(symbol)).toMatchObject({ instrumentType: 'future', underlyingAsset: root });
  });

  test.each(['UN01', 'KLBN11', 'ESZ73', 'SIX3'])('%s is a share', symbol => {
    const { parseInstrumentData } = require('../../src/utils/csv/shared');
    expect(parseInstrumentData(symbol)).toEqual({ instrumentType: 'stock' });
  });
});

test('full-size copper is 25,000 pounds and the micro 2,500', () => {
  expect(getFuturesPointValue('HG')).toBe(25000);
  expect(getFuturesPointValue('MHG')).toBe(2500);
});

describe('TradingView performance export', () => {
  const HEADER = 'symbol,_priceFormat,_priceFormatType,_tickSize,buyFillId,sellFillId,qty,buyPrice,sellPrice,pnl,boughtTimestamp,soldTimestamp,duration';
  const LONG = 'MESH6,-2,0,0.25,1,2,1,6000,6010,$50.00,02/26/2026 09:12:07,02/26/2026 09:20:00,7min';
  const SHORT = 'MESH6,-2,0,0.25,4,3,1,6005,6020,$75.00,02/26/2026 10:30:00,02/26/2026 10:00:00,30min';
  const LOSING_SHORT = 'MESH6,-2,0,0.25,6,5,1,6040,6020,$(100.00),02/26/2026 11:30:00,02/26/2026 11:00:00,30min';

  test('the earlier fill opens the position', async () => {
    const trades = await parse([HEADER, LONG, SHORT, LOSING_SHORT], 'tradingview_performance', { tradeGroupingSettings: { enabled: false } });
    expect(trades.map(trade => [trade.side, trade.entryPrice, trade.exitPrice, trade.entryTime, pnl(trade)])).toEqual([
      ['long', 6000, 6010, '2026-02-26T09:12:07', 50],
      ['short', 6020, 6005, '2026-02-26T10:00:00', 75],
      ['short', 6020, 6040, '2026-02-26T11:00:00', -100]
    ]);
  });

  test('re-importing writes nothing, also for shorts saved as reversed longs', async () => {
    const lines = [HEADER, LONG, SHORT, LOSING_SHORT];
    await expectNothingNew(lines, 'tradingview_performance');

    const leg = (entryTime, entryPrice, exitTime, exitPrice) => ({
      entryTime: `2026-02-26T${entryTime}`, entryPrice, exitTime: `2026-02-26T${exitTime}`, exitPrice, quantity: 1, side: 'long'
    });
    const legs = [
      leg('09:12:07', 6000, '09:20:00', 6010), leg('10:30:00', 6005, '10:00:00', 6020), leg('11:30:00', 6040, '11:00:00', 6020)
    ];
    const legacy = (executions, id) => row({
      symbol: 'MESH6', side: 'long', broker: 'tradingview', instrumentType: 'future', pointValue: 5,
      quantity: executions.length, entryPrice: executions[0].entryPrice, exitPrice: executions[0].exitPrice,
      entryTime: executions[0].entryTime, exitTime: executions.at(-1).exitTime, tradeDate: '2026-02-26', executions
    }, id);
    // Grouped by the wrong entry times, so the shorts can sit in any row.
    expect(await writes(lines, 'tradingview_performance', [legacy(legs, 'a')])).toEqual([]);
    expect(await writes(lines, 'tradingview_performance', [legacy(legs.slice(0, 2), 'a'), legacy(legs.slice(2), 'b')])).toEqual([]);
  });
});

describe('an option and shares of the same ticker', () => {
  const at = '2026-01-05T15:00:00.000Z';
  const shares = row({
    symbol: 'AAPL', side: 'long', broker: 'x', quantity: 100, entryPrice: 190, entryTime: at, tradeDate: '2026-01-05',
    executions: [{ action: 'buy', quantity: 100, price: 190, datetime: at, commission: 0, fees: 0 }]
  }, 'shares');
  const TASTY = 'Date,Type,Action,Symbol,Instrument Type,Description,Value,Quantity,Average Price,Commissions,Fees,Root Symbol,Underlying Symbol,Expiration Date,Strike Price,Call or Put';
  const covered = {
    tastytrade: [
      TASTY,
      '02/02/2026,Trade,Sell to Open,AAPL  260320C00200000,Equity Option,call,300.00,1,300.00,0.00,0.00,AAPL,AAPL,3/20/26,200,CALL',
      '02/03/2026,Trade,Buy to Close,AAPL  260320C00200000,Equity Option,call,-100.00,1,-100.00,0.00,0.00,AAPL,AAPL,3/20/26,200,CALL'
    ],
    webull: [
      'Name,Symbol,Side,Status,Filled,Total Qty,Price,Avg Price,Time-in-Force,Placed Time,Filled Time',
      'AAPL,AAPL260320C00200000,Sell,Filled,1,1,@3.00,3.00,DAY,02/02/2026 10:00:00 EST,02/02/2026 10:00:00 EST',
      'AAPL,AAPL260320C00200000,Buy,Filled,1,1,@1.00,1.00,DAY,02/03/2026 10:00:00 EST,02/03/2026 10:00:00 EST'
    ],
    firstrade: [
      'Symbol,Quantity,Price,Action,Description,TradeDate,SettledDate,Interest,Amount,Commission,Fee,CUSIP,RecordType',
      ',-1.00,3.00,SELL,CALL AAPL 03/20/26 200 APPLE INC,2026-02-02,2026-02-03,0.00,300.00,0.00,0.00,,Trade',
      ',1.00,1.00,BUY,CALL AAPL 03/20/26 200 APPLE INC,2026-02-03,2026-02-04,0.00,-100.00,0.00,0.00,,Trade'
    ],
    papermoney: [
      'Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type',
      '2/2/26 10:00:00,SINGLE,SELL,-1,TO OPEN,AAPL,20 MAR 26,200,CALL,3.00,3.00,LMT',
      '2/3/26 10:00:00,SINGLE,BUY,1,TO CLOSE,AAPL,20 MAR 26,200,CALL,1.00,1.00,LMT'
    ],
    questrade: [
      'Symbol,Action,Fill Qty,Fill Price,Exec Time,Commission,Currency,Option',
      'AAPL20Mar26C200.00,Sell,1,3.00,02/02/2026 10:00:00,0,USD,Call',
      'AAPL20Mar26C200.00,Buy,1,1.00,02/03/2026 10:00:00,0,USD,Call'
    ],
    generic: [
      'Symbol,Date,Side,Quantity,Price',
      'AAPL260320C00200000,2026-02-02 10:00:00,Sell,1,3.00',
      'AAPL260320C00200000,2026-02-03 10:00:00,Buy,1,1.00'
    ]
  };

  test.each(Object.keys(covered))('%s: a covered call does not touch the open shares', async broker => {
    const result = await writes(covered[broker], broker, [shares]);
    expect(result).toHaveLength(1);
    expect(result[0].existingTradeId).toBeUndefined();
    expect(result[0]).toMatchObject({ side: 'short', instrumentType: 'option' });
    expect(pnl(result[0])).toBeCloseTo(200, 6);
  });

  test.each(Object.keys(covered))('%s: a close in a later file finds the open contract', async broker => {
    const [header, opening, closing] = covered[broker];
    const [open] = await parse([header, opening], broker);
    const result = await writes([header, closing], broker, [shares, row(open, 'call')]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ existingTradeId: 'call', side: 'short' });
    expect(pnl(result[0])).toBeCloseTo(200, 6);
  });

  test.each(Object.keys(covered))('%s: re-importing an open or closed contract writes nothing', async broker => {
    const [header, opening] = covered[broker];
    const context = { userTimezone: 'America/New_York' };
    await expectNothingNew([header, opening], broker, context);
    await expectNothingNew(covered[broker], broker, context);
  });
});

test('a TradingView future stored without its exchange is closed by a later file', async () => {
  const header = 'Symbol,Side,Type,Qty,Fill Price,Commission,Placing Time,Closing Time,Order ID,Leverage';
  const buy = 'CME_MINI:MESH2026,Buy,Market,1,6000,1,2026-02-02 10:00:00,2026-02-02 10:00:00,1,';
  const sell = 'CME_MINI:MESH2026,Sell,Market,1,6010,1,2026-02-03 10:00:00,2026-02-03 10:00:00,2,';
  const [open] = await parse([header, buy], 'tradingview');
  const result = await writes([header, sell], 'tradingview', [row(open, 'open')]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ existingTradeId: 'open' });
  expect(pnl(result[0])).toBeCloseTo(48, 6);
});

describe('MetaTrader 5 history', () => {
  const lines = [
    'Report Cronistorico dei Trade;;;;;;;;;;;;;;',
    'Ora;Posizione;Simbolo;Tipo;Volume;Prezzo;S / L;T / P;Ora;Prezzo;Commissioni;Swap;Profitto;;',
    '2026.04.30 09:00:00;1;EURUSD;buy;0.10;1,10000;;;2026.04.30 10:00:00;1,11000;-1,20;2,00;100,00;;',
    '2026.04.30 11:00:00;2;US100.cash;sell;1.00;20 000,00;;;2026.04.30 12:00:00;19 990,00;0,00;-3,00;200,00;;'
  ];

  test("keeps the broker's profit, and a received swap is income", async () => {
    const [forex, index] = await parse(lines, 'auto');
    expect(forex).toMatchObject({ quantity: 10000, instrumentType: 'forex', commission: 1.2, fees: -2 });
    expect(pnl(forex)).toBeCloseTo(100.8, 8);
    expect(forex.pnl).toBeCloseTo(100.8, 8);
    expect(stored(forex).aggregate.pnl_percent).toBeCloseTo(100.8 / 11000 * 100, 6);
    expect(pnl(index)).toBeCloseTo(197, 8);
  });

  test('re-importing writes nothing, also for rows saved as shares', async () => {
    await expectNothingNew(lines, 'auto');
    const legacy = (await parse(lines, 'auto')).map((trade, i) => row({ ...trade, quantity: 0.1, executions: undefined }, `t${i}`, { instrument_type: 'stock' }));
    expect(await writes(lines, 'auto', legacy)).toEqual([]);
  });
});

describe('custom mapping costs', () => {
  const mapping = {
    mapping_name: 'Costs', symbol_column: 'Sym', quantity_column: 'Qty', entry_price_column: 'In', exit_price_column: 'Out', entry_date_column: 'Day'
  };
  const run = async (columns, values, extra) => {
    const [trade] = await parse([`Sym,Day,Qty,In,Out,${columns}`, `AAPL,2026-02-02,10,100,105,${values}`], 'generic', { customMapping: { ...mapping, ...extra } });
    return pnl({ ...trade, exitTime: trade.exitTime || trade.entryTime });
  };

  test('a fees column alone is charged once', async () => {
    expect(await run('Costs', '1.67', { fees_column: 'Costs' })).toBeCloseTo(48.33, 8);
  });
  test('costs written as negative amounts reduce P&L', async () => {
    expect(await run('Comm,Fee', '-1.00,-0.50', { commission_column: 'Comm', fees_column: 'Fee' })).toBeCloseTo(48.5, 8);
  });
});

test('a reversal fill pays its commission once', async () => {
  const trades = await parse([
    'Symbol,Date,Side,Quantity,Price,Commission,Fees',
    'AAPL,2026-02-02 10:00:00,Buy,10,100,1.00,0.10',
    'AAPL,2026-02-02 11:00:00,Sell,30,105,3.00,0.30',
    'AAPL,2026-02-02 12:00:00,Buy,20,104,2.00,0.20'
  ], 'generic', { tradeGroupingSettings: { enabled: false } });
  expect(trades.map(trade => [trade.side, trade.quantity])).toEqual([['long', 10], ['short', 20]]);
  expect(pnl(trades[0])).toBeCloseTo(50 - 2.2, 8);
  expect(pnl(trades[1])).toBeCloseTo(20 - 4.4, 8);
});

test('trades in different accounts are never grouped together', async () => {
  const trades = await parse([
    'Symbol,Account,Entry Date,Exit Date,Side,Quantity,Entry Price,Exit Price',
    'AAPL,ACCT1111,2026-02-02 10:00:00,2026-02-02 10:30:00,Buy,10,100,105',
    'AAPL,ACCT2222,2026-02-02 10:05:00,2026-02-02 10:35:00,Buy,10,101,104'
  ], 'generic');
  expect(trades).toHaveLength(2);
  expect(new Set(trades.map(trade => trade.accountIdentifier)).size).toBe(2);
});

test('fills in different accounts are never matched against each other', async () => {
  const trades = await parse([
    'Symbol,Account,Date,Side,Quantity,Price',
    'AAPL,ACCT1111,2026-02-02 10:00:00,Buy,10,100',
    'AAPL,ACCT2222,2026-02-02 10:05:00,Sell,10,101'
  ], 'generic');
  expect(trades.map(trade => [trade.side, trade.exitPrice ?? null]).sort()).toEqual([['long', null], ['short', null]]);
});
