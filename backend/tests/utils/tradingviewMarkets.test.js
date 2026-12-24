const { getTradingViewFuturesInstrumentData, parseTradingViewPaperTrades } = require('../../src/utils/csv/parsers/tradingview');
const { settledInstrumentType, cfdQuoteCurrency } = require('../../src/utils/csv/tradingviewMarkets');
const { brokerParsers } = require('../../src/utils/csv/brokerParsers');
const { buildPositionKey } = require('../../src/utils/positionKeys');
const { valuationType } = require('../../src/utils/futuresUtils');
const cases = require('../fixtures/tradingviewMarkets');

const table = Object.entries(cases.types).flatMap(([type, symbols]) => symbols.map(symbol => [symbol, type]));

test.each(table)('%s is %s and priced in dollars', (symbol, type) => {
  const data = getTradingViewFuturesInstrumentData(symbol);
  expect(data.instrumentType).toBe(type);
  expect(data.currencyConversionRequired || false).toBe(false);
  expect(settledInstrumentType(symbol.toLowerCase()) || 'stock').toBe(type);
});

test('OANDA states the currency when it is not the usual one', () => {
  expect(cfdQuoteCurrency('OANDA:JP225USD')).toBe('USD');
});

test('exchange futures keep their point value', () => {
  expect(getTradingViewFuturesInstrumentData('CME_MINI:NQH2026')).toMatchObject({ instrumentType: 'future', pointValue: 20 });
  expect(getTradingViewFuturesInstrumentData('CME:BTC1!').instrumentType).toBe('future');
});

const paper = (symbol, buyPrice = '100', sellPrice = '110') => parseTradingViewPaperTrades([{
  symbol, qty: '2', buyPrice, sellPrice, boughtTimestamp: '1780322400000', soldTimestamp: '1780326000000', Commission: '1', leverage: '', status: 'Filled'
}]);
const performance = symbol => brokerParsers.tradingview_performance({
  symbol, qty: '1', buyPrice: '100', sellPrice: '110', pnl: '10', boughtTimestamp: '1780322400000', soldTimestamp: '1780326000000'
});

test('paper trades keep their plain name and get the type of the market', async () => {
  expect((await paper('TVC:GOLD'))[0]).toMatchObject({ symbol: 'GOLD', instrumentType: 'cfd', pnl: 19 });
  expect((await paper('NYSE:GOLD'))[0]).toMatchObject({ symbol: 'GOLD', instrumentType: 'stock', pnl: 19 });
  expect((await paper('OANDA:EURUSD'))[0]).toMatchObject({ symbol: 'EURUSD', instrumentType: 'forex', pnl: 19 });
  // Once read as a contract of an unknown product, with no P&L.
  expect((await paper('BLACKBULL:HK50'))[0]).toMatchObject({ symbol: 'HK50', instrumentType: 'cfd', pnl: 19 });
});

test.each(Object.entries(cases.priced))('%s is priced in its own currency', async (symbol, [instrumentType, originalCurrency]) => {
  const expected = { instrumentType, originalCurrency, currencyConversionRequired: true };
  expect(getTradingViewFuturesInstrumentData(symbol)).toMatchObject(expected);
  expect((await paper(symbol))[0]).toMatchObject(expected);
  // This file states the P&L itself, so it is not converted.
  expect(performance(symbol).currencyConversionRequired).toBeUndefined();
});

test('performance rows are typed', () => {
  expect(performance('BINANCE:BTCUSDT')).toMatchObject({ instrumentType: 'crypto', profitLoss: 10 });
  expect(performance('MNQH6').instrumentType).toBe('future');
});

test('only a CFD whose name could be a share is filed apart', () => {
  expect(buildPositionKey({ symbol: 'AAPL', instrument_type: 'cfd' })).toBe('AAPL__cfd');
  expect(buildPositionKey({ symbol: 'TVC:GOLD', instrument_type: 'cfd' })).toBe('TVC:GOLD');
});

describe('the type a trade is valued by', () => {
  test.each(['ZM', 'ES', 'MET', 'CL', 'SI', 'HE'])('%s shares are not a future', symbol => {
    expect(valuationType('stock', symbol)).toBe('stock');
    expect(require('../../src/models/Trade').calculateRValue(100, 95, 110, 'long', {
      quantity: 100, commission: 100, fees: 0, instrumentType: 'stock', symbol
    })).toBe(1.8);
  });
  test.each([['stock', 'ESZ6'], ['stock', 'MNQ1!'], ['stock', 'MNQ'], ['futures', 'ZM'], ['future', 'ZM']])('%s %s is a future', (type, symbol) => {
    expect(valuationType(type, symbol)).toBe('future');
  });
  test.each([['cfd', 'HK50'], ['cfd', 'UK100'], ['crypto', 'BTC'], ['option', 'ESZ6'], [null, 'AAPL']])('%s %s is taken at its word', (type, symbol) => {
    expect(valuationType(type, symbol)).toBe(type || 'stock');
  });
});
