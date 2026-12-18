/**
 * Webull fills can be fractional. Summing them in floating point leaves a tiny
 * residual (0.1 + 0.2 - 0.3 !== 0), which must still count as a flat position.
 */

jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { parseWebullTransactions } = require('../../src/utils/csv/parsers/webull');

function row(side, filled, price, time) {
  return {
    Name: 'Apple Inc',
    Symbol: 'AAPL',
    Side: side,
    Status: 'Filled',
    Filled: filled,
    'Total Qty': filled,
    Price: price,
    'Avg Price': price,
    'Time-in-Force': 'DAY',
    'Placed Time': time,
    'Filled Time': time
  };
}

function context() {
  return { diagnostics: { invalidRows: 0, skippedRows: 0, skippedReasons: [] } };
}

describe('Webull fractional share round trips', () => {
  test('keeps a partial exit open until the remaining shares are sold', async () => {
    const fixture = require('../../../tests/fixtures/trading-calculation-contracts.json').webull_fractional_exit;
    const rows = [
      row('Buy', fixture.opening_quantity, fixture.entry_price, '11/14/2025 10:00:00 EST'),
      row('Sell', fixture.partial_quantity, fixture.partial_price, '11/14/2025 10:05:00 EST')
    ];
    const partial = await parseWebullTransactions(rows, {}, context());
    expect(partial).toHaveLength(1);
    expect(partial[0].exitTime).toBeNull();

    rows.push(row('Sell', fixture.final_quantity, fixture.final_price, '11/14/2025 10:10:00 EST'));
    const closed = await parseWebullTransactions(rows, {}, context());
    expect(closed).toHaveLength(1);
    expect(closed[0].exitTime).toBeTruthy();
    expect(closed[0].pnl).toBeCloseTo(fixture.expected_pnl, 8);
  });

  test('closes a long position built from fractional fills', async () => {
    const trades = await parseWebullTransactions([
      row('Buy', '0.1', '200.00', '11/14/2025 10:00:00 EST'),
      row('Buy', '0.2', '200.00', '11/14/2025 10:05:00 EST'),
      row('Sell', '0.3', '210.00', '11/14/2025 10:10:00 EST')
    ], {}, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('long');
    expect(trades[0].exitPrice).toBeCloseTo(210, 8);
    expect(trades[0].exitTime).not.toBeNull();
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('closes a short position covered by fractional fills', async () => {
    const trades = await parseWebullTransactions([
      row('Sell', '0.3', '210.00', '11/14/2025 10:00:00 EST'),
      row('Buy', '0.1', '200.00', '11/14/2025 10:05:00 EST'),
      row('Buy', '0.2', '200.00', '11/14/2025 10:10:00 EST')
    ], {}, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('short');
    expect(trades[0].exitPrice).toBeCloseTo(200, 8);
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('starts a new trade after a fractional round trip', async () => {
    const trades = await parseWebullTransactions([
      row('Buy', '0.1', '200.00', '11/14/2025 10:00:00 EST'),
      row('Buy', '0.2', '200.00', '11/14/2025 10:05:00 EST'),
      row('Sell', '0.3', '210.00', '11/14/2025 10:10:00 EST'),
      row('Buy', '1', '205.00', '11/14/2025 11:00:00 EST'),
      row('Sell', '1', '206.00', '11/14/2025 11:30:00 EST')
    ], {}, context());

    expect(trades).toHaveLength(2);
    expect(trades.map(t => t.quantity)).toEqual([expect.closeTo(0.3, 8), 1]);
    expect(trades[1].pnl).toBeCloseTo(1, 8);
  });

  test('whole share round trips are unchanged', async () => {
    const trades = await parseWebullTransactions([
      row('Buy', '10', '100.00', '11/14/2025 10:00:00 EST'),
      row('Sell', '10', '101.00', '11/14/2025 10:30:00 EST')
    ], {}, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(10);
    expect(trades[0].pnl).toBeCloseTo(10, 8);
  });
});
