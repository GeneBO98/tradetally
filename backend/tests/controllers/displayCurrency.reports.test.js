// Endpoints whose amounts are stored in USD have to convert once, on the server:
// the frontend only formats.
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({ getDailyCrossRate: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../../src/services/tradeAllocationService', () => ({ getSummary: jest.fn() }));

const User = require('../../src/models/User');
const currencyConverter = require('../../src/utils/currencyConverter');
const Account = require('../../src/models/Account');
const TradeAllocationService = require('../../src/services/tradeAllocationService');
const accounts = require('../../src/controllers/account.controller');
const allocations = require('../../src/controllers/tradeAllocations.controller');

const response = () => {
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  return res;
};

beforeEach(() => {
  jest.restoreAllMocks();
  User.getSettings.mockResolvedValue({ display_currency: 'EUR' });
  currencyConverter.getDailyCrossRate.mockResolvedValue(0.8);
});

test('account cashflow and its daily detail receive the display rate for trades', async () => {
  const cashflow = jest.spyOn(Account, 'getCashflow').mockResolvedValue({ summary: {} });
  const activity = jest.spyOn(Account, 'getDayActivity').mockResolvedValue({ trades: [] });
  const totals = response();
  const day = response();
  await accounts.getCashflow({ user: { id: 'u' }, params: { accountId: 'a' }, query: {} }, totals);
  await accounts.getDayActivity({ user: { id: 'u' }, params: { accountId: 'a' }, query: { date: '2026-03-02' } }, day);

  expect(cashflow).toHaveBeenCalledWith('u', 'a', expect.objectContaining({ tradeRate: 0.8 }));
  expect(activity).toHaveBeenCalledWith('u', 'a', '2026-03-02', { tradeRate: 0.8 });
  expect(totals.json.mock.calls[0][0].display_currency).toBe('EUR');
  expect(day.json.mock.calls[0][0].display_currency).toBe('EUR');
});

test('allocation report amounts are converted once and counts are not', async () => {
  TradeAllocationService.getSummary.mockResolvedValue({
    groups: [{ name: 'Core', trade_count: 3, allocated_pnl: '100.00', allocated_commission: '10.00', allocated_fees: '5.00', allocated_quantity: '40' }],
    monthly: [{ month: '2026-03-01', allocated_pnl: '100.00' }],
    allocated_trade_count: 3
  });
  const res = response();
  await allocations.getSummary({ user: { id: 'u' }, query: {} }, res, jest.fn());

  expect(res.json.mock.calls[0][0]).toMatchObject({
    display_currency: 'EUR',
    groups: [{ trade_count: 3, allocated_pnl: '80.00', allocated_commission: '8.00', allocated_fees: '4.00', allocated_quantity: '40' }],
    monthly: [{ allocated_pnl: '80.00' }],
    allocated_trade_count: 3
  });
});
