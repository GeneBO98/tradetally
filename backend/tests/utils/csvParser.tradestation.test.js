const fs = require('fs');
const path = require('path');
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
const { parseCSV } = require('../../src/utils/csvParser');

const fixture = fs.readFileSync(path.resolve(__dirname, '../../../.github/scripts/upgrade-trades.csv'));
const header = fixture.toString().split(/\r?\n/)[0];
const parse = (rows, context = {}) => parseCSV(Buffer.from([header, ...rows].join('\n')),
  'tradestation', { userTimezone: 'America/New_York', ...context });
const fill = (side, qty, price, minute, symbol = 'NVDA', account = '12345') =>
  `${account},4/30/26,5/1/26,USD,2,${side},${symbol},${qty},${price},9:${minute}:00,1.50,0.03,0,0,0,0,0,,,,,,`;

describe('TradeStation transactions', () => {
  test('imports the upgrade fixture as a long round trip', async () => {
    const { trades, diagnostics } = await parseCSV(fixture, 'tradestation', {});
    expect(trades).toMatchObject([{ symbol: 'HCAI', side: 'long', quantity: 100,
      entryPrice: 11.02, exitPrice: 11.61, accountIdentifier: '12345', commission: 1.98, fees: 0.1 }]);
    expect(diagnostics.consumedRows).toBe(2);
  });

  test('orders and weights scale-ins and preserves each execution', async () => {
    const { trades } = await parse([fill('B', 100, 172, 45), fill('B', 100, 170, 40), fill('S', 200, 175, 55)]);
    expect(trades).toMatchObject([{ quantity: 200, entryPrice: 171, exitPrice: 175, commission: 4.5,
      executions: [{ action: 'buy', price: 170 }, { action: 'buy', price: 172 }, { action: 'sell', quantity: 200 }] }]);
    expect(trades[0].executions[0].datetime).toBe(trades[0].entryTime);
    expect(trades[0].entryTime).toContain('13:40:00');
  });

  test('weights partial exits', async () => {
    const { trades } = await parse([fill('B', 200, 160, 40, 'AMD'), fill('S', 100, 162, 45, 'AMD'), fill('S', 100, 164, 55, 'AMD')]);
    expect(trades).toMatchObject([{ quantity: 200, exitPrice: 163 }]);
  });

  test.each([['SS', 'B'], ['SS', 'BC'], ['S', 'B']])('closes a short with %s and %s', async (sell, buy) => {
    const { trades } = await parse([fill(sell, 50, 345, 40, 'TSLA'), fill(buy, 50, 343, 45, 'TSLA')]);
    expect(trades).toMatchObject([{ side: 'short', quantity: 50, entryPrice: 345, exitPrice: 343 }]);
  });

  test('groups overlapping lots until flat and separates the next same-day round trip', async () => {
    const { trades } = await parse([fill('B', 30, 10, 30), fill('S', 10, 11, 31), fill('B', 10, 14, 32),
      fill('S', 30, 15, 33), fill('B', 20, 12, 34), fill('S', 20, 16, 35)]);
    expect(trades).toMatchObject([{ quantity: 40, entryPrice: 11, exitPrice: 14 }, { quantity: 20, entryPrice: 12, exitPrice: 16 }]);
  });

  test('splits a reversal and its costs without double counting the source row', async () => {
    const { trades, diagnostics } = await parse([fill('B', 100, 10, 30), fill('S', 150, 12, 31)]);
    expect(trades).toMatchObject([{ side: 'long', quantity: 100, exitPrice: 12, commission: 2.5 },
      { side: 'short', quantity: 50, entryPrice: 12, commission: 0.5, exitPrice: null }]);
    expect(trades[1].executions[0].fees).toBeCloseTo(0.01);
    expect(diagnostics.consumedRows).toBe(2);
  });

  test('isolates accounts trading the same symbol', async () => {
    const { trades } = await parse([fill('B', 10, 10, 30), fill('SS', 10, 11, 31, 'NVDA', '00234'),
      fill('S', 10, 12, 32), fill('BC', 10, 13, 33, 'NVDA', '00234')]);
    expect(trades).toMatchObject([{ accountIdentifier: '12345', exitPrice: 12 }, { accountIdentifier: '00234', exitPrice: 13 }]);
  });

  test('honors a selected account', async () => {
    const { trades } = await parse([fill('B', 10, 10, 30)], { selectedAccountId: 'selected' });
    expect(trades[0].accountIdentifier).toBe('selected');
  });

  test('accounts for all rows including identical fills and rejected records', async () => {
    const { trades, diagnostics } = await parse([...Array(56).fill(fill('B', 1, 10, 30)), fill('S', 56, 12, 31),
      fill('?', 1, 10, 32), fill('B', 0, 10, 33), fill('B', 1, '', 34)]);
    expect(diagnostics).toMatchObject({ totalRows: 60, consumedRows: 57, parsedRows: 1 });
    expect(diagnostics.skippedRows + diagnostics.invalidRows).toBe(3);
    expect(diagnostics.skippedReasons.map(r => r.row)).toEqual([58, 59, 60]);
    expect(trades[0].executions).toHaveLength(57);
  });

  test('counts malformed CSV records skipped by the tokenizer', async () => {
    const { diagnostics } = await parse([fill('B', 1, 10, 30), '12345,"unterminated']);
    expect(diagnostics).toMatchObject({ totalRows: 2, consumedRows: 1, skippedRows: 1 });
    expect(diagnostics.skippedReasons).toHaveLength(1);
  });

  test('counts each rejected futures fill when the multiplier is unknown', async () => {
    const { diagnostics } = await parse([fill('B', 1, 10, 30), fill('B', 1, 10, 31, 'ZZTZ6'), fill('S', 1, 11, 32, 'ZZTZ6')]);
    expect(diagnostics).toMatchObject({ totalRows: 3, consumedRows: 1, invalidRows: 2 });
    expect(diagnostics.skippedReasons).toHaveLength(2);
  });
});
