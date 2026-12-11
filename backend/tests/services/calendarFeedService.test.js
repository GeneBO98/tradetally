jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({
  isBillingEnabled: jest.fn(),
  getUserTier: jest.fn()
}));
jest.mock('../../src/services/tradeQueries', () => ({
  _buildWhereClause: jest.fn(async (userId) => ({ whereClause: 'WHERE t.user_id = $1', values: [userId] }))
}));
jest.mock('../../src/utils/timezone', () => ({
  ...jest.requireActual('../../src/utils/timezone'),
  getUserTimezone: jest.fn()
}));

const crypto = require('crypto');
const db = require('../../src/config/database');
const TierService = require('../../src/services/tierService');
const { getUserTimezone } = require('../../src/utils/timezone');
const { unfold } = require('../../src/utils/icalendar');
const service = require('../../src/services/calendarFeedService');

const USER_ID = '11111111-1111-1111-1111-111111111111';

function feedRow(overrides = {}) {
  return {
    user_id: USER_ID,
    token_hash: 'a'.repeat(64),
    include_earnings: true,
    include_watchlists: true,
    include_dca_reminders: true,
    weekly_review_enabled: false,
    weekly_review_day: 0,
    weekly_review_time: '17:00',
    token_created_at: null,
    last_accessed_at: null,
    ...overrides
  };
}

function routeQueries(handlers) {
  db.query.mockImplementation(async (sql, params) => {
    for (const [pattern, handler] of handlers) {
      if (pattern.test(sql)) return handler(sql, params);
    }
    return { rows: [] };
  });
}

function logicalLines(ics) {
  return unfold(ics).split('\r\n');
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.FRONTEND_URL = 'https://app.example.com';
  delete process.env.API_BASE_URL;
  getUserTimezone.mockResolvedValue('America/New_York');
  TierService.isBillingEnabled.mockResolvedValue(true);
  TierService.getUserTier.mockResolvedValue('pro');
});

describe('tokens', () => {
  test('generates 64 hex characters from 32 random bytes and hashes with SHA-256', () => {
    const token = service.generateToken();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(service.generateToken()).not.toBe(token);
    expect(service.hashToken(token)).toBe(crypto.createHash('sha256').update(token).digest('hex'));
  });

  test('builds the feed URL on the API origin, stripping a trailing /api', () => {
    process.env.API_BASE_URL = 'https://api.example.com/api/';
    expect(service.buildFeedUrl('ab'.repeat(32))).toBe(`https://api.example.com/api/calendar-feed/${'ab'.repeat(32)}.ics`);
    delete process.env.API_BASE_URL;
    expect(service.buildFeedUrl('cd'.repeat(32))).toBe(`https://app.example.com/api/calendar-feed/${'cd'.repeat(32)}.ics`);
  });

  test('rotateToken stores only the hash and returns the plain URL once', async () => {
    let storedHash;
    routeQueries([
      [/INSERT INTO calendar_feeds/, (_sql, params) => {
        storedHash = params[1];
        return { rows: [feedRow({ token_hash: params[1], token_created_at: new Date() })] };
      }]
    ]);
    const result = await service.rotateToken(USER_ID);
    const token = /calendar-feed\/([a-f0-9]{64})\.ics$/.exec(result.feedUrl)[1];
    expect(storedHash).toBe(service.hashToken(token));
    expect(storedHash).not.toBe(token);
    expect(JSON.stringify(db.query.mock.calls)).not.toContain(token);
    expect(result).toMatchObject({ enabled: true, active: true, earningsAvailable: true });
  });

  test('findFeedByToken rejects malformed tokens without querying', async () => {
    for (const bad of ['', 'abc', 'A'.repeat(64), `${'a'.repeat(64)}x`, null, 42]) {
      await expect(service.findFeedByToken(bad)).resolves.toBeNull();
    }
    expect(db.query).not.toHaveBeenCalled();
  });

  test('findFeedByToken looks up by hash and returns null for unknown or revoked tokens', async () => {
    const token = 'b'.repeat(64);
    const hash = service.hashToken(token);
    routeQueries([[/FROM calendar_feeds/, (_sql, params) => ({ rows: params[0] === hash ? [feedRow({ token_hash: hash })] : [] })]]);

    await expect(service.findFeedByToken(token)).resolves.toMatchObject({ user_id: USER_ID });
    expect(db.query.mock.calls[0][1]).toEqual([hash]);
    await expect(service.findFeedByToken('c'.repeat(64))).resolves.toBeNull();

    routeQueries([[/FROM calendar_feeds/, () => ({ rows: [feedRow({ token_hash: null })] })]]);
    await expect(service.findFeedByToken(token)).resolves.toBeNull();
  });

  test('revokeToken clears the hash and keeps settings', async () => {
    routeQueries([[/UPDATE calendar_feeds\s+SET token_hash = NULL/, () => ({ rows: [feedRow({ token_hash: null, weekly_review_enabled: true })] })]]);
    const status = await service.revokeToken(USER_ID);
    expect(status.active).toBe(false);
    expect(status.settings.weeklyReviewEnabled).toBe(true);
  });
});

describe('settings', () => {
  test('validates types and ranges', () => {
    const base = service.DEFAULT_SETTINGS;
    expect(service.validateSettingsInput(null, base).error).toBeTruthy();
    expect(service.validateSettingsInput({ includeEarnings: 'yes' }, base).error).toMatch(/includeEarnings/);
    expect(service.validateSettingsInput({ includeDcaReminders: 'yes' }, base).error).toMatch(/includeDcaReminders/);
    expect(service.validateSettingsInput({ weeklyReviewDay: 7 }, base).error).toMatch(/weeklyReviewDay/);
    expect(service.validateSettingsInput({ weeklyReviewDay: 1.5 }, base).error).toMatch(/weeklyReviewDay/);
    expect(service.validateSettingsInput({ weeklyReviewTime: '24:00' }, base).error).toMatch(/weeklyReviewTime/);
    expect(service.validateSettingsInput({ weeklyReviewTime: '9:00' }, base).error).toMatch(/weeklyReviewTime/);
    expect(service.validateSettingsInput({ includeDcaReminders: false, weeklyReviewEnabled: true, weeklyReviewDay: 5, weeklyReviewTime: '16:30' }, base).settings)
      .toEqual({ ...base, includeDcaReminders: false, weeklyReviewEnabled: true, weeklyReviewDay: 5, weeklyReviewTime: '16:30' });
  });

  test('updateSettings merges a partial update with the stored row', async () => {
    let params;
    routeQueries([
      [/SELECT user_id, token_hash/, () => ({ rows: [feedRow({ include_watchlists: false })] })],
      [/INSERT INTO calendar_feeds/, (_sql, p) => { params = p; return { rows: [feedRow({ include_watchlists: false, weekly_review_enabled: true })] }; }]
    ]);
    const { status, error } = await service.updateSettings(USER_ID, { weeklyReviewEnabled: true });
    expect(error).toBeUndefined();
    expect(params).toEqual([USER_ID, true, false, true, true, 0, '17:00']);
    expect(status.settings.weeklyReviewEnabled).toBe(true);
    expect(status.settings.includeDcaReminders).toBe(true);
  });

  test('updateSettings returns a validation error without writing', async () => {
    routeQueries([[/SELECT user_id, token_hash/, () => ({ rows: [] })]]);
    const result = await service.updateSettings(USER_ID, { weeklyReviewDay: -1 });
    expect(result.error).toBeTruthy();
    expect(db.query.mock.calls.some(([sql]) => /INSERT/.test(sql))).toBe(false);
  });
});

describe('earnings tier gate', () => {
  test('free users on a billing instance get no earnings; self-hosted always does', async () => {
    TierService.getUserTier.mockResolvedValue('free');
    await expect(service.canIncludeEarnings(USER_ID)).resolves.toBe(false);
    TierService.isBillingEnabled.mockResolvedValue(false);
    await expect(service.canIncludeEarnings(USER_ID)).resolves.toBe(true);
  });
});

describe('renderFeed', () => {
  const now = new Date('2026-12-01T15:00:00Z');

  function earningsHandlers({ earnings, openSymbols = ['AAPL'], holdings = [], watchlist = [] }) {
    return [
      [/FROM trades t/, () => ({ rows: openSymbols.map(symbol => ({ symbol })) })],
      [/FROM investment_holdings/, () => ({ rows: holdings.map(symbol => ({ symbol })) })],
      [/FROM watchlist_items/, () => ({ rows: watchlist })],
      [/FROM calendar_feed_earnings/, (_sql, params) => ({
        rows: earnings.filter(e => params[0].includes(e.symbol) && e.earnings_date >= params[1] && e.earnings_date <= params[2])
      })]
    ];
  }

  test('renders earnings as all-day events with session labels, reasons and deep links', async () => {
    let earningsParams;
    const handlers = earningsHandlers({
      watchlist: [{ symbol: 'MSFT', watchlist_id: 'w-1', watchlist_name: 'Tech, large cap' }],
      earnings: [
        { symbol: 'AAPL', earnings_date: '2026-12-03', session: 'amc', quarter: 1, fiscal_year: 2027, eps_estimate: '2.1', revenue_estimate: '124500000000' },
        { symbol: 'MSFT', earnings_date: '2026-12-10', session: null, quarter: null, fiscal_year: null, eps_estimate: null, revenue_estimate: null },
        { symbol: 'TSLA', earnings_date: '2026-12-11', session: 'bmo', quarter: 4, fiscal_year: 2026 }
      ]
    });
    routeQueries(handlers.map(([re, fn]) => [re, (sql, params) => {
      if (/calendar_feed_earnings/.test(sql)) earningsParams = params;
      return fn(sql, params);
    }]));

    const ics = await service.renderFeed(feedRow(), { now });
    const lines = logicalLines(ics);

    expect(earningsParams[1]).toBe('2026-12-01');
    expect(earningsParams[2]).toBe('2027-01-30');
    expect(earningsParams[0].sort()).toEqual(['AAPL', 'MSFT']);

    expect(lines).toContain('SUMMARY:AAPL earnings (after close)');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261203');
    expect(lines).toContain('DTEND;VALUE=DATE:20261204');
    expect(lines).toContain('URL:https://app.example.com/trades?symbol=AAPL&symbolExact=true');
    const aaplDesc = lines.find(l => l.startsWith('DESCRIPTION:After market close'));
    expect(aaplDesc).toContain('Quarter: Q1 2027');
    expect(aaplDesc).toContain('EPS estimate: 2.10');
    expect(aaplDesc).toContain('Revenue estimate: $124.50B');
    expect(aaplDesc).toContain('open position');
    expect(aaplDesc).toContain('Open in TradeTally: https://app.example.com/trades?symbol=AAPL&symbolExact=true');

    expect(lines).toContain('SUMMARY:MSFT earnings');
    expect(lines).toContain('URL:https://app.example.com/watchlists/w-1');
    expect(lines.find(l => l.startsWith('DESCRIPTION:Time not announced'))).toContain('watchlist: Tech\\, large cap');
    expect(ics).not.toContain('TSLA');

    const uids = lines.filter(l => l.startsWith('UID:'));
    expect(uids[0]).toMatch(/^UID:earnings-aapl-2027q1-[a-f0-9]{16}@calendar\.tradetally$/);
    expect(uids[1]).toMatch(/^UID:earnings-msft-2026-12-10-[a-f0-9]{16}@calendar\.tradetally$/);
    expect(uids[0]).not.toContain(USER_ID);

    // Same input renders the same UIDs (calendar apps update instead of duplicating).
    const again = logicalLines(await service.renderFeed(feedRow(), { now: new Date('2026-12-01T18:00:00Z') }));
    expect(again.filter(l => l.startsWith('UID:'))).toEqual(uids);
  });

  test('treats a stored quarter/year of 0 as unknown so dates do not share a UID', async () => {
    routeQueries(earningsHandlers({
      earnings: [
        { symbol: 'AAPL', earnings_date: '2026-12-03', session: 'amc', quarter: 0, fiscal_year: 0 },
        { symbol: 'AAPL', earnings_date: '2027-01-20', session: 'amc', quarter: 0, fiscal_year: 0 }
      ]
    }));
    const lines = logicalLines(await service.renderFeed(feedRow(), { now }));
    expect(lines.join('\n')).not.toContain('Q0');
    const uids = lines.filter(l => l.startsWith('UID:earnings-'));
    expect(uids).toHaveLength(2);
    expect(uids[0]).toMatch(/^UID:earnings-aapl-2026-12-03-/);
    expect(uids[1]).toMatch(/^UID:earnings-aapl-2027-01-20-/);
  });

  test('ignores session codes that are Object.prototype member names', () => {
    expect(service.normalizeSession('constructor')).toBeNull();
    expect(service.normalizeSession('__proto__')).toBeNull();
    expect(service.normalizeSession('AMC')).toBe('amc');
  });

  test('skips watchlist symbols when watchlists are off', async () => {
    routeQueries(earningsHandlers({
      openSymbols: [],
      watchlist: [{ symbol: 'MSFT', watchlist_id: 'w-1', watchlist_name: 'Tech' }],
      earnings: [{ symbol: 'MSFT', earnings_date: '2026-12-10' }]
    }));
    const ics = await service.renderFeed(feedRow({ include_watchlists: false }), { now });
    expect(ics).not.toContain('MSFT');
    expect(db.query.mock.calls.some(([sql]) => /watchlist_items/.test(sql))).toBe(false);
  });

  test('omits earnings for free users and when earnings are turned off', async () => {
    routeQueries(earningsHandlers({ earnings: [{ symbol: 'AAPL', earnings_date: '2026-12-03' }] }));
    TierService.getUserTier.mockResolvedValue('free');
    expect(await service.renderFeed(feedRow(), { now })).not.toContain('AAPL');

    TierService.getUserTier.mockResolvedValue('pro');
    expect(await service.renderFeed(feedRow({ include_earnings: false }), { now })).not.toContain('AAPL');
  });

  test('caps the number of earnings events', async () => {
    const symbols = Array.from({ length: 300 }, (_, i) => `S${i}`);
    routeQueries(earningsHandlers({
      openSymbols: symbols,
      earnings: symbols.map(symbol => ({ symbol, earnings_date: '2026-12-05' }))
    }));
    const ics = await service.renderFeed(feedRow(), { now });
    expect((ics.match(/BEGIN:VEVENT/g) || []).length).toBe(service.MAX_EARNINGS_EVENTS);
  });

  test('weekly review keeps the local time across a DST change', async () => {
    routeQueries([]);
    // Sundays at 17:00 New York, from 2027-02-28 through the March 14 DST start.
    const ics = await service.renderFeed(
      feedRow({ include_earnings: false, weekly_review_enabled: true, weekly_review_day: 0, weekly_review_time: '17:00' }),
      { now: new Date('2027-02-27T12:00:00Z') }
    );
    const lines = logicalLines(ics);
    expect(lines).toContain('DTSTART:20270228T220000Z'); // EST, UTC-5
    expect(lines).toContain('DTSTART:20270307T220000Z');
    expect(lines).toContain('DTSTART:20270314T210000Z'); // EDT, UTC-4
    expect(lines).toContain('DTEND:20270314T213000Z');
    const starts = lines.filter(l => l.startsWith('DTSTART:'));
    expect(starts.length).toBeGreaterThanOrEqual(8);
    expect(starts.length).toBeLessThanOrEqual(9);
    expect(lines).toContain('SUMMARY:Weekly trading review');
    expect(lines).toContain('URL:https://app.example.com/calendar');
    expect(lines.filter(l => l.startsWith('UID:'))).toContain(
      lines.find(l => /^UID:weekly-review-2027-03-14-[a-f0-9]{16}@calendar\.tradetally$/.test(l))
    );
  });

  test('weekly review uses the user-local date for "today"', async () => {
    routeQueries([]);
    getUserTimezone.mockResolvedValue('Asia/Tokyo');
    // 2026-12-05T20:00Z is already Sunday 2026-12-06 in Tokyo.
    const ics = await service.renderFeed(
      feedRow({ include_earnings: false, weekly_review_enabled: true, weekly_review_day: 0, weekly_review_time: '09:00' }),
      { now: new Date('2026-12-05T20:00:00Z') }
    );
    expect(logicalLines(ics)).toContain('DTSTART:20261206T000000Z'); // 09:00 JST
  });

  test('renders recurring DCA reminder occurrences as all-day events', async () => {
    routeQueries([
      [/FROM dca_reminders/, () => ({
        rows: [{
          id: 'dca-1',
          user_id: USER_ID,
          enabled: true,
          cadence: 'biweekly',
          next_due_date: '2026-12-05',
          amount: '500.00',
          symbols: ['VTI', 'VXUS'],
          notes: 'Roth IRA recurring buy',
          notify_in_app: true
        }]
      })]
    ]);

    const ics = await service.renderFeed(
      feedRow({ include_earnings: false, include_dca_reminders: true }),
      { now }
    );
    const lines = logicalLines(ics);

    expect(lines).toContain('SUMMARY:DCA reminder: $500 (VTI\\, VXUS)');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261205');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261219');
    expect(lines).toContain('DTSTART;VALUE=DATE:20270102');
    expect(lines).toContain('DTSTART;VALUE=DATE:20270116');
    expect(lines).toContain('DTSTART;VALUE=DATE:20270130');
    expect(lines).toContain('URL:https://app.example.com/investments');
    const desc = lines.find(l => l.startsWith('DESCRIPTION:Cadence: Biweekly'));
    expect(desc).toContain('Target amount: $500');
    expect(desc).toContain('Symbols: VTI\\, VXUS');
    expect(desc).toContain('Notes: Roth IRA recurring buy');
    expect(desc).toContain('Open in TradeTally: https://app.example.com/investments');

    const uids = lines.filter(l => l.startsWith('UID:dca-reminder-'));
    expect(uids).toHaveLength(5);
    expect(uids[0]).toMatch(/^UID:dca-reminder-2026-12-05-[a-f0-9]{16}@calendar\.tradetally$/);
  });

  test('keeps a recently overdue DCA reminder and advances without flooding skipped periods', async () => {
    routeQueries([
      [/FROM dca_reminders/, () => ({
        rows: [{
          id: 'dca-1',
          user_id: USER_ID,
          enabled: true,
          cadence: 'weekly',
          next_due_date: '2026-11-15', // 16 days overdue relative to 2026-12-01
          amount: '250.50',
          symbols: ['VOO', 'QQQ', 'BND', 'SCHD'],
          notes: null,
          notify_in_app: true
        }]
      })]
    ]);

    const ics = await service.renderFeed(
      feedRow({ include_earnings: false, include_dca_reminders: true }),
      { now }
    );
    const lines = logicalLines(ics);

    expect(lines).toContain('SUMMARY:DCA reminder: $250.50 (VOO\\, QQQ\\, BND +1)');
    // Keeps the actual overdue due date, skips Nov 22 & Nov 29, then resumes Dec 6
    expect(lines).toContain('DTSTART;VALUE=DATE:20261115');
    expect(lines).not.toContain('DTSTART;VALUE=DATE:20261122');
    expect(lines).not.toContain('DTSTART;VALUE=DATE:20261129');
    expect(lines).toContain('DTSTART;VALUE=DATE:20261206');
    expect(lines.some(l => l.includes('Status: Overdue'))).toBe(true);
  });

  test('omits DCA reminders when paused or turned off in feed settings', async () => {
    routeQueries([
      [/FROM dca_reminders/, () => ({
        rows: [{
          id: 'dca-1',
          user_id: USER_ID,
          enabled: false,
          cadence: 'monthly',
          next_due_date: '2026-12-10',
          amount: '500',
          symbols: ['VOO'],
          notes: null,
          notify_in_app: true
        }]
      })]
    ]);

    const pausedIcs = await service.renderFeed(
      feedRow({ include_earnings: false, include_dca_reminders: true }),
      { now }
    );
    expect(pausedIcs).not.toContain('DCA reminder');

    db.query.mockClear();
    const optedOutIcs = await service.renderFeed(
      feedRow({ include_earnings: false, include_dca_reminders: false }),
      { now }
    );
    expect(optedOutIcs).not.toContain('DCA reminder');
    expect(db.query.mock.calls.some(([sql]) => /dca_reminders/.test(sql))).toBe(false);
  });
});
