jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/utils/finnhub', () => ({}));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn().mockReturnValue(null), set: jest.fn(), del: jest.fn(), data: {} }));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({ convertTradeToUSD: jest.fn(trade => trade), userHasProAccess: jest.fn().mockResolvedValue(false) }));

const { parseCSV, parseInstrumentData } = require('../../src/utils/csvParser');

const parse = (csv, broker) => parseCSV(Buffer.from(csv), broker, { tradeGroupingSettings: { enabled: false } });
const TOS_STATEMENT = [
  'Account Statement for 123456789 (Main) since 12/1/26 through 12/11/26',
  '',
  'Cash Balance',
  'DATE,TIME,TYPE,REF #,DESCRIPTION,Misc Fees,Commissions & Fees,AMOUNT,BALANCE',
  '12/10/26,09:45:12,TRD,="1001",BOT +1 VERTICAL SPY 100 (Weeklys) 20 DEC 26 600/605 CALL @1.55,,-1.30,-155.00,"10,000.00"',
  '12/11/26,10:00:05,TRD,="1002",SOLD -1 VERTICAL SPY 100 (Weeklys) 20 DEC 26 600/605 CALL @2.10,-0.02,-1.30,210.00,"10,055.00"',
  '12/11/26,10:05:00,TRD,="1003",BOT +1 DIAGONAL QQQ 100 20 DEC 26/27 DEC 26 500/505 PUT @.80,,-1.30,-80.00,"9,975.00"',
  '',
  'Account Trade History',
  ',Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type',
  ',12/11/26 10:00:06,VERTICAL,SELL,-1,TO CLOSE,SPY,20 DEC 26,600,CALL,6.20,2.10,LMT',
  ',,,BUY,+1,TO CLOSE,SPY,20 DEC 26,605,CALL,4.10,CREDIT,',
  ',12/10/26 09:45:13,VERTICAL,BUY,+1,TO OPEN,SPY,20 DEC 26,600,CALL,5.10,1.55,LMT',
  ',,,SELL,-1,TO OPEN,SPY,20 DEC 26,605,CALL,3.55,DEBIT,'
].join('\n');

const summarize = trades => trades.map(t => ({
  symbol: t.symbol, side: t.side, quantity: t.quantity, entryPrice: t.entryPrice, exitPrice: t.exitPrice, instrumentType: t.instrumentType
}));

describe('November–December 2026 production import failures', () => {
  test('thinkorswim spreads are split into legs from Account Trade History', async () => {
    // Large statements push Account Trade History past the auto-detect scan,
    // so they reach the thinkorswim (Cash Balance) parser, not paperMoney.
    const filler = Array.from({ length: 2100 }, (_, i) => `12/09/26,08:00:00,BAL,,Cash balance ${i},,,0.00,"10,000.00"`);
    const statement = TOS_STATEMENT.replace('BALANCE\n', 'BALANCE\n' + filler.join('\n') + '\n');
    const result = await parse(statement, 'auto');

    expect(result.diagnostics.detectedBroker).toBe('thinkorswim');
    expect(summarize(result.trades)).toEqual([
      { symbol: 'SPY', side: 'long', quantity: 1, entryPrice: 5.1, exitPrice: 6.2, instrumentType: 'option' },
      { symbol: 'SPY', side: 'short', quantity: 1, entryPrice: 3.55, exitPrice: 4.1, instrumentType: 'option' }
    ]);
    expect(result.trades.map(t => t.strikePrice)).toEqual([600, 605]);
    // Opening (1.30) and closing (1.32) fees split evenly across both legs.
    expect(result.trades[0].commission).toBeCloseTo(1.31, 8);
    expect(result.trades[0].pnl).toBeCloseTo(108.69, 8);
    // The diagonal has no trade-history legs, so it is reported, not guessed.
    expect(result.diagnostics.reason_breakdown).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining('Multi-leg option spread (DIAGONAL) could not be split into legs')
    }));
  });

  test('thinkorswim pairs each spread row with the legs that net to its price', async () => {
    // Two SPY verticals 30 seconds apart; the trade history lists them in the
    // opposite order. Strikes and net price decide the pairing, not proximity.
    const filler = Array.from({ length: 2100 }, (_, i) => `12/09/26,08:00:00,BAL,,Cash balance ${i},,,0.00,"10,000.00"`);
    const statement = [
      'Cash Balance',
      'DATE,TIME,TYPE,REF #,DESCRIPTION,Misc Fees,Commissions & Fees,AMOUNT,BALANCE',
      ...filler,
      '12/10/26,09:45:00,TRD,="2001",BOT +1 VERTICAL SPY 100 20 DEC 26 600/605 CALL @1.55,,,-155.00,"10,000.00"',
      '12/10/26,09:45:30,TRD,="2002",BOT +2 VERTICAL SPY 100 20 DEC 26 610/615 CALL @1.20,,,-240.00,"9,760.00"',
      '12/10/26,09:46:00,TRD,="2003",BOT +1 VERTICAL QQQ 100 20 DEC 26 500/505 CALL @9.99,,,-999.00,"8,761.00"',
      '',
      'Account Trade History',
      ',Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type',
      ',12/10/26 09:45:01,VERTICAL,BUY,+2,TO OPEN,SPY,20 DEC 26,610,CALL,3.00,1.20,LMT',
      ',,,SELL,-2,TO OPEN,SPY,20 DEC 26,615,CALL,1.80,DEBIT,',
      ',12/10/26 09:45:02,VERTICAL,BUY,+1,TO OPEN,SPY,20 DEC 26,600,CALL,5.10,1.55,LMT',
      ',,,SELL,-1,TO OPEN,SPY,20 DEC 26,605,CALL,3.55,DEBIT,',
      ',12/10/26 09:46:00,VERTICAL,BUY,+1,TO OPEN,QQQ,20 DEC 26,500,CALL,4.00,1.00,LMT',
      ',,,SELL,-1,TO OPEN,QQQ,20 DEC 26,505,CALL,3.00,DEBIT,'
    ].join('\n');
    const result = await parse(statement, 'thinkorswim');
    const legs = result.trades
      .map(t => [t.symbol, t.strikePrice, t.side, t.quantity, t.entryPrice])
      .sort((a, b) => a[1] - b[1]);
    expect(legs).toEqual([
      ['SPY', 600, 'long', 1, 5.1],
      ['SPY', 605, 'short', 1, 3.55],
      ['SPY', 610, 'long', 2, 3],
      ['SPY', 615, 'short', 2, 1.8]
    ]);
    // The QQQ legs net to 1.00, not the row's 9.99, so the row is reported.
    expect(result.diagnostics.reason_breakdown).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining('Multi-leg option spread (VERTICAL) could not be split into legs')
    }));
  });

  test('paperMoney continuation legs inherit the exec time of the first leg', async () => {
    const result = await parse(TOS_STATEMENT, 'auto');
    expect(result.diagnostics.detectedBroker).toBe('papermoney');
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.trades.map(t => [t.strikePrice, t.side, t.entryPrice, t.exitPrice])).toEqual([
      [600, 'long', 5.1, 6.2],
      [605, 'short', 3.55, 4.1]
    ]);
  });

  test('paperMoney legs of an unfilled order are skipped with the order', async () => {
    const csv = [
      'Account Order History',
      'Notes,,Time Placed,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,PRICE,,TIF,Status',
      ',,12/10/26 09:45:12,VERTICAL,BUY,+1,TO OPEN,SPY,20 DEC 26,600,CALL,1.55,LMT,DAY,CANCELED',
      ',,,,SELL,-1,TO OPEN,SPY,20 DEC 26,605,CALL,,,,'
    ].join('\n');
    const result = await parse(csv, 'papermoney');
    expect(result.trades).toEqual([]);
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.diagnostics.expected_skipped_rows).toBe(2);
  });

  test.each([
    ['CME_MINI:NQ1!', 'NQ', 20],
    ['CME_MINI:MNQ1!', 'MNQ', 2],
    ['CBOT_MINI:YM1!', 'YM', 5],
    ['NYMEX:NG1!', 'NG', 10000],
    ['NYMEX_MINI:QG1!', 'QG', 2500]
  ])('TradingView continuous contract %s keeps its full root', (symbol, underlyingAsset, pointValue) => {
    expect(parseInstrumentData(symbol)).toEqual(expect.objectContaining({
      instrumentType: 'future', underlyingAsset, contractMonth: 'CONT', contractYear: 9999, pointValue
    }));
  });

  test('TradingView trade history imports exchange-prefixed continuous futures', async () => {
    const result = await parse([
      'Symbol,Trade number,Type,Date and time,Signal,Price,Size (qty),Net PnL USD,Commission USD',
      'CME_MINI:NQ1!,1,Entry long,2026-12-18 09:30:00,Long,21000,1,40,2',
      'CME_MINI:NQ1!,1,Exit long,2026-12-18 09:45:00,Close,21002,1,40,2'
    ].join('\n'), 'auto');
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.trades[0]).toEqual(expect.objectContaining({ underlyingAsset: 'NQ', pointValue: 20, pnl: 40 }));
  });

  test('generic reads "Qty. filled" and treats cancelled orders as expected skips', async () => {
    const result = await parse([
      'Account,Symbol,Side,Status,Date/Time,Average fill price,Qty. filled,',
      'A1,MNQZ6,Buy,Filled,12/03/2026 09:31:00,21000.25,1,',
      'A1,MNQZ6,Sell,Cancelled,12/03/2026 09:40:00,,0,',
      'A1,MNQZ6,Sell,Filled,12/03/2026 09:45:00,21010.25,1,'
    ].join('\n'), 'generic');
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.diagnostics.reason_breakdown).toEqual([{ reason: 'Order not filled (status: CANCELLED)', count: 1 }]);
    expect(result.trades[0]).toEqual(expect.objectContaining({ quantity: 1, entryPrice: 21000.25, exitPrice: 21010.25, pnl: 20 }));
  });

  test('a Trading 212 ticker with an ISIN is a stock, not an unknown future', async () => {
    const result = await parse([
      'Action,Time (UTC),ISIN,Ticker,Name,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total)',
      'Market buy,2026-12-01 09:00:00,DE000A1EWWW0,HNX3,Example AG,EOF1,10,50.00,EUR,1.00,,EUR,500.00,EUR',
      'Market sell,2026-12-02 09:00:00,DE000A1EWWW0,HNX3,Example AG,EOF2,10,55.00,EUR,1.00,50.00,EUR,550.00,EUR'
    ].join('\n'), 'generic');
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.trades).toHaveLength(1);
    expect(['stock', undefined]).toContain(result.trades[0].instrumentType);
    expect(result.trades[0].pnl).toBe(50);
  });

  test.each([
    ['userFills API dump', 'tradingview', [
      'time,coin,side,direction,price,size,notional,fee,feeToken,builderFee,closedPnl,oid,cloid,hash,crossed',
      '1795700000000,BTC,B,Open Long,95000,0.01,950,0.33,USDC,0,0,123,,0xabc,true',
      '1795703600000,BTC,A,Close Long,95500,0.01,955,0.33,USDC,0,5,124,,0xdef,true'
    ], { symbol: 'BTC', side: 'long', quantity: 0.01, pnl: 4.34 }],
    ['web trade history export', 'auto', [
      'time,coin,dir,px,sz,ntl,fee,closedPnl',
      '26/11/2026 - 14:00:00,ETH,Open Short,3500,1,3500,1.2,0',
      '26/11/2026 - 15:00:00,ETH,Close Short,3400,1,3400,1.2,100'
    ], { symbol: 'ETH', side: 'short', quantity: 1, pnl: 97.6 }]
  ])('Hyperliquid %s', async (_name, broker, lines, expected) => {
    const result = await parse(lines.join('\n'), broker);
    expect(result.diagnostics.detectedBroker).toBe('hyperliquid');
    expect(result.trades).toHaveLength(1);
    const { pnl, ...fields } = expected;
    expect(result.trades[0]).toEqual(expect.objectContaining({ ...fields, instrumentType: 'crypto' }));
    expect(result.trades[0].pnl).toBeCloseTo(pnl, 8);
  });

  test('IBKR CFDs import and other-section rows are expected skips', async () => {
    const header = 'ClientAccountID,AssetClass,Symbol,Description,Conid,Multiplier,TradeDate,DateTime,Quantity,TradePrice,IBCommission,Buy/Sell,Open/CloseIndicator,TradeID,IBOrderID,IBExecID,LevelOfDetail,CurrencyPrimary';
    const result = await parse([
      header,
      'U123,CFD,SAP,SAP SE CFD,111,1,20261201,20261201;100000,10,200,-1,BUY,O,T1,O1,E1,EXECUTION,EUR',
      'U123,CFD,SAP,SAP SE CFD,111,1,20261202,20261202;100000,-10,210,-1,SELL,C,T2,O2,E2,EXECUTION,EUR',
      'U123,118239139,SAP,x,1,1,20261202,20261202;100000,1,1,0,BUY,,T4,O4,E4,EXECUTION,USD'
    ].join('\n'), 'ibkr_trade_confirmation');
    expect(summarize(result.trades)).toEqual([
      { symbol: 'SAP', side: 'long', quantity: 10, entryPrice: 200, exitPrice: 210, instrumentType: 'cfd' }
    ]);
    expect(result.trades[0].pnl).toBeCloseTo(98, 8);
    expect(result.diagnostics.expected_skipped_rows).toBe(1);
    expect(result.diagnostics.reason_breakdown.map(r => r.reason).join(' ')).not.toContain('Unsupported IBKR asset class');
  });

  test('IBKR forex trades import; automatic AFx conversions are skipped', async () => {
    const header = 'ClientAccountID,AssetClass,Symbol,Description,Conid,Multiplier,TradeDate,DateTime,Quantity,TradePrice,IBCommission,Buy/Sell,Open/CloseIndicator,Notes/Codes,TradeID,IBOrderID,IBExecID,LevelOfDetail,CurrencyPrimary';
    const result = await parse([
      header,
      'U123,CASH,EUR.USD,EUR.USD,12087792,1,20261201,20261201;100000,20000,1.0500,-2,BUY,,,T1,O1,E1,EXECUTION,USD',
      'U123,CASH,EUR.USD,EUR.USD,12087792,1,20261202,20261202;100000,-20000,1.0550,-2,SELL,,,T2,O2,E2,EXECUTION,USD',
      'U123,CASH,EUR.USD,EUR.USD,12087792,1,20261203,20261203;100000,1500,1.0600,-2,BUY,,AFx,T3,O3,E3,EXECUTION,USD'
    ].join('\n'), 'ibkr_trade_confirmation');
    expect(summarize(result.trades)).toEqual([
      { symbol: 'EUR.USD', side: 'long', quantity: 20000, entryPrice: 1.05, exitPrice: 1.055, instrumentType: 'forex' }
    ]);
    // (1.0550 - 1.0500) * 20000 = 100, less $4 commission.
    expect(result.trades[0].pnl).toBeCloseTo(96, 6);
    expect(result.diagnostics.reason_breakdown).toEqual([
      { reason: 'Automatic currency conversion (IBKR code AFx) - not a forex trade', count: 1 }
    ]);
    expect(result.diagnostics.expected_skipped_rows).toBe(1);
  });

  test('IBKR CFD and stock on the same ticker stay separate trades', async () => {
    const header = 'ClientAccountID,AssetClass,Symbol,Description,Multiplier,TradeDate,DateTime,Quantity,TradePrice,IBCommission,Buy/Sell,Open/CloseIndicator,TradeID,IBOrderID,IBExecID,LevelOfDetail,CurrencyPrimary';
    const result = await parse([
      header,
      'U123,STK,SAP,SAP SE,1,20261201,20261201;100000,10,200,-1,BUY,O,T1,O1,E1,EXECUTION,EUR',
      'U123,CFD,SAP,SAP SE CFD,1,20261201,20261201;100500,-5,201,-1,SELL,O,T2,O2,E2,EXECUTION,EUR',
      'U123,STK,SAP,SAP SE,1,20261202,20261202;100000,-10,210,-1,SELL,C,T3,O3,E3,EXECUTION,EUR',
      'U123,CFD,SAP,SAP SE CFD,1,20261202,20261202;100500,5,190,-1,BUY,C,T4,O4,E4,EXECUTION,EUR'
    ].join('\n'), 'ibkr_trade_confirmation');
    const trades = result.trades
      .map(t => [t.instrumentType, t.side, t.quantity, t.entryPrice, t.exitPrice])
      .sort((a, b) => a[0].localeCompare(b[0]));
    expect(trades).toEqual([
      ['cfd', 'short', 5, 201, 190],
      ['stock', 'long', 10, 200, 210]
    ]);
  });

  test('IBKR Eurex futures carry the contract month from the symbol', async () => {
    const result = await parse([
      'ClientAccountID,Symbol,Description,AssetClass,UnderlyingSymbol,Multiplier,Strike,Expiry,Put/Call,TradeDate,DateTime,Quantity,TradePrice,IBCommission,Buy/Sell,Open/CloseIndicator,TradeID,IBOrderID,IBExecID,CurrencyPrimary',
      'U1,FDXM 20261218 M,DAX 18DEC26,FUT,DAX,5,,20261218,,20261201,20261201;100000,1,25600,-1.8,BUY,O,T1,O1,E1,EUR',
      'U1,FDXM 20261218 M,DAX 18DEC26,FUT,DAX,5,,20261218,,20261201,20261201;110000,-1,25620,-1.8,SELL,C,T2,O2,E2,EUR'
    ].join('\n'), 'generic');
    expect(result.trades[0]).toEqual(expect.objectContaining({
      instrumentType: 'future', underlyingAsset: 'DAX', contractMonth: '12', contractYear: 2026, pointValue: 5
    }));
  });
});
