const { parseTradingViewPaperTrades } = require('../../src/utils/csv/parsers/tradingview');

function diagnostics() {
  return { invalidRows: 0, skippedRows: 0, skippedReasons: [], warnings: [] };
}

function paperRow(qty) {
  return {
    symbol: 'BINANCE:BTCUSDT',
    qty,
    buyPrice: '60000',
    sellPrice: '61000',
    boughtTimestamp: '1735725600000',
    soldTimestamp: '1735729200000',
    Commission: '0',
    leverage: '',
    status: 'Filled'
  };
}

describe('TradingView paper trading quantity', () => {
  const cases = require('../../../tests/fixtures/trading-calculation-contracts.json').tradingview_paper_quantities;

  test.each(cases)('preserves fractional size for $qty', async ({ qty, quantity, pnl }) => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([paperRow(qty)], context);

    expect(context.diagnostics.invalidRows).toBe(0);
    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(quantity);
    expect(trades[0].executions.map(fill => fill.quantity)).toEqual([quantity, quantity]);
    expect(trades[0].pnl).toBeCloseTo(pnl, 8);
  });

  test.each(['', 'invalid', '0'])('rejects invalid quantity %j', async qty => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([paperRow(qty)], context);

    expect(trades).toHaveLength(0);
    expect(context.diagnostics.invalidRows).toBe(1);
  });

  test('whole share quantities with thousands separators are unchanged', async () => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([{ ...paperRow('1,000'), symbol: 'NASDAQ:AAPL', buyPrice: '150', sellPrice: '151' }], context);

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(1000);
    expect(trades[0].pnl).toBeCloseTo(1000, 8);
  });
});
