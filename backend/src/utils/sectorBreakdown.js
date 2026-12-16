// Preserve every symbol in the totals while industry lookups are pending or unavailable.
function sectorBreakdown(rows, categories) {
  const sectorMap = new Map();
  const uncategorizedSymbols = [];
  let categorizedCount = 0;
  let failedSymbols = 0;
  for (const row of rows) {
    const symbol = row.symbol.toUpperCase();
    const category = categories.get(symbol);
    const industry = category?.finnhub_industry ||
      (['SPY', 'QQQ'].includes(symbol) ? 'Index ETFs' : 'Unclassified');
    if (industry !== 'Unclassified') categorizedCount++;
    else if (category) failedSymbols++;
    else uncategorizedSymbols.push(row.symbol);

    const sector = sectorMap.get(industry) || {
      industry, total_trades: 0, total_pnl: 0, winning_trades: 0, symbols: []
    };
    const trades = Number(row.total_trades);
    const pnl = Number(row.total_pnl);
    sector.total_trades += trades;
    sector.total_pnl += pnl;
    sector.winning_trades += Number(row.winning_trades);
    sector.symbols.push({ symbol: row.symbol, trades, pnl });
    sectorMap.set(industry, sector);
  }
  return { sectorMap, categorizedCount, failedSymbols, uncategorizedSymbols };
}

module.exports = sectorBreakdown;
