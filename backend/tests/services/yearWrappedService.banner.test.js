jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/timezone', () => ({ getUserTimezone: jest.fn(async () => 'UTC') }));

const db = require('../../src/config/database');
const YearWrappedService = require('../../src/services/yearWrappedService');

// Pinned inside the Dec 17-31 window so the tests do not depend on today's date.
const NOW = new Date('2026-12-19T15:00:00Z');
const daysBefore = days => new Date(NOW.getTime() - days * 86400000).toISOString();

describe('YearWrappedService banner eligibility', () => {
  beforeEach(() => db.query.mockReset());

  it('requires at least 10 closed trades and a 30-day-old account', () => {
    const base = { wrappedYear: 2026, closedTrades: 10, accountCreatedAt: daysBefore(30), now: NOW };
    expect(YearWrappedService.getBannerEligibility(base)).toBe(true);
    expect(YearWrappedService.getBannerEligibility({ ...base, closedTrades: 9 })).toBe(false);
    expect(YearWrappedService.getBannerEligibility({ ...base, accountCreatedAt: daysBefore(29) })).toBe(false);
    expect(YearWrappedService.getBannerEligibility({ ...base, accountCreatedAt: null })).toBe(false);
  });

  it('hides the banner for an account created today with one trade', async () => {
    db.query.mockResolvedValue({ rows: [{ created_at: NOW.toISOString(), closed_trades: 1 }] });
    await expect(YearWrappedService.shouldShowBanner('user-1', NOW)).resolves.toEqual({ show: false, year: null });
    const [sql, params] = db.query.mock.calls[0];
    expect(params).toEqual(['user-1', 2026]);
    // Sample trades never count toward the minimum.
    expect(sql).toContain("'sample' = ANY(t.tags)");
  });

  it('shows the banner for an established account with a full year of trades', async () => {
    db.query.mockResolvedValue({ rows: [{ created_at: daysBefore(200), closed_trades: 42 }] });
    await expect(YearWrappedService.shouldShowBanner('user-1', NOW)).resolves.toEqual({ show: true, year: 2026 });
  });

  it('skips the query outside the Wrapped window', async () => {
    await expect(YearWrappedService.shouldShowBanner('user-1', new Date('2026-06-15T12:00:00Z'))).resolves.toEqual({ show: false, year: null });
    expect(db.query).not.toHaveBeenCalled();
  });
});
