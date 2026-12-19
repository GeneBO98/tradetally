const { parseCSV } = require('../../src/utils/csvParser');
const { parseSide } = require('../../src/utils/csv/shared');

// Day-trading platforms (DAS Trader, Lightspeed, TradeStation) mark a short
// sale with the side code "SS"; IBKR-style exports write a sale as "SLD".
async function importShortRound(openSide, closeSide) {
  const csv = [
    'Date,Symbol,Side,Quantity,Price',
    `2026-03-02 09:35:00,AMD,${openSide},100,50.00`,
    `2026-03-02 10:05:00,AMD,${closeSide},100,48.00`
  ].join('\n');

  return parseCSV(Buffer.from(csv), 'generic', {
    customMapping: {
      symbol_column: 'Symbol',
      entry_date_column: 'Date',
      side_column: 'Side',
      entry_price_column: 'Price',
      quantity_column: 'Quantity'
    },
    tradeGroupingSettings: { enabled: false }
  });
}

describe('short sale side codes', () => {
  test.each(['SS', 'ss', ' SS ', 'SLD'])('parseSide reads %p as short', (code) => {
    expect(parseSide(code)).toBe('short');
  });

  test('buy codes stay long', () => {
    expect(parseSide('B')).toBe('long');
    expect(parseSide('BC')).toBe('long');
    expect(parseSide('BOT')).toBe('long');
  });

  test('custom mapping imports an SS / BC round trip as a winning short', async () => {
    const result = await importShortRound('SS', 'BC');

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].side).toBe('short');
    expect(result.trades[0].quantity).toBe(100);
    expect(result.trades[0].entryPrice).toBe(50);
    expect(result.trades[0].exitPrice).toBe(48);
    expect(result.trades[0].pnl).toBeCloseTo(200, 6);
  });
});
