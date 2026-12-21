const { buildTradeCardSvg } = require('../../src/services/shareCardImageService');

const trade = {
  symbol: 'SAP', side: 'long', trade_date: '2026-03-02', entry_price: '120.5', exit_price: '125', pnl: 45, pnl_percent: 3.73,
  entry_time: '2026-03-02T09:00:00Z', exit_time: '2026-03-02T10:00:00Z'
};

describe('share card prices', () => {
  test('carry the currency the trade is stored in', () => {
    const svg = buildTradeCardSvg({ ...trade, original_currency: 'EUR' });
    expect(svg).toContain('\u20ac120.50');
    expect(svg).toContain('\u20ac125.00');
    expect(svg).not.toContain('$');
  });

  test('stay in dollars for USD trades and trades converted at import', () => {
    expect(buildTradeCardSvg(trade)).toContain('$120.50');
    expect(buildTradeCardSvg({ ...trade, original_currency: 'EUR', original_entry_price_currency: '111' })).toContain('$120.50');
  });
});
