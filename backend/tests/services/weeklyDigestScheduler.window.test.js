const WeeklyDigestScheduler = require('../../src/services/weeklyDigestScheduler');

describe('WeeklyDigestScheduler.getWindow', () => {
  test('covers the Monday-Sunday week before a Monday run', () => {
    expect(WeeklyDigestScheduler.getWindow(new Date('2026-03-09T13:00:00Z')))
      .toEqual({ startStr: '2026-03-02', endStr: '2026-03-08' });
  });

  test('consecutive weekly runs tile with no gap or overlap', () => {
    const first = WeeklyDigestScheduler.getWindow(new Date('2026-03-09T00:30:00Z'));
    const next = WeeklyDigestScheduler.getWindow(new Date('2026-03-16T23:30:00Z'));
    expect(first.endStr).toBe('2026-03-08');
    expect(next.startStr).toBe('2026-03-09');
    expect(next.endStr).toBe('2026-03-15');
  });
});
