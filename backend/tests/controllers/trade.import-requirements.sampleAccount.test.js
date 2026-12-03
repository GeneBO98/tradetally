jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/Account', () => ({ findByUser: jest.fn() }));
jest.mock('../../src/utils/imageProcessor', () => ({}));
jest.mock('../../src/services/tierService', () => ({}));

const db = require('../../src/config/database');
const Account = require('../../src/models/Account');
const tradeController = require('../../src/controllers/trade.controller');

function createRes() {
  return {
    payload: null,
    status() { return this; },
    json(body) { this.payload = body; return this; }
  };
}

const sampleAccount = { id: 'a-sample', account_name: 'Sample Account', account_identifier: 'SAMPLE', broker: 'Other', is_primary: true };
const realAccount = { id: 'a-real', account_name: 'AMP Futures', account_identifier: 'AMP-1', broker: 'tradingview', is_primary: false };

async function requirements() {
  const res = createRes();
  const next = jest.fn();
  await tradeController.checkImportRequirements({ user: { id: 'user-1' } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.payload;
}

// A new user's only account used to be the Sample Account, and the picker made
// them file real imports under it, mixing real trades with sample ones.
describe('import requirements and the Sample Account', () => {
  beforeEach(() => jest.clearAllMocks());

  test('hides an unused Sample Account, so a new user is not forced to pick it', async () => {
    Account.findByUser.mockResolvedValue([sampleAccount]);
    db.query.mockResolvedValue({ rows: [] });

    const payload = await requirements();

    expect(payload).toEqual({ requiresAccountSelection: false, accounts: [] });
  });

  test('lists the other accounts without the unused Sample Account', async () => {
    Account.findByUser.mockResolvedValue([sampleAccount, realAccount]);
    db.query.mockResolvedValue({ rows: [] });

    const payload = await requirements();

    expect(payload.requiresAccountSelection).toBe(true);
    expect(payload.accounts.map(a => a.id)).toEqual(['a-real']);
  });

  test('keeps the Sample Account listed once the user imports real trades into it', async () => {
    Account.findByUser.mockResolvedValue([sampleAccount]);
    db.query.mockResolvedValue({ rows: [{ '?column?': 1 }] });

    const payload = await requirements();

    expect(payload.accounts.map(a => a.id)).toEqual(['a-sample']);
  });

  test('keeps a renamed sample account without checking its trades', async () => {
    Account.findByUser.mockResolvedValue([{ ...sampleAccount, account_name: '0DTE Options' }]);

    const payload = await requirements();

    expect(payload.accounts.map(a => a.id)).toEqual(['a-sample']);
    expect(db.query).not.toHaveBeenCalled();
  });
});
