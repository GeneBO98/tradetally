const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../../src/utils/tradeQuantity');

describe('import quantity precision', () => {
  test.each([
    ['0.0000000049', 0],
    ['-0.0000000049', 0],
    ['0.000000005', 0.00000001],
    ['-0.000000005', -0.00000001],
    ['12.123456785', 12.12345679]
  ])('rounds %s to storage precision', (input, expected) => {
    expect(normalizePositionQuantity(input)).toBe(expected);
  });

  test('rounds each fill before calculating the balance', () => {
    expect(addQuantity('0.000000005', '0.000000005')).toBe(0.00000002);
    expect(addQuantity(100, -99.99999999)).toBe(0.00000001);
    expect(addQuantity(99.99999999, -100)).toBe(-0.00000001);
  });

  test('compares valid fills at storage precision', () => {
    expect(quantitiesMatch('0.30000000', 0.1 + 0.2)).toBe(true);
    expect(quantitiesMatch(0.3, 0.30000001)).toBe(false);
    expect(quantitiesMatch(NaN, NaN)).toBe(false);
    expect(quantitiesMatch(null, 0)).toBe(false);
  });
});

test('rejects a balance that would silently lose a one-unit change', () => {
  expect(() => addQuantity(1e9, -1e-8)).toThrow(RangeError);
});

test.each([
  [1e20, 1],
  [Number.MAX_SAFE_INTEGER, 2],
  [999999999999, 1.00000001],
  [1e12, 1e-8],
  [-999999999999, -1]
])('rejects quantities outside NUMERIC(20, 8) for %s plus %s', (balance, delta) => {
  expect(() => addQuantity(balance, delta)).toThrow(RangeError);
});
