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
  test('keeps a fractional crypto quantity instead of rejecting the row', async () => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([paperRow('0.05')], context);

    expect(context.diagnostics.invalidRows).toBe(0);
    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(0.05);
    expect(trades[0].pnl).toBeCloseTo(50, 8);
  });

  test('does not truncate a quantity above one', async () => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([paperRow('1.5')], context);

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(1.5);
    expect(trades[0].executions[1].quantity).toBe(1.5);
    expect(trades[0].pnl).toBeCloseTo(1500, 8);
  });

  test('whole share quantities with thousands separators are unchanged', async () => {
    const context = { diagnostics: diagnostics() };
    const trades = await parseTradingViewPaperTrades([{ ...paperRow('1,000'), symbol: 'NASDAQ:AAPL', buyPrice: '150', sellPrice: '151' }], context);

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(1000);
    expect(trades[0].pnl).toBeCloseTo(1000, 8);
  });
});
