const YearWrappedService = require('../../src/services/yearWrappedService');
const YearWrappedEmailScheduler = require('../../src/services/yearWrappedEmailScheduler');

describe('YearWrappedService', () => {
  describe('getBannerWindowForDate', () => {
    it('shows current year from Dec 17 through Dec 31', () => {
      expect(YearWrappedService.getBannerWindowForDate({ year: 2026, month: 12, day: 16 }))
        .toEqual({ inWindow: false, wrappedYear: null });
      expect(YearWrappedService.getBannerWindowForDate({ year: 2026, month: 12, day: 17 }))
        .toEqual({ inWindow: true, wrappedYear: 2026 });
      expect(YearWrappedService.getBannerWindowForDate({ year: 2026, month: 12, day: 31 }))
        .toEqual({ inWindow: true, wrappedYear: 2026 });
    });

    it('shows previous year from Jan 1 through Jan 14', () => {
      expect(YearWrappedService.getBannerWindowForDate({ year: 2027, month: 1, day: 1 }))
        .toEqual({ inWindow: true, wrappedYear: 2026 });
      expect(YearWrappedService.getBannerWindowForDate({ year: 2027, month: 1, day: 14 }))
        .toEqual({ inWindow: true, wrappedYear: 2026 });
      expect(YearWrappedService.getBannerWindowForDate({ year: 2027, month: 1, day: 15 }))
        .toEqual({ inWindow: false, wrappedYear: null });
    });

    it('returns out of window for mid-year dates', () => {
      expect(YearWrappedService.getBannerWindowForDate({ year: 2026, month: 6, day: 15 }))
        .toEqual({ inWindow: false, wrappedYear: null });
    });
  });

  describe('calculateTradingDayStreak', () => {
    const days = (...dates) => dates.map(date => new Date(`${date}T00:00:00`));

    it('does not break on a holiday observed on a Friday or a Monday', () => {
      // July 4, 2026 is a Saturday, so markets closed on Friday July 3.
      expect(YearWrappedService.calculateTradingDayStreak(days('2026-07-02', '2026-07-06'), 2026)).toBe(2);
      // December 25, 2022 was a Sunday, so markets closed on Monday the 26th.
      expect(YearWrappedService.calculateTradingDayStreak(days('2022-12-23', '2022-12-27'), 2022)).toBe(2);
    });

    it('still breaks on a skipped session', () => {
      expect(YearWrappedService.calculateTradingDayStreak(days('2026-07-01', '2026-07-06'), 2026)).toBe(1);
    });
  });

  describe('calculateTradeStreaks', () => {
    it('respects breakeven outcome without breaking win or loss streaks', () => {
      const trades = [
        { outcome: 'win', pnl: 100 },
        { outcome: 'breakeven', pnl: -2.5 }, // net negative due to fees, but breakeven within tolerance
        { outcome: 'win', pnl: 80 },
        { outcome: 'win', pnl: 50 },
        { outcome: 'loss', pnl: -40 },
        { outcome: 'breakeven', pnl: 0.5 },
        { outcome: 'loss', pnl: -60 }
      ];

      expect(YearWrappedService.calculateTradeStreaks(trades)).toEqual({
        longestWinStreak: 3,
        longestLossStreak: 2
      });
    });

    it('falls back to pnl sign when outcome is omitted', () => {
      const trades = [
        { pnl: 10 },
        { pnl: 20 },
        { pnl: 0 },
        { pnl: 30 },
        { pnl: -5 }
      ];
      expect(YearWrappedService.calculateTradeStreaks(trades)).toEqual({
        longestWinStreak: 3,
        longestLossStreak: 1
      });
    });
  });

  describe('getUserLocalDateParts', () => {
    it('resolves date parts in user timezone and falls back safely on invalid timezone', () => {
      // 2026-12-17T02:00:00Z is Dec 16 in America/New_York
      const date = new Date('2026-12-17T02:00:00Z');
      expect(YearWrappedService.getUserLocalDateParts('America/New_York', date))
        .toEqual({ year: 2026, month: 12, day: 16 });
      expect(YearWrappedService.getUserLocalDateParts('UTC', date))
        .toEqual({ year: 2026, month: 12, day: 17 });
      expect(YearWrappedService.getUserLocalDateParts('Invalid/Zone', date))
        .toEqual({ year: 2026, month: 12, day: 17 });
    });
  });
});

describe('YearWrappedEmailScheduler', () => {
  it('returns target year during Dec 17-31 and Jan 1-7 only', () => {
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2026-12-16T12:00:00Z'))).toBeNull();
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2026-12-17T12:00:00Z'))).toBe(2026);
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2026-12-31T12:00:00Z'))).toBe(2026);
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2027-01-01T12:00:00Z'))).toBe(2026);
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2027-01-07T12:00:00Z'))).toBe(2026);
    expect(YearWrappedEmailScheduler.getAnnouncementYear(new Date('2027-01-08T12:00:00Z'))).toBeNull();
  });
});
