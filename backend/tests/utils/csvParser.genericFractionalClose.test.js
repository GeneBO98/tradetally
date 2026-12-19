/**
 * Generic CSV fills can be fractional. Summing them in floating point leaves a
 * tiny residual (0.1 + 0.2 - 0.3 !== 0), which must still count as flat.
 */

jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { parseGenericTransactions } = require('../../src/utils/csv/parsers/generic');

function row(side, quantity, price, time) {
  return {
    Symbol: 'AAPL',
    Date: time,
    Side: side,
    Quantity: quantity,
    Price: price
  };
}

function context() {
  return { diagnostics: { invalidRows: 0, skippedRows: 0, skippedReasons: [] } };
}

describe('Generic CSV fractional share round trips', () => {
  const balances = require('../../../tests/fixtures/trading-calculation-contracts.json').generic_fractional_balances;

  test.each(balances)('preserves eight decimal places for $opening minus $closing', async ({ opening, closing, remaining }) => {
    const trades = await parseGenericTransactions([
      row('Buy', opening, '200', '2025-11-14 10:00:00'),
      row('Sell', closing, '210', '2025-11-14 10:05:00')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    if (remaining) {
      expect(trades[0].exitTime).toBeNull();
      expect(trades[0].quantity).toBeCloseTo(remaining, 12);
    } else {
      expect(trades[0].exitTime).toBeTruthy();
      expect(trades[0].pnl).toBeCloseTo(Number(opening) * 10, 12);
    }
  });

  test.each([
    ['long', 'Buy', 'Sell', '210'],
    ['short', 'Sell', 'Buy', '190']
  ])('adds to and closes a stored %s with decimal strings', async (side, add, close, price) => {
    const existing = {
      AAPL: {
        side, quantity: '0.1', entryPrice: '200', entryTime: '2025-11-14T09:30:00',
        commission: '0.25', fees: '0.05', executions: []
      }
    };
    const trades = await parseGenericTransactions([
      row(add, '0.2', '200', '2025-11-14 10:00:00'),
      row(close, '0.3', price, '2025-11-14 10:05:00')
    ], existing, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].quantity).toBeCloseTo(0.3, 8);
    expect(trades[0].pnl).toBeCloseTo(2.7, 8);
  });

  test('closes a long position built from fractional fills', async () => {
    const trades = await parseGenericTransactions([
      row('Buy', '0.1', '200.00', '2025-11-14 10:00:00'),
      row('Buy', '0.2', '200.00', '2025-11-14 10:05:00'),
      row('Sell', '0.3', '210.00', '2025-11-14 10:10:00')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('long');
    expect(trades[0].exitPrice).toBeCloseTo(210, 8);
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('closes a short position covered by fractional fills', async () => {
    const trades = await parseGenericTransactions([
      row('Sell', '0.3', '210.00', '2025-11-14 10:00:00'),
      row('Buy', '0.1', '200.00', '2025-11-14 10:05:00'),
      row('Buy', '0.2', '200.00', '2025-11-14 10:10:00')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('short');
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].exitPrice).toBeCloseTo(200, 8);
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('starts a new trade after a fractional round trip', async () => {
    const trades = await parseGenericTransactions([
      row('Buy', '0.1', '200.00', '2025-11-14 10:00:00'),
      row('Buy', '0.2', '200.00', '2025-11-14 10:05:00'),
      row('Sell', '0.3', '210.00', '2025-11-14 10:10:00'),
      row('Buy', '1', '205.00', '2025-11-14 11:00:00'),
      row('Sell', '1', '206.00', '2025-11-14 11:30:00')
    ], {}, null, context());

    expect(trades).toHaveLength(2);
    expect(trades.map(t => t.quantity)).toEqual([expect.closeTo(0.3, 8), 1]);
    expect(trades[1].pnl).toBeCloseTo(1, 8);
  });

  test('whole share round trips are unchanged', async () => {
    const trades = await parseGenericTransactions([
      row('Buy', '10', '100.00', '2025-11-14 10:00:00'),
      row('Sell', '10', '101.00', '2025-11-14 10:30:00')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(10);
    expect(trades[0].pnl).toBeCloseTo(10, 8);
  });
});
