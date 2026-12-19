/**
 * Firstrade fills can be fractional. Summing them in floating point leaves a
 * tiny residual (0.1 + 0.2 - 0.3 !== 0), which must still count as flat.
 */

jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/utils/cache', () => ({ get: jest.fn().mockReturnValue(null), set: jest.fn(), del: jest.fn(), data: {} }));
jest.mock('../../src/utils/cusipQueue', () => ({ addToQueue: jest.fn() }));

const { parseFirstradeTransactions } = require('../../src/utils/csv/parsers/firstrade');

function row(action, quantity, price, date) {
  return {
    Symbol: 'AAPL',
    Quantity: quantity,
    Price: price,
    Action: action,
    Description: 'APPLE INC',
    TradeDate: date,
    Amount: '0.00',
    Commission: '0.00',
    Fee: '0.00',
    CUSIP: '',
    RecordType: 'Trade'
  };
}

function context() {
  return { diagnostics: { invalidRows: 0, skippedRows: 0, skippedReasons: [] } };
}

describe('Firstrade fractional share round trips', () => {
  const reversals = require('../../../tests/fixtures/trading-calculation-contracts.json').firstrade_fractional_reversals;

  test.each(reversals)('keeps the short balance after selling $sell', async ({ sell, short_quantity }) => {
    const trades = await parseFirstradeTransactions([
      row('BUY', '0.1', '200', '2025-11-14'),
      row('BUY', '0.2', '200', '2025-11-14'),
      row('SELL', sell, '210', '2025-11-17')
    ], {}, null, context());

    expect(trades).toHaveLength(2);
    expect(trades[0].pnl).toBeCloseTo(3, 8);
    expect(trades[1]).toMatchObject({ side: 'short', quantity: short_quantity, exitTime: null });
  });

  test('adds to an existing fractional position and accounts for stored costs', async () => {
    const existing = {
      AAPL: { side: 'long', quantity: '0.1', entryPrice: '200', commission: '0.25', fees: '0.05' }
    };
    const trades = await parseFirstradeTransactions([
      row('BUY', '0.2', '200', '2025-11-14'),
      row('SELL', '0.3', '210', '2025-11-17')
    ], existing, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(0.3);
    expect(trades[0].pnl).toBeCloseTo(2.7, 8);
  });

  test('closes a long position built from fractional fills', async () => {
    const trades = await parseFirstradeTransactions([
      row('BUY', '0.1', '200.00', '2025-11-14'),
      row('BUY', '0.2', '200.00', '2025-11-14'),
      row('SELL', '0.3', '210.00', '2025-11-17')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('long');
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].exitPrice).toBeCloseTo(210, 8);
    expect(trades[0].quantity).toBeCloseTo(0.3, 8);
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('closes a short position covered by fractional fills', async () => {
    const trades = await parseFirstradeTransactions([
      row('SELL', '0.3', '210.00', '2025-11-14'),
      row('BUY', '0.1', '200.00', '2025-11-17'),
      row('BUY', '0.2', '200.00', '2025-11-18')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].side).toBe('short');
    expect(trades[0].exitTime).toBeTruthy();
    expect(trades[0].exitPrice).toBeCloseTo(200, 8);
    expect(trades[0].pnl).toBeCloseTo(3, 8);
  });

  test('starts a new trade after a fractional round trip', async () => {
    const trades = await parseFirstradeTransactions([
      row('BUY', '0.1', '200.00', '2025-11-14'),
      row('BUY', '0.2', '200.00', '2025-11-14'),
      row('SELL', '0.3', '210.00', '2025-11-17'),
      row('BUY', '1', '205.00', '2025-11-18'),
      row('SELL', '1', '206.00', '2025-11-19')
    ], {}, null, context());

    expect(trades).toHaveLength(2);
    expect(trades.map(t => t.quantity)).toEqual([expect.closeTo(0.3, 8), 1]);
    expect(trades[1].pnl).toBeCloseTo(1, 8);
  });

  test('whole share round trips are unchanged', async () => {
    const trades = await parseFirstradeTransactions([
      row('BUY', '10', '100.00', '2025-11-14'),
      row('SELL', '10', '101.00', '2025-11-17')
    ], {}, null, context());

    expect(trades).toHaveLength(1);
    expect(trades[0].quantity).toBe(10);
    expect(trades[0].pnl).toBeCloseTo(10, 8);
  });
});
