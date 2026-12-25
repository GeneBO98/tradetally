jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/timezone', () => ({ getUserTimezone: jest.fn() }));

const db = require('../../../src/config/database');
const { getUserTimezone } = require('../../../src/utils/timezone');
const TaxReportService = require('../../../src/services/tax/taxReportService');
const { realTradeSql } = require('../../../src/utils/sampleDataSql');

describe('TaxReportService trade loading', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    getUserTimezone.mockResolvedValue('America/New_York');
  });

  it('loads real trades with the shared sample and simulation exclusions', async () => {
    const rows = [{ id: 'real-trade' }];
    db.query.mockResolvedValue({ rows });

    await expect(TaxReportService.loadTrades('user-1')).resolves.toBe(rows);

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, values] = db.query.mock.calls[0];
    expect(values).toEqual(['user-1']);
    expect(sql).toContain('FROM trades t');
    expect(sql).toContain('WHERE t.user_id = $1');
    expect(sql).toContain(realTradeSql('t'));
    expect(sql).toContain('COALESCE(t.is_simulated, false) = false');
    expect(sql).toContain('ORDER BY t.entry_time ASC NULLS LAST, t.id ASC');
    // Tax lots need stored amounts and conversion markers, not current FX rates.
    for (const column of ['executions', 'contract_size', 'point_value', 'original_currency',
      'original_entry_price_currency', 'original_exit_price_currency', 'original_pnl_currency']) {
      expect(sql).toContain(column);
    }
  });

  it('retries a missing simulation column without dropping the user or sample filters', async () => {
    const rows = [{ id: 'legacy-trade' }];
    db.query
      .mockRejectedValueOnce(Object.assign(new Error('column t.is_simulated does not exist'), { code: '42703' }))
      .mockResolvedValueOnce({ rows });

    await expect(TaxReportService.loadTrades('user-1')).resolves.toBe(rows);

    expect(db.query).toHaveBeenCalledTimes(2);
    const [firstSql, firstValues] = db.query.mock.calls[0];
    const [retrySql, retryValues] = db.query.mock.calls[1];
    expect(retrySql).toBe(firstSql.replace(
      'COALESCE(t.is_simulated, false) = false',
      "COALESCE((to_jsonb(t)->>'is_simulated')::boolean, false) = false"
    ));
    expect(retryValues).toEqual(firstValues);
    expect(retrySql).toContain('WHERE t.user_id = $1');
    expect(retrySql).toContain(realTradeSql('t'));
  });

  it.each([
    ['42703', 'column t.fees does not exist'],
    ['42501', 'permission denied for table trades']
  ])('propagates unrelated query failures (%s)', async (code, message) => {
    const error = Object.assign(new Error(message), { code });
    db.query.mockRejectedValueOnce(error);

    await expect(TaxReportService.loadTrades('user-1')).rejects.toBe(error);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('keeps next-year open replacements in other accounts for wash sales', async () => {
    db.query.mockResolvedValue({ rows: [
      {
        id: 'loss', symbol: 'AAPL', instrument_type: 'stock', side: 'long', quantity: 10,
        entry_price: 10, exit_price: 8, pnl: -20, commission: 0, fees: 0,
        entry_time: '2025-11-01T15:00:00Z', exit_time: '2025-12-20T15:00:00Z',
        account_identifier: 'ACC-1', original_currency: 'USD'
      },
      {
        id: 'replacement', symbol: 'AAPL', instrument_type: 'stock', side: 'long', quantity: 10,
        entry_price: 9, exit_price: null, pnl: null, commission: 0, fees: 0,
        entry_time: '2026-01-05T15:00:00Z', exit_time: null,
        account_identifier: 'ACC-2', original_currency: 'USD',
        executions: [{ action: 'buy', quantity: 10, price: 9, datetime: '2026-01-05T15:00:00Z' }]
      }
    ] });

    const report = await TaxReportService.generate('user-1', { year: 2025, accounts: ['ACC-1'] });

    const [sql, values] = db.query.mock.calls[0];
    expect(values).toEqual(['user-1']);
    expect(sql).not.toMatch(/exit_time IS NOT NULL|account_identifier\s*=|EXTRACT\s*\(|BETWEEN/i);
    expect(getUserTimezone).toHaveBeenCalledWith('user-1');
    expect(report.timezone).toBe('America/New_York');
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ tradeId: 'loss', adjustmentCode: 'W', adjustmentAmount: 20, gainLoss: 0 });
    expect(report.summary.washSales).toEqual({ count: 1, disallowed: 20 });
  });
});
