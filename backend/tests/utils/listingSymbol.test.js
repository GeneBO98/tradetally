const { stripUsListing, stripUsListings } = require('../../src/utils/listingSymbol');
const { parseCSV } = require('../../src/utils/csvParser');

test.each([
  ['NASDAQ:AAPL', 'AAPL'], ['NYSE:BRK.B', 'BRK.B'], ['AMEX:SPY', 'SPY'], ['nasdaq_dly:nvda', 'nvda'],
  // The prefix says what these are, so it stays.
  ['TVC:GOLD', 'TVC:GOLD'], ['OANDA:XAUUSD', 'OANDA:XAUUSD'], ['COINBASE:BTCUSD', 'COINBASE:BTCUSD'],
  ['CME_MINI:ESU2026', 'CME_MINI:ESU2026'], ['IDX:BBRI', 'IDX:BBRI'], ['NASDAQ:NAS100', 'NASDAQ:NAS100'],
  ['AAPL', 'AAPL'], ['sold NASDAQ:AAPL early', 'sold NASDAQ:AAPL early'], [null, null], [undefined, undefined]
])('%s is stored as %s', (symbol, expected) => {
  expect(stripUsListing(symbol)).toBe(expected);
});

test('only whole cells of a row change', () => {
  expect(stripUsListings({ Symbol: 'NASDAQ:AAPL', Notes: 'see NASDAQ:AAPL', Qty: 5 }))
    .toEqual({ Symbol: 'AAPL', Notes: 'see NASDAQ:AAPL', Qty: 5 });
});

test('a TradingView file continues a position stored under the ticker', async () => {
  const csv = ['Symbol,Side,Type,Quantity,Limit price,Stop price,Fill price,Status,Commission,Placing time,Closing time,Order ID,Level ID,Leverage,Margin',
    'NASDAQ:AAPL,Sell,Market,10,,,210,Filled,,2026-09-23 09:35:01,2026-09-23 09:35:01,2,,,'].join('\n');
  const { trades } = await parseCSV(Buffer.from(csv), 'tradingview', {
    existingPositions: { AAPL: { id: 't1', side: 'long', quantity: 10, entryPrice: 200, entryTime: '2026-09-22T13:35:01Z', tradeDate: '2026-09-22', executions: [{ action: 'buy', quantity: 10, price: 200, datetime: '2026-09-22T13:35:01Z' }] } }
  });
  expect(trades).toHaveLength(1);
  expect(trades[0]).toMatchObject({ symbol: 'AAPL', side: 'long', isUpdate: true, existingTradeId: 't1' });
});
