jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const { parseTradeFilters, tradeFilterProfiles, restrictFiltersToTier } = require('../../src/utils/tradeFilters');

test.each(['tradeList', 'tradeCount', 'tradeExport', 'analytics'])('the %s profile reads needs_review', profile => {
  expect(parseTradeFilters({ needs_review: 'true' }, tradeFilterProfiles[profile]).needs_review).toBe(true);
  expect(parseTradeFilters({ needs_review: 'no' }, tradeFilterProfiles[profile]).needs_review).toBeUndefined();
});

test('it stays available on the free plan, because the notice links to it', async () => {
  expect(await restrictFiltersToTier('user', { needs_review: true })).toEqual({ needs_review: true });
});
