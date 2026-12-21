jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn() }));
jest.mock('../../src/utils/currencyConverter', () => ({ getDailyCrossRate: jest.fn() }));
jest.mock('../../src/services/settingsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserLocalDate: jest.fn() }));

const db = require('../../src/config/database');
const User = require('../../src/models/User');
const currencyConverter = require('../../src/utils/currencyConverter');
const { getUserLocalDate } = require('../../src/utils/timezone');
const controller = require('../../src/controllers/equity.controller');

const response = () => {
  const res = { json: jest.fn(), status: jest.fn(() => res) };
  return res;
};
const body = (res) => res.json.mock.calls[0][0];

describe('equity snapshots in a non-USD display currency', () => {
  let stored;

  beforeEach(() => {
    jest.clearAllMocks();
    stored = null;
    User.getSettings.mockResolvedValue({ display_currency: 'EUR' });
    currencyConverter.getDailyCrossRate.mockResolvedValue(0.8);
    getUserLocalDate.mockResolvedValue('2026-03-10');
    db.query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO equity_snapshots/.test(sql)) {
        stored = { id: 's1', equity_amount: Number(params[1]).toFixed(2), snapshot_date: params[2], notes: params[3] ?? null };
      } else if (/UPDATE equity_snapshots/.test(sql)) {
        stored = { id: 's1', equity_amount: Number(params[0]).toFixed(2), snapshot_date: params[1], notes: params[2] };
      }
      return { rows: stored ? [{ ...stored }] : [] };
    });
  });

  const readBack = async () => {
    const res = response();
    await controller.getEquitySnapshots({ user: { id: 'u' }, query: {} }, res);
    return body(res).data[0].equity_amount;
  };

  it('stores USD on create and shows the amount the user typed', async () => {
    const res = response();
    await controller.createEquitySnapshot({ user: { id: 'u' }, body: { equityAmount: 10000, snapshotDate: '2026-03-09' } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(stored.equity_amount).toBe('12500.00');
    expect(body(res)).toMatchObject({ display_currency: 'EUR', data: { equity_amount: '10000.00' } });
    expect(await readBack()).toBe('10000.00');
  });

  it('does not change an amount that is saved again without edits', async () => {
    const res = response();
    await controller.updateEquitySnapshot({ user: { id: 'u' }, params: { id: 's1' }, body: { equityAmount: 10000, snapshotDate: '2026-03-09' } }, res);

    expect(stored.equity_amount).toBe('12500.00');
    expect(body(res).data.equity_amount).toBe('10000.00');
    expect(await readBack()).toBe('10000.00');
  });

  it("dates the current-equity snapshot by the user's day, in USD", async () => {
    await controller.updateCurrentEquity({ user: { id: 'u' }, body: { accountEquity: 10000 } }, response());

    expect(stored).toMatchObject({ equity_amount: '12500.00', snapshot_date: '2026-03-10' });
  });

  it('refuses to save rather than store a wrong amount when there is no exchange rate', async () => {
    currencyConverter.getDailyCrossRate.mockRejectedValue(new Error('unavailable'));
    const res = response();
    await controller.createEquitySnapshot({ user: { id: 'u' }, body: { equityAmount: 10000, snapshotDate: '2026-03-09' } }, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(stored).toBeNull();
  });

  it('stores the amount as typed for USD users', async () => {
    User.getSettings.mockResolvedValue({ display_currency: 'USD' });
    await controller.createEquitySnapshot({ user: { id: 'u' }, body: { equityAmount: 10000, snapshotDate: '2026-03-09' } }, response());

    expect(stored.equity_amount).toBe('10000.00');
    expect(currencyConverter.getDailyCrossRate).not.toHaveBeenCalled();
  });
});
