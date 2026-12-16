const sectorBreakdown = require('../../src/utils/sectorBreakdown');

test('ETF and unavailable classifications retain all trades and P&L', () => {
  const rows = ['SPY', 'QQQ', 'NEW', 'OTHER', 'AAPL'].map(symbol =>
    ({ symbol, total_trades: '2', total_pnl: '12.50', winning_trades: '1' }));
  const result = sectorBreakdown(rows, new Map([
    ['QQQ', {}], ['OTHER', {}], ['AAPL', { finnhub_industry: 'Technology' }]
  ]));
  expect(result.sectorMap.get('Index ETFs').total_trades).toBe(4);
  expect(result.uncategorizedSymbols).toEqual(['NEW']);
  expect(result.failedSymbols).toBe(1);
  expect([...result.sectorMap.values()].reduce((n, sector) => n + sector.total_pnl, 0)).toBe(62.5);
});
