/**
 * tastytrade CSV rows whose option columns are blank fall back to the OCC
 * contract in Symbol. The fallback must take the call/put side from the OCC
 * symbol too, instead of assuming a put.
 */

jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { parseTastytradeTransactions } = require('../../src/utils/csv/parsers/tastytrade');

function optionRow(overrides) {
  return {
    Date: '2026-02-02T10:00:00-0500',
    Type: 'Trade',
    Action: 'BUY_TO_OPEN',
    Symbol: 'IBM   260220C00265000',
    'Instrument Type': 'Equity Option',
    Quantity: '1',
    'Average Price': '-500.00',
    Commissions: '-1.00',
    Fees: '-0.14',
    Multiplier: '100',
    'Root Symbol': '',
    'Underlying Symbol': '',
    'Expiration Date': '',
    'Strike Price': '',
    'Call or Put': '',
    ...overrides
  };
}

function roundTrip(overrides = {}) {
  return [
    optionRow(overrides),
    optionRow({
      Date: '2026-02-05T10:00:00-0500',
      Action: 'SELL_TO_CLOSE',
      'Average Price': '650.00',
      Commissions: '0.00',
      ...overrides
    })
  ];
}

describe('tastytrade CSV option metadata fallback from the OCC symbol', () => {
  const cases = require('../../../tests/fixtures/trading-calculation-contracts.json').tastytrade_occ_cases;

  test.each(cases)('$description', async ({ columns, option_type, strike_price }) => {
    const trades = await parseTastytradeTransactions(roundTrip(columns), {}, {});

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      underlyingSymbol: 'IBM',
      optionType: option_type,
      strikePrice: strike_price
    });
  });

  test('a call with blank option columns is imported as a call', async () => {
    const trades = await parseTastytradeTransactions(roundTrip(), {}, {});

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      symbol: 'IBM',
      instrumentType: 'option',
      underlyingSymbol: 'IBM',
      expirationDate: '2026-02-20',
      strikePrice: 265,
      optionType: 'call'
    });
  });

  test('a blank Call or Put column alone still reads the side from the OCC symbol', async () => {
    const trades = await parseTastytradeTransactions(roundTrip({
      'Root Symbol': 'IBM',
      'Underlying Symbol': 'IBM',
      'Expiration Date': '2/20/26',
      'Strike Price': '265'
    }), {}, {});

    expect(trades).toHaveLength(1);
    expect(trades[0].optionType).toBe('call');
  });

  test('an unpadded OCC symbol is parsed too', async () => {
    const trades = await parseTastytradeTransactions(roundTrip({ Symbol: 'IBM260220C00265000' }), {}, {});

    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({
      underlyingSymbol: 'IBM',
      expirationDate: '2026-02-20',
      strikePrice: 265,
      optionType: 'call'
    });
  });

  test('a put OCC symbol stays a put and the Call or Put column still wins', async () => {
    const put = await parseTastytradeTransactions(roundTrip({ Symbol: 'IBM   260220P00265000' }), {}, {});
    expect(put[0].optionType).toBe('put');

    const column = await parseTastytradeTransactions(roundTrip({ 'Call or Put': 'PUT' }), {}, {});
    expect(column[0].optionType).toBe('put');
  });
});
