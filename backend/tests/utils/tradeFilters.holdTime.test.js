const { parseTradeFilters, tradeFilterProfiles } = require('../../src/utils/tradeFilters');
const { HOLD_TIME_SECONDS, HOLD_BANDS } = require('../../src/utils/holdTimeRanges');

test.each(['tradeList', 'tradeCount', 'analytics'])('the %s profile reads the hold time and account filters', profile => {
  expect(parseTradeFilters({ holdTime: '1-7 days', accounts: 'A,B' }, tradeFilterProfiles[profile]))
    .toMatchObject({ holdTime: '1-7 days', accounts: ['A', 'B'] });
});

test('the count is taken over the same filters as the list it sits next to', () => {
  expect(tradeFilterProfiles.tradeCount.fields).toEqual(tradeFilterProfiles.tradeList.fields);
});

test('the overview ranges follow on from each other with no gap or overlap', () => {
  const ranges = HOLD_BANDS.map(band => HOLD_TIME_SECONDS[band]);
  expect(ranges[0][0]).toBe(0);
  ranges.slice(1).forEach(([from], i) => expect(from).toBe(ranges[i][1]));
  expect(ranges.at(-1)[1]).toBeNull();
});
