const { parseCSV, parseDateTime } = require('../../src/utils/csvParser');

describe('csvParser timezone handling', () => {
  test('preserves explicit timezone offsets instead of dropping them', () => {
    expect(parseDateTime('03/09/2026 16:29:00 +02:00')).toBe('2026-03-09T16:29:00+02:00');
    expect(parseDateTime('2026-03-09T16:29:00+0100')).toBe('2026-03-09T16:29:00+01:00');
  });

  test('converts TradingView performance local timestamps using the user timezone', async () => {
    const csv = [
      'symbol,_priceFormat,_priceFormatType,_tickSize,buyFillId,sellFillId,qty,buyPrice,sellPrice,pnl,boughtTimestamp,soldTimestamp,duration',
      'NASDAQ:AAPL,100,price,0.01,1,2,1,100,101,1,"03/09/2026 16:29:00","03/09/2026 16:45:00","16m"'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'tradingview_performance', {
      userTimezone: 'Europe/Berlin'
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].entryTime).toBe('2026-03-09T15:29:00Z');
    expect(result.trades[0].exitTime).toBe('2026-03-09T15:45:00Z');
    expect(result.trades[0].tradeDate).toBe('2026-03-09');
  });

  test('keeps Tradovate aggregate trade times aligned with execution times', async () => {
    const csv = [
      'orderId,Account,Order ID,B/S,Contract,Product,Product Description,avgPrice,filledQty,Fill Time,lastCommandId,Status,_priceFormat,_priceFormatType,_tickSize,spreadDefinitionId,Version ID,Timestamp,Date,Quantity,Text,Type,Limit Price,Stop Price,decimalLimit,decimalStop,Filled Qty,Avg Fill Price,decimalFillAvg,Venue,Notional Value,Currency',
      '1,,1,Sell,MESH6,MES,Micro E-mini S&P 500,6714,8,03/09/2026 16:29:00,1,Filled,-2,0,0.25,,1,03/09/2026 16:29:00,3/9/26,8,multibracket,Limit,6714,,6714,,8,6714,6714,,268560,USD',
      '2,,2,Buy,MESH6,MES,Micro E-mini S&P 500,6713.75,8,03/09/2026 16:31:05,2,Filled,-2,0,0.25,,2,03/09/2026 16:31:05,3/9/26,8,multibracket,Stop,,6713.75,,6713.75,8,6713.75,6713.75,,268550,USD'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'tradovate', {
      userTimezone: 'Europe/Berlin'
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].entryTime).toBe('2026-03-09T15:29:00Z');
    expect(result.trades[0].exitTime).toBe('2026-03-09T15:31:05Z');
    expect(result.trades[0].executions[0].datetime).toBe('2026-03-09T15:29:00Z');
    expect(result.trades[0].executions[1].datetime).toBe('2026-03-09T15:31:05Z');
  });

  test('parses issue 304 Tradovate bracket fills as a flat short with zero execution costs', async () => {
    const csv = [
      'orderId,Account,Order ID,B/S,Contract,Product,Product Description,avgPrice,filledQty,Fill Time,lastCommandId,Status,_priceFormat,_priceFormatType,_tickSize,spreadDefinitionId,Version ID,Timestamp,Date,Quantity,Text,Type,Limit Price,Stop Price,decimalLimit,decimalStop,Filled Qty,Avg Fill Price,decimalFillAvg,Venue,Notional Value,Currency',
      '425825160659,,425825160659,Sell,MESM6,MES,Micro E-mini S&P 500,7157.5,4,04/23/2026 16:00:28,425825160659,Filled,-2,0,0.25,,425825160659,04/23/2026 16:00:28,4/23/26,4,multibracket,Market,,,,,4,7157.5,7157.5,,143150,USD',
      '425825160669,,425825160669,Buy,MESM6,MES,Micro E-mini S&P 500,7157.5,2,04/23/2026 16:03:38,425825160735,Filled,-2,0,0.25,,425825160735,04/23/2026 16:01:22,4/23/26,2,multibracket,Stop,,7157.25,,7157.25,2,7157.5,7157.5,,71575,USD',
      '425825160673,,425825160673,Buy,MESM6,MES,Micro E-mini S&P 500,7157.5,1,04/23/2026 16:03:38,425825160731,Filled,-2,0,0.25,,425825160731,04/23/2026 16:01:18,4/23/26,1,multibracket,Stop,,7157.25,,7157.25,1,7157.5,7157.5,,35787.5,USD',
      '425825160677,,425825160677,Buy,MESM6,MES,Micro E-mini S&P 500,7157.5,1,04/23/2026 16:03:38,425825160727,Filled,-2,0,0.25,,425825160727,04/23/2026 16:01:14,4/23/26,1,multibracket,Stop,,7157.25,,7157.25,1,7157.5,7157.5,,35787.5,USD'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'tradovate', {});

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].side).toBe('short');
    expect(result.trades[0].quantity).toBe(4);
    expect(result.trades[0].entryPrice).toBe(7157.5);
    expect(result.trades[0].exitPrice).toBe(7157.5);
    expect(result.trades[0].pnl).toBe(0);
    expect(result.trades[0].commission).toBe(0);
    expect(result.trades[0].fees).toBe(0);
    expect(result.trades[0].executions).toHaveLength(4);
    expect(result.trades[0].executions.every(exec => exec.commission === 0 && exec.fees === 0)).toBe(true);
    expect(result.trades[0].executions.map(exec => exec.orderId)).toEqual([
      '425825160659',
      '425825160669',
      '425825160673',
      '425825160677'
    ]);
  });

  test('parses custom generic mappings with separate commission and fees columns', async () => {
    const csv = [
      'Symbol,Trade Date,Qty,Entry Price,Exit Price,Commission,Fees',
      'AAPL,04/24/2026,10,100,105,1.25,0.42'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      customMapping: {
        mapping_name: 'Separate Costs',
        symbol_column: 'Symbol',
        quantity_column: 'Qty',
        entry_price_column: 'Entry Price',
        exit_price_column: 'Exit Price',
        entry_date_column: 'Trade Date',
        commission_column: 'Commission',
        fees_column: 'Fees'
      }
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].commission).toBe(1.25);
    expect(result.trades[0].fees).toBe(0.42);
  });

  test('flags IBKR sell-only stock execution for manual review instead of importing it', async () => {
    const csv = [
      'Symbol,Quantity,Buy/Sell,Price,Date/Time,Commission,LevelOfDetail,TradeID,Conid,AssetClass',
      'IBKR,0.0228,SELL,81.67,2026-04-20 10:25:08,-0.018663565,EXECUTION,9349469033,43645865,STK'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'ibkr_trade_confirmation', {
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades).toHaveLength(0);
    expect(result.manualReviewItems).toHaveLength(1);
    expect(result.manualReviewItems[0]).toMatchObject({
      review_type: 'ambiguous_sell_only_stock',
      broker: 'ibkr',
      symbol: 'IBKR',
      quantity: 0.0228,
      price: 81.67,
      commission: 0.018663565,
      conid: '43645865',
      order_id: '9349469033',
      action: 'sell',
      instrument_type: 'stock',
      available_actions: ['import_as_short', 'import_as_close_only', 'import_as_gifted_shares', 'ignore']
    });
    expect(result.diagnostics.manual_review_count).toBe(1);
  });

  test('keeps explicit IBKR sell-to-open stock execution as an open short', async () => {
    const csv = [
      'Symbol,Quantity,Buy/Sell,Price,Date/Time,Commission,LevelOfDetail,TradeID,Conid,AssetClass,Notes/Codes',
      'TSLA,5,SELL,210.50,2026-04-20 10:25:08,-1.25,EXECUTION,short-open-1,12345,STK,O'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'ibkr_trade_confirmation', {
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades).toHaveLength(1);
    const trade = result.trades[0];
    expect(trade.side).toBe('short');
    expect(trade.quantity).toBe(5);
    expect(trade.entryPrice).toBe(210.5);
    expect(trade.exitPrice).toBeNull();
    expect(trade.pnl).toBeNull();
    expect(trade.isCloseOnly).toBeUndefined();
    expect(trade.executions).toHaveLength(1);
    expect(trade.executions[0].synthetic).toBeUndefined();
  });

  test('counts a combined cost column mapped only as fees once', async () => {
    const csv = [
      'Symbol,Trade Date,Qty,Entry Price,Exit Price,Fees and Commission',
      'AAPL,04/24/2026,10,100,105,1.67'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      customMapping: {
        mapping_name: 'Legacy Costs',
        symbol_column: 'Symbol',
        quantity_column: 'Qty',
        entry_price_column: 'Entry Price',
        exit_price_column: 'Exit Price',
        entry_date_column: 'Trade Date',
        fees_column: 'Fees and Commission'
      }
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].commission).toBe(0);
    expect(result.trades[0].fees).toBe(1.67);
  });

  test('matches custom generic transaction rows into a round trip trade', async () => {
    const csv = [
      'Shymbola,Date,Price,Quantity,Side,Commission,Fees',
      'RANDO,2026-04-14 06:25:10,0.7489,1000,B,7.0000,-1.0000',
      'RANDO,2026-04-14 06:30:07,0.9958,1000,S,5.0000,3.0000'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      customMapping: {
        mapping_name: 'Issue 309 Transaction Rows',
        symbol_column: 'Shymbola',
        quantity_column: 'Quantity',
        entry_price_column: 'Price',
        entry_date_column: 'Date',
        side_column: 'Side',
        commission_column: 'Commission',
        fees_column: 'Fees'
      },
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].symbol).toBe('RANDO');
    expect(result.trades[0].side).toBe('long');
    expect(result.trades[0].quantity).toBe(1000);
    expect(result.trades[0].entryPrice).toBe(0.7489);
    expect(result.trades[0].exitPrice).toBe(0.9958);
    expect(result.trades[0].commission).toBe(12);
    expect(result.trades[0].fees).toBe(2);
    expect(result.trades[0].pnl).toBeCloseTo(232.9, 5);
    expect(result.trades[0].executions).toHaveLength(2);
  });

  test('matches issue 383 rows in auto-detect and custom mapping modes', async () => {
    // The source export is newest-first. Without combining Execution Time with
    // the mapped Trade Date, all rows receive the same fallback timestamp and
    // the sell is incorrectly treated as the opening side of a short trade.
    const csv = [
      'Symbol,Trade Date,Execution Time,Price,Qty,Side,Commission Amount',
      'UPC,2026-07-31,16:58:11,6.94,10,Sell,0',
      'UPC,2026-07-31,16:53:35,6.23,4,Buy,0',
      'UPC,2026-07-31,16:49:03,6.31,6,Buy,0'
    ].join('\n');

    const autoResult = await parseCSV(Buffer.from(csv), 'auto', {
      tradeGroupingSettings: { enabled: false }
    });
    const customResult = await parseCSV(Buffer.from(csv), 'generic', {
      customMapping: {
        mapping_name: 'Issue 383 Separate Date and Time',
        symbol_column: 'Symbol',
        quantity_column: 'Qty',
        entry_price_column: 'Price',
        entry_date_column: 'Trade Date',
        side_column: 'Side',
        commission_column: 'Commission Amount'
      },
      tradeGroupingSettings: { enabled: false }
    });

    expect(autoResult.diagnostics.detectedBroker).toBe('generic');
    for (const result of [autoResult, customResult]) {
      expect(result.trades).toHaveLength(1);
      expect(result.trades[0]).toEqual(expect.objectContaining({
        symbol: 'UPC',
        side: 'long',
        quantity: 10,
        entryTime: '2026-07-31T16:49:03',
        exitTime: '2026-07-31T16:58:11',
        exitPrice: 6.94
      }));
      expect(result.trades[0].entryPrice).toBeCloseTo(6.278, 5);
      expect(result.trades[0].pnl).toBeCloseTo(6.62, 5);
      expect(result.trades[0].executions.map(execution => execution.datetime)).toEqual([
        '2026-07-31T16:49:03',
        '2026-07-31T16:53:35',
        '2026-07-31T16:58:11'
      ]);
    }
  });

  test('parses Tradovate rows that are incorrectly quoted as entire CSV records', async () => {
    const csv = [
      'orderId,Account,Order ID,B/S,Contract,Product,Product Description,avgPrice,filledQty,Fill Time,lastCommandId,Status,_priceFormat,_priceFormatType,_tickSize,spreadDefinitionId,Version ID,Timestamp,Date,Quantity,Text,Type,Limit Price,Stop Price,decimalLimit,decimalStop,Filled Qty,Avg Fill Price,decimalFillAvg,Venue,Notional Value,Currency',
      '"360321559845,LFE1006267905001,360321559845, Sell,MNQM6,MNQ,Micro E-mini NASDAQ-100,25081.0,2,04/09/2026 17:24:03,360321559845, Filled,-2,0,0.25,,360321559845,04/09/2026 17:24:03,4/9/26,2,Chart, Market,,,,,2,25081.00,25081.0,,""100,324.00"",USD"',
      '360321559851,LFE1006267905001,360321559851, Buy,MNQM6,MNQ,Micro E-mini NASDAQ-100,,,,360321559869, Canceled,-2,0,0.25,,360321559869,04/09/2026 17:27:30,4/9/26,2,Chart, Limit,25013.25,,25013.25,,,,,,,USD',
      '360321559858,LFE1006267905001,360321559858, Buy,MNQM6,MNQ,Micro E-mini NASDAQ-100,,,,360321559865, Canceled,-2,0,0.25,,360321559865,04/09/2026 17:27:08,4/9/26,2,Chart, Stop,,25080.25,,25080.25,,,,,,USD',
      '"360321559879,LFE1006267905001,360321559879, Buy,MNQM6,MNQ,Micro E-mini NASDAQ-100,25055.25,2,04/09/2026 17:28:14,360321559879, Filled,-2,0,0.25,,360321559879,04/09/2026 17:28:14,4/9/26,2,Exit, Market,,,,,2,25055.25,25055.25,,""100,221.00"",USD"'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'tradovate', {});

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].side).toBe('short');
    expect(result.trades[0].quantity).toBe(2);
    expect(result.trades[0].entryPrice).toBe(25081);
    expect(result.trades[0].exitPrice).toBe(25055.25);
  });

  test('converts Tradovate paired trade export timestamps using the user timezone', async () => {
    const csv = [
      'Position ID,Timestamp,Trade Date,Net Pos,Net Price,Bought,Avg. Buy,Sold,Avg. Sell,Account,Contract,Product,Product Description,_priceFormat,_priceFormatType,_tickSize,Pair ID,Buy Fill ID,Sell Fill ID,Paired Qty,Buy Price,Sell Price,P/L,Currency,Bought Timestamp,Sold Timestamp',
      '465747740010,04/09/2026 17:14:44,2026-04-09,0,,24,25065.97,24,25061.03,APEX4977960000002,MNQM6,MNQ,Micro E-mini NASDAQ-100,-2,0,0.25,465747740193,465747740168,465747740191,1,25060.75,25048.50,-24.50,USD,04/09/2026 15:38:40,04/09/2026 15:40:03'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'tradovate', {
      userTimezone: 'Europe/Berlin'
    });

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].side).toBe('long');
    expect(result.trades[0].entryTime).toBe('2026-04-09T13:38:40Z');
    expect(result.trades[0].exitTime).toBe('2026-04-09T13:40:03Z');
    expect(result.trades[0].executions[0].datetime).toBe('2026-04-09T13:38:40Z');
    expect(result.trades[0].executions[1].datetime).toBe('2026-04-09T13:40:03Z');
  });

  test('parses Tiger Brokers trade history (Trade Price + Buy/Sell + GMT time) into a long round trip', async () => {
    // Tiger exports newest-first, uses a "Trade Price" column, carries the
    // instrument class in "Type" (EQUITY) and the direction in "Buy/Sell",
    // and stamps the time as "HH:MM:SS,GMT-04".
    const csv = [
      'Symbol,Name,Currency,Type,Trade Date,Time,Buy/Sell,Quantity,Trade Price,Gross Amount,Net Amount,Comm/Fee/Tax,GST,Exchange',
      'FCUV,Focus Unvl Inc,USD,EQUITY,2026/06/25,"04:47:39,GMT-04",SELL,1.0000000000,7.0700000000,7.0700000000,7.0500000000,-0.0200000000,,NAS',
      'FCUV,Focus Unvl Inc,USD,EQUITY,2026/06/25,"04:46:12,GMT-04",BUY,1.0000000000,6.4800000000,-6.4800000000,-6.4800000000,0.0000000000,,NAS'
    ].join('\n');

    const diagnostics = { totalRows: 0, parsedRows: 0, invalidRows: 0, skippedRows: 0, skippedReasons: [], warnings: [] };
    const result = await parseCSV(Buffer.from(csv), 'generic', { diagnostics });

    expect(diagnostics.invalidRows).toBe(0);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].symbol).toBe('FCUV');
    expect(result.trades[0].side).toBe('long');
    expect(result.trades[0].quantity).toBe(1);
    expect(result.trades[0].entryPrice).toBe(6.48);
    expect(result.trades[0].exitPrice).toBe(7.07);
    expect(result.trades[0].pnl).toBeCloseTo(0.59, 5);
    expect(result.trades[0].entryTime).toBe('2026-06-25T04:46:12');
    expect(result.trades[0].exitTime).toBe('2026-06-25T04:47:39');
  });

  test('uses the Account Trade History fills from a live thinkorswim Account Statement, not the order history', async () => {
    // Live exports list every order (working, canceled, filled) under
    // "Account Order History" and the actual fills under "Account Trade
    // History". Reading the order section imports canceled orders as skips
    // and misreads the fills under the wrong columns.
    const csv = [
      'Account (Main),,,,,,,,,,,,,,',
      'DATE,TIME,TYPE,REF #,DESCRIPTION,Misc Fees,Commissions & Fees,AMOUNT,BALANCE,,,,,,',
      '10/30/26,07:07:48,TRD,1008495139818,BOT +20 AMD @517.095,,,,,,,,,,',
      '10/30/26,07:08:07,TRD,1008495139848,SOLD -20 AMD @517.29,-0.21,,,,,,,,,',
      'Futures Statements,,,,,,,,,,,,,,',
      'Trade Date,Exec Date,Exec Time,Type,Ref #,Description,Misc Fees,Commissions & Fees,Amount,Balance,,,,,',
      ',,,,,,,,,,,,,,',
      'Account Order History,,,,,,,,,,,,,,',
      'Notes,,Time Placed,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,PRICE,,TIF,Status',
      ',,10/30/26 13:03:59,FUTURE,SELL,-1,TO CLOSE,/MNQZ26,DEC 26,,FUTURE,28557.50,LMT,DAY,FILLED',
      ',,10/30/26 13:03:49,FUTURE,BUY,1,TO OPEN,/MNQZ26,DEC 26,,FUTURE,28551.25,LMT,DAY,FILLED',
      ',,10/30/26 12:40:00,STOCK,BUY,20,TO OPEN,AMD,,,STOCK,500.00,LMT,DAY,CANCELED',
      ',,10/30/26 07:08:07,STOCK,SELL,-20,TO CLOSE,AMD,,,STOCK,517.29,LMT,DAY,FILLED',
      ',,10/30/26 07:07:48,STOCK,BUY,20,TO OPEN,AMD,,,STOCK,517.095,LMT,DAY,FILLED',
      'Account Trade History,,,,,,,,,,,,,,',
      ',Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Order Type,,',
      ',10/30/26 13:04:01,FUTURE,SELL,-1,TO CLOSE,/MNQZ26,DEC 26,,FUTURE,28557.50,28557.50,LMT,,',
      ',10/30/26 13:03:52,FUTURE,BUY,1,TO OPEN,/MNQZ26,DEC 26,,FUTURE,28551.25,28551.25,LMT,,',
      ',10/30/26 07:08:07,STOCK,SELL,-20,TO CLOSE,AMD,,,STOCK,517.29,517.29,LMT,,',
      ',10/30/26 07:07:48,STOCK,BUY,20,TO OPEN,AMD,,,STOCK,517.095,517.095,LMT,,'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'auto', { tradeGroupingSettings: { enabled: false } });

    expect(result.diagnostics.detectedBroker).toBe('papermoney');
    expect(result.diagnostics.skippedRows).toBe(0);
    expect(result.diagnostics.totalRows).toBe(4);
    expect(result.trades).toHaveLength(2);
    const amd = result.trades.find(trade => trade.symbol === 'AMD');
    expect(amd).toEqual(expect.objectContaining({ side: 'long', quantity: 20, entryPrice: 517.095, exitPrice: 517.29 }));
    const mnq = result.trades.find(trade => trade.symbol === '/MNQZ26');
    expect(mnq).toEqual(expect.objectContaining({ side: 'long', quantity: 1, instrumentType: 'future', pointValue: 2 }));
    // Exec times come from the fills section, not Time Placed.
    expect(mnq.exitTime).toContain('13:04:01');
  });

  test('auto-detects a multi-section ThinkorSwim/paperMoney Account Statement and parses the Filled Orders section', async () => {
    // The real "Filled Orders" header is buried under a disclaimer and several
    // other sections (>15 lines), past the generic header-sniffer window. The
    // deep scan in detectBrokerFormat must still route this to the paperMoney parser.
    const csv = [
      'This document was exported from the paperMoney® platform which provides a simulated trading environment. All data contained herein is for educational and entertainment purposes only.',
      '',
      'Account Statement for 123456789 (paperMoney) since ...',
      '',
      'Cash Balance',
      ',,Time,Type,Ref #,Description,Misc Fees,Commissions & Fees,Amount,Balance',
      ',,6/26/26,,,Some balance line,,,0.00,1000.00',
      '',
      'Account Order History',
      'Notes,,Time Placed,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,PRICE,,Amount,TIF,Mark,Status',
      ',,6/26/26 12:14:00,STOCK,BUY,+350,TO CLOSE,COF,,,STOCK,204.00,,0.00,DAY,204.00,WORKING',
      '',
      'Filled Orders',
      ',,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Amount,Price Improvement,Order Type',
      ',,6/26/26 12:15:06,STOCK,SELL,-10000,TO OPEN,OCGN,,,STOCK,1.48,1.48,0.00,.00,LMT',
      ',,6/26/26 12:15:11,STOCK,BUY,+10000,TO CLOSE,OCGN,,,STOCK,1.49,1.49,0.00,.00,MKT',
      '',
      'Canceled Orders',
      ',,Exec Time,Spread,Side,Qty,Pos Effect,Symbol'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'auto', {});

    expect(result.diagnostics.detectedBroker).toBe('papermoney');
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].symbol).toBe('OCGN');
    expect(result.trades[0].side).toBe('short');
    expect(result.trades[0].quantity).toBe(10000);
    expect(result.trades[0].entryPrice).toBe(1.48);
    expect(result.trades[0].exitPrice).toBe(1.49);
    expect(result.trades[0].pnl).toBeCloseTo(-100, 5);
  });

  test('auto-detects and parses a MetaTrader 5 Italian history report (semicolons, European decimals, title row, duplicate columns)', async () => {
    const csv = [
      'Report Cronistorico dei Trade;;;;;;;;;;;;;;',
      'Ora;Posizione;Simbolo;Tipo;Volume;Prezzo;S / L;T / P;Ora;Prezzo;Commissioni;Swap;Profitto;;',
      '2026.04.30 09:37:11;121462806;XAUUSD.x;buy;0.33;4 577,86;4 543,86;4 595,91;2026.04.30 10:43:09;4 595,91;0,00;0,00; 595,65;;',
      '2026.04.30 13:30:52;121542348;XAUUSD.x;buy;0.33;4 642,72;4 608,45;4 661,02;2026.04.30 19:16:02;4 608,45;0,00;0,00;-1 130,91;;'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'auto', {});

    expect(result.diagnostics.detectedBroker).toBe('metatrader5');
    expect(result.diagnostics.invalidRows).toBe(0);
    expect(result.trades).toHaveLength(2);

    const [first, second] = result.trades;
    // First row: open and close prices read from the two duplicate "Prezzo" columns,
    // European decimals parsed, broker-provided "Profitto" used directly.
    expect(first.symbol).toBe('XAUUSD'); // broker suffix ".x" stripped
    expect(first.side).toBe('long');
    expect(first.quantity).toBe(33); // 0.33 lots of 100 ounces
    expect(first.entryPrice).toBe(4577.86);
    expect(first.exitPrice).toBe(4595.91);
    expect(first.pnl).toBeCloseTo(595.65, 2);
    expect(first.entryTime).toBe('2026-04-30T09:37:11');
    expect(first.exitTime).toBe('2026-04-30T10:43:09');

    expect(second.pnl).toBeCloseTo(-1130.91, 2);
  });
});
