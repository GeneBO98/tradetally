// Issue #435: the trade list can be filtered by whether a trade has a
// playbook (adherence) review, so "Review trades" on the Playbooks page can
// open just the trades that still need one.

jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({
  getUserTimezone: jest.fn().mockResolvedValue('America/New_York'),
  getUserLocalDate: jest.fn()
}));
jest.mock('../../src/services/achievementService', () => ({}));
jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn().mockResolvedValue({ statistics_calculation: 'average' })
}));
jest.mock('../../src/services/tierService', () => ({
  isProUser: jest.fn()
}));

const TierService = require('../../src/services/tierService');
const TradeQueries = require('../../src/services/tradeQueries');
const { parseTradeFilters, tradeFilterProfiles } = require('../../src/utils/tradeFilters');

describe('playbook_review filter parsing', () => {
  test.each(['tradeList', 'tradeCount', 'tradeExport', 'analytics'])(
    'the %s profile reads playbook_review',
    (profile) => {
      const filters = parseTradeFilters({ playbook_review: 'unreviewed' }, tradeFilterProfiles[profile]);
      expect(filters.playbook_review).toBe('unreviewed');
    }
  );

  test('accepts reviewed/unreviewed in any case and ignores anything else', () => {
    const parse = (value) =>
      parseTradeFilters({ playbook_review: value }, tradeFilterProfiles.tradeList).playbook_review;
    expect(parse('reviewed')).toBe('reviewed');
    expect(parse(' Unreviewed ')).toBe('unreviewed');
    expect(parse('')).toBeUndefined();
    expect(parse('yes')).toBeUndefined();
    expect(parse(['reviewed'])).toBeUndefined();
    expect(parse(undefined)).toBeUndefined();
  });
});

describe('playbook_review WHERE clause', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    TierService.isProUser.mockResolvedValue(true);
  });

  test('unreviewed keeps trades without an adherence review', async () => {
    const { whereClause } = await TradeQueries._buildWhereClause('user-1', { playbook_review: 'unreviewed' });
    expect(whereClause).toMatch(
      /AND NOT \(EXISTS \(SELECT 1 FROM trade_playbook_reviews tpr WHERE tpr\.trade_id = t\.id AND tpr\.user_id = t\.user_id AND tpr\.review_type = 'adherence'\)/
    );
  });

  test('reviewed keeps trades with an adherence review', async () => {
    const { whereClause } = await TradeQueries._buildWhereClause('user-1', { playbook_review: 'reviewed' });
    expect(whereClause).toMatch(/AND \(EXISTS \(SELECT 1 FROM trade_playbook_reviews tpr/);
    expect(whereClause).not.toMatch(/NOT \(EXISTS \(SELECT 1 FROM trade_playbook_reviews/);
  });

  test('binds no parameters, so later placeholders stay aligned', async () => {
    const base = { qualityGrades: ['A'], side: 'long' };
    const without = await TradeQueries._buildWhereClause('user-1', base);
    const withReview = await TradeQueries._buildWhereClause('user-1', { ...base, playbook_review: 'unreviewed' });

    expect(withReview.values).toEqual(without.values);
    // Callers append LIMIT/OFFSET at paramCount, so it must still be the next free slot
    expect(withReview.paramCount).toBe(without.paramCount);
    expect(withReview.paramCount).toBe(withReview.values.length + 1);
  });

  test('is ignored for free users, like the other Pro filters', async () => {
    TierService.isProUser.mockResolvedValue(false);
    const { whereClause } = await TradeQueries._buildWhereClause('user-1', {
      symbol: 'AAPL',
      playbook_review: 'unreviewed'
    });
    expect(whereClause).not.toMatch(/trade_playbook_reviews/);
    expect(TierService.isProUser).toHaveBeenCalledWith('user-1');
  });
});
