jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/activityTrackingService', () => ({ trackEvent: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({ rebuildUserGroupsSafe: jest.fn() }));

const db = require('../../src/config/database');
const activityTrackingService = require('../../src/services/activityTrackingService');
const SampleDataService = require('../../src/services/sampleDataService');

// Sample trades are removed once the user's own trades land, so a futures
// import never shows the seeded AAPL/NVDA/TSLA trades beside it.
describe('SampleDataService.removeAfterRealImport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  test('removes sample data after a real import and records why', async () => {
    jest.spyOn(SampleDataService, 'hasSampleData').mockResolvedValue(true);
    const remove = jest.spyOn(SampleDataService, 'removeForUser')
      .mockResolvedValue({ trades_deleted: 13, diary_entries_deleted: 2, accounts_deleted: 1 });
    db.query.mockResolvedValue({ rows: [{ email: 'trader@example.com' }] });

    const result = await SampleDataService.removeAfterRealImport('user-1', { source: 'csv_import' });

    expect(remove).toHaveBeenCalledWith('user-1');
    expect(result.trades_deleted).toBe(13);
    expect(activityTrackingService.trackEvent).toHaveBeenCalledWith(
      'user-1', 'sample_data.auto_removed', 'onboarding', { source: 'csv_import', trades_deleted: 13 }
    );
  });

  test('does nothing when the account has no sample data', async () => {
    jest.spyOn(SampleDataService, 'hasSampleData').mockResolvedValue(false);
    const remove = jest.spyOn(SampleDataService, 'removeForUser');

    expect(await SampleDataService.removeAfterRealImport('user-1')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('leaves the shared demo account alone', async () => {
    jest.spyOn(SampleDataService, 'hasSampleData').mockResolvedValue(true);
    const remove = jest.spyOn(SampleDataService, 'removeForUser');
    db.query.mockResolvedValue({ rows: [{ email: 'Demo@Example.com' }] });

    expect(await SampleDataService.removeAfterRealImport('demo-user', { source: 'broker_sync' })).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  test('never throws, so a removal failure cannot fail the import', async () => {
    jest.spyOn(SampleDataService, 'hasSampleData').mockResolvedValue(true);
    db.query.mockResolvedValue({ rows: [{ email: 'trader@example.com' }] });
    jest.spyOn(SampleDataService, 'removeForUser').mockRejectedValue(new Error('db down'));

    await expect(SampleDataService.removeAfterRealImport('user-1')).resolves.toBeNull();
  });
});

// Prod holds real data that a tag-only delete would take: real trades tagged
// 'sample', retitled sample journal entries with the user's own notes, and
// thousands of real trades imported into the Sample Account.
describe('SampleDataService.removeForUser only deletes untouched sample rows', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    db.query.mockResolvedValue({ rowCount: 0, rows: [] });
  });

  function sqlFor(table) {
    const call = db.query.mock.calls.find(([sql]) => sql.includes(`DELETE FROM ${table}`));
    return call;
  }

  test('requires broker Sample as well as the sample tag for trades', async () => {
    await SampleDataService.removeForUser('user-1');
    const [sql] = sqlFor('trades');
    expect(sql).toMatch(/broker = 'Sample'/);
    expect(sql).toMatch(/'sample' = ANY\(tags\)/);
  });

  test('deletes the journal entry only while its title and opening text are unedited', async () => {
    await SampleDataService.removeForUser('user-1');
    const [sql, params] = sqlFor('diary_entries');
    expect(sql).toMatch(/title = \$2 AND content LIKE \$3/);
    expect(params).toEqual([
      'user-1',
      'Sample Journal Entry',
      'This is an example journal entry to show you how the trading journal works.%'
    ]);
  });

  test('keeps the Sample Account when it was renamed or real trades use it', async () => {
    await SampleDataService.removeForUser('user-1');
    const [sql, params] = sqlFor('user_accounts');
    expect(sql).toMatch(/account_name = \$3/);
    expect(sql).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM trades t WHERE t.user_id = a.user_id AND t.account_identifier = \$2/);
    expect(params).toEqual(['user-1', 'SAMPLE', 'Sample Account']);
    // Sample trades go first, so only real trades can keep the account alive.
    const order = db.query.mock.calls.map(([q]) => q);
    expect(order.findIndex(q => q.includes('DELETE FROM trades')))
      .toBeLessThan(order.findIndex(q => q.includes('DELETE FROM user_accounts')));
  });
});
