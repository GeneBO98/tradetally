const {
  getTradingViewFuturesInstrumentData, getTradingViewSpotInstrumentData, parseTradingViewPaperTrades
} = require('../../src/utils/csv/parsers/tradingview');
const { brokerParsers } = require('../../src/utils/csv/brokerParsers');
const cases = require('../fixtures/tradingviewMarkets');

const table = Object.entries(cases).flatMap(([type, symbols]) => symbols.map(symbol => [symbol, type]));

test.each(table)('%s is %s', (symbol, type) => {
  expect(getTradingViewFuturesInstrumentData(symbol).instrumentType).toBe(type);
  expect(getTradingViewSpotInstrumentData(symbol.toLowerCase()).instrumentType).toBe(type);
});

test('exchange futures keep their point value', () => {
  expect(getTradingViewFuturesInstrumentData('CME_MINI:NQH2026')).toMatchObject({ instrumentType: 'future', pointValue: 20 });
  expect(getTradingViewFuturesInstrumentData('CME:BTC1!').instrumentType).toBe('future');
});

const paper = (symbol, buyPrice = '100', sellPrice = '110') => parseTradingViewPaperTrades([{
  symbol, qty: '2', buyPrice, sellPrice, boughtTimestamp: '1780322400000', soldTimestamp: '1780326000000', Commission: '1', leverage: '', status: 'Filled'
}]);

test('paper trades keep their plain name and get the type of the market', async () => {
  expect((await paper('TVC:GOLD'))[0]).toMatchObject({ symbol: 'GOLD', instrumentType: 'cfd', pnl: 19 });
  expect((await paper('NYSE:GOLD'))[0]).toMatchObject({ symbol: 'GOLD', instrumentType: 'stock', pnl: 19 });
  expect((await paper('OANDA:USDJPY'))[0]).toMatchObject({ instrumentType: 'forex', originalCurrency: 'JPY', currencyConversionRequired: true });
});

test('performance rows are typed without converting the P&L the file states', () => {
  const row = symbol => brokerParsers.tradingview_performance({
    symbol, qty: '1', buyPrice: '100', sellPrice: '110', pnl: '10', boughtTimestamp: '1780322400000', soldTimestamp: '1780326000000'
  });
  expect(row('BINANCE:BTCUSDT')).toMatchObject({ instrumentType: 'crypto', profitLoss: 10 });
  expect(row('OANDA:EURUSD')).toMatchObject({ instrumentType: 'forex', originalCurrency: 'USD' });
  expect(row('OANDA:USDJPY').currencyConversionRequired).toBeUndefined();
  expect(row('MNQH6').instrumentType).toBe('future');
});
