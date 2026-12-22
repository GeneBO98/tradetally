const mockCandles = jest.fn();
const mockFeed = { apiKey: null, getStockCandles: jest.fn() };
const mockHistory = jest.fn();
jest.mock('../../src/utils/yahooFinance', () => ({ getCandlesInWindow: (...args) => mockCandles(...args) }));
jest.mock('../../src/utils/finnhub', () => mockFeed);
jest.mock('../../src/services/splitHistory', () => ({ history: (...args) => mockHistory(...args) }));
const { expirationOutcome } = require('../../src/services/optionSettlement');

const bar = (date, open, close) => ({ time: Date.parse(`${date}T14:30:00Z`) / 1000, open, close });
const option = { id: 1, symbol: 'ABC', underlying_symbol: 'ABC', option_type: 'call', strike_price: '100', contract_size: 100,
  entry_time: '2026-01-05T15:00:00Z', expiration_date: '2026-01-16' };

beforeEach(() => {
  jest.resetAllMocks();
  mockFeed.apiKey = null;
  mockHistory.mockResolvedValue([]);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

test.each([
  ['call', 100.01, 'in_the_money'], ['call', 100, 'worthless'], ['call', 99.99, 'worthless'],
  ['put', 99.99, 'in_the_money'], ['put', 100, 'worthless'], ['put', 100.01, 'worthless']
])('a 100 %s with the stock at %s is %s', async (option_type, close, outcome) => {
  mockCandles.mockResolvedValue([bar('2026-01-15', 1, 1), bar('2026-01-16', close, close), bar('2026-01-17', 500, 500)]);
  expect(await expirationOutcome({ ...option, option_type })).toBe(outcome);
});

test('a Saturday expiration settles on Friday', async () => {
  mockCandles.mockResolvedValue([bar('2026-01-16', 90, 105)]);
  expect(await expirationOutcome({ ...option, expiration_date: '2026-01-17' })).toBe('in_the_money');
});

test('later splits are undone before comparing with the strike', async () => {
  // Traded at 120 on expiration day; a later 4:1 split restates it as 30.
  mockHistory.mockResolvedValue([{ date: '2026-03-02', ratio: 4 }]);
  mockCandles.mockResolvedValue([bar('2026-01-16', 30, 30)]);
  expect(await expirationOutcome(option)).toBe('in_the_money');
});

test('a split during the hold leaves the strike in unknown units', async () => {
  mockHistory.mockResolvedValue([{ date: '2026-01-12', ratio: 4 }]);
  mockCandles.mockResolvedValue([bar('2026-01-16', 30, 30)]);
  expect(await expirationOutcome(option)).toBe('unknown');
});

test('weekly index options use the index close; standard ones also check the open', async () => {
  mockCandles.mockResolvedValue([bar('2026-01-16', 6010, 5990)]);
  const index = { ...option, strike_price: 6000 };
  expect(await expirationOutcome({ ...index, symbol: 'SPXW', underlying_symbol: 'SPXW' })).toBe('worthless');
  expect(mockCandles.mock.calls[0][0]).toBe('SPX');
  expect(await expirationOutcome({ ...index, symbol: 'SPX', underlying_symbol: 'SPX' })).toBe('in_the_money');
  expect(mockHistory).not.toHaveBeenCalled();
});

test('no price, no strike or a non-standard contract is unknown, never worthless', async () => {
  mockCandles.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([]);
  expect(await expirationOutcome(option)).toBe('unknown');
  expect(await expirationOutcome(option)).toBe('unknown');
  expect(await expirationOutcome({ ...option, strike_price: null })).toBe('unknown');
  // Options on E-mini futures: ES is also a utility stock.
  expect(await expirationOutcome({ ...option, underlying_symbol: 'ES', contract_size: 50 })).toBe('unknown');
  expect(mockCandles).toHaveBeenCalledTimes(2);
  // DAX index options: the ticker also names a US fund trading near 45.
  mockCandles.mockResolvedValue([bar('2026-01-16', 45, 45)]);
  expect(await expirationOutcome({ ...option, underlying_symbol: 'DAX', contract_size: 5, strike_price: 24000 })).toBe('unknown');
  // A mini contract on an ordinary stock is still settled by that stock.
  expect(await expirationOutcome({ ...option, contract_size: 10, strike_price: 50 })).toBe('worthless');
});

test('the configured provider is preferred, with Yahoo behind it', async () => {
  mockFeed.apiKey = 'key';
  mockFeed.getStockCandles.mockResolvedValueOnce([bar('2026-01-16', 90, 90)]).mockRejectedValueOnce(new Error('403'));
  mockCandles.mockResolvedValue([bar('2026-01-16', 110, 110)]);
  expect(await expirationOutcome(option)).toBe('worthless');
  expect(mockCandles).not.toHaveBeenCalled();
  expect(await expirationOutcome(option)).toBe('in_the_money');
});

test('an incomplete split history never decides an expiration', async () => {
  mockCandles.mockResolvedValue([bar('2026-01-16', 5, 5)]);
  const incomplete = retry => async (trade, first, options) => {
    if (options?.complete) throw Object.assign(new Error('incomplete'), { retry });
    return [];
  };
  // The feed was busy: look again later, whatever the price says.
  mockHistory.mockImplementation(incomplete(true));
  expect(await expirationOutcome(option)).toBe('unknown');
  // No source of splits: $5 against $100 may be a missed 20:1, $90 is not.
  mockHistory.mockImplementation(incomplete(false));
  expect(await expirationOutcome(option)).toBe('unknown');
  mockCandles.mockResolvedValue([bar('2026-01-16', 90, 90)]);
  expect(await expirationOutcome(option)).toBe('worthless');
});
