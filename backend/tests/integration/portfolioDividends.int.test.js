const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const PortfolioService = require('../../src/services/portfolioService');

describe('dividends under an account filter (real database)', () => {
  let user_id;
  let holding_id;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    user_id = (await db.query(
      `INSERT INTO users (email, username, password_hash) VALUES ($1, $2, 'test') RETURNING id`,
      [`dividends-${suffix}@example.com`, `dividends_${suffix}`]
    )).rows[0].id;
    holding_id = (await db.query(
      `INSERT INTO investment_holdings (user_id, symbol, total_shares, total_cost_basis, total_dividends_received, dividend_yield_on_cost)
       VALUES ($1, 'KO', 100, 5000, 140, 2.8) RETURNING id`, [user_id]
    )).rows[0].id;
    const lot = (shares, date, account) => db.query(
      `INSERT INTO investment_lots (holding_id, user_id, shares, cost_per_share, total_cost, purchase_date, account_identifier)
       VALUES ($1, $2, $3, 50, $4, $5, $6)`, [holding_id, user_id, shares, shares * 50, date, account]
    );
    await lot(60, '2026-01-05', 'ira');
    await lot(20, '2026-01-05', 'taxable');
    await lot(20, '2026-05-01', 'taxable');
    const dividend = (amount, date) => db.query(
      `INSERT INTO investment_dividends (holding_id, user_id, symbol, dividend_per_share, shares_held, total_amount, payment_date)
       VALUES ($1, $2, 'KO', 0.5, 80, $3, $4)`, [holding_id, user_id, amount, date]
    );
    await dividend(40, '2026-04-01'); // ira 60 of 80 shares
    await dividend(100, '2026-07-01'); // ira 60 of 100 shares
  });

  afterAll(async () => {
    if (user_id) await db.query('DELETE FROM users WHERE id = $1', [user_id]);
    await db.pool.end();
  });

  const total = async (accounts) => (await PortfolioService._getManualPositions(user_id, accounts))[0].totalDividendsReceived;
  const range = async (accounts) => (await PortfolioService._getRecordedDividendsForRange(user_id, accounts, '2026-01-01', '2026-12-31'))
    .map(row => row.total_amount);

  test('each account gets its share of the shares held on the payment date', async () => {
    expect(await total([])).toBe(140);
    expect(await total(['ira'])).toBeCloseTo(30 + 60);
    expect(await total(['taxable'])).toBeCloseTo(10 + 40);
    expect(await range([])).toEqual([40, 100]);
    expect(await range(['ira'])).toEqual([30, 60]);
    expect(await range(['taxable'])).toEqual([10, 40]);
  });

  test('yield on cost is measured against the filtered cost', async () => {
    const [position] = await PortfolioService._getManualPositions(user_id, ['ira']);
    expect(position.dividendYieldOnCost).toBeCloseTo(90 / 3000 * 100);
  });

  test('a dividend paid before any recorded purchase is split by all lots', async () => {
    await db.query("UPDATE investment_dividends SET payment_date = '2025-12-01' WHERE holding_id = $1 AND total_amount = 100", [holding_id]);
    expect(await total(['ira'])).toBeCloseTo(30 + 60);
    expect(await total(['taxable'])).toBeCloseTo(10 + 40);
  });
});
