const { parseCSV } = require('../../src/utils/csvParser');

// A saved column mapping without exit/P&L columns imports each row as a fill.
// The quantity cell must be read the same way as the price cell next to it.
async function importFills(quantity, prices = ['58000,00', '59000,00']) {
  const csv = [
    'Date,Symbol,Side,Quantity,Price',
    `2026-03-02 09:15:00,BTC-EUR,Buy,"${quantity}","${prices[0]}"`,
    `2026-03-02 11:40:00,BTC-EUR,Sell,"${quantity}","${prices[1]}"`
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

describe('custom mapping transaction rows with a decimal comma quantity', () => {
  test.each([
    ['0,5', 0.5, 500],
    ['1,5', 1.5, 1500],
    ['0,025', 0.025, 25]
  ])('reads quantity %s as %s', async (quantity, expectedQuantity, expectedPnl) => {
    const result = await importFills(quantity);

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].quantity).toBe(expectedQuantity);
    expect(result.trades[0].entryPrice).toBe(58000);
    expect(result.trades[0].exitPrice).toBe(59000);
    expect(result.trades[0].pnl).toBeCloseTo(expectedPnl, 6);
  });

  test('still reads comma thousands grouping', async () => {
    const result = await importFills('1,000', ['12.50', '13.00']);

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].quantity).toBe(1000);
    expect(result.trades[0].pnl).toBeCloseTo(500, 6);
  });
});

test('imports the mapped table after metadata with unnamed and quoted columns', async () => {
  const csv = [
    'Account,Statement Date,Time',
    'Date,Symbol,,Description,Side,Quantity,Price',
    '2026-03-02 09:15:00,AAPL,USD,"Apple, Inc.",Buy,10,190',
    '2026-03-02 11:40:00,AAPL,USD,"Apple, Inc.",Sell,10,191'
  ].join('\n');
  const result = await parseCSV(Buffer.from(csv), 'generic', {
    customMapping: {
      delimiter: ',', symbol_column: 'Symbol', entry_date_column: 'Date',
      side_column: 'Side', entry_price_column: 'Price', quantity_column: 'Quantity'
    }
  });
  expect(result.trades).toHaveLength(1);
  expect(result.trades[0]).toMatchObject({ symbol: 'AAPL', quantity: 10, entryPrice: 190, exitPrice: 191 });
});
