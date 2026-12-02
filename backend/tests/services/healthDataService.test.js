// Trade correlation shared by POST /api/health/correlate-trades and the
// wearable syncs: closest heart-rate sample matching and change-only writes.

jest.mock('../../src/config/database', () => ({ query: jest.fn() }));

const db = require('../../src/config/database');
const healthDataService = require('../../src/services/healthDataService');

const MIN = 60 * 1000;

describe('findClosestSampleIndex (review #6)', () => {
  const { findClosestSampleIndex } = healthDataService;

  // The linear scan the endpoint always used; the search must agree with it.
  function linear(times, time, windowMs) {
    let best = -1;
    let bestDiff = Infinity;
    times.forEach((t, i) => {
      const diff = Math.abs(time - t);
      if (diff <= windowMs && diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    });
    return best;
  }

  test('the window is inclusive at exactly ten minutes', () => {
    expect(findClosestSampleIndex([0], 10 * MIN, 10 * MIN)).toBe(0);
    expect(findClosestSampleIndex([0], 10 * MIN + 1, 10 * MIN)).toBe(-1);
    expect(findClosestSampleIndex([20 * MIN], 10 * MIN, 10 * MIN)).toBe(0);
  });

  test('on a tie the earlier sample wins, and the first of equal timestamps', () => {
    expect(findClosestSampleIndex([0, 10 * MIN], 5 * MIN, 10 * MIN)).toBe(0);
    expect(findClosestSampleIndex([0, 0, 10 * MIN], 5 * MIN, 10 * MIN)).toBe(0);
    expect(findClosestSampleIndex([MIN, 5 * MIN, 5 * MIN, 9 * MIN], 5 * MIN, 10 * MIN)).toBe(1);
  });

  test('no samples or an unparseable trade time match nothing', () => {
    expect(findClosestSampleIndex([], 0, 10 * MIN)).toBe(-1);
    expect(findClosestSampleIndex([0], NaN, 10 * MIN)).toBe(-1);
  });

  test('agrees with the linear scan on random data', () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let run = 0; run < 200; run++) {
      const times = Array.from({ length: Math.floor(rand() * 40) }, () => Math.floor(rand() * 120) * MIN).sort((a, b) => a - b);
      for (let probe = 0; probe < 20; probe++) {
        const time = Math.floor(rand() * 130 * 2) * (MIN / 2);
        expect(findClosestSampleIndex(times, time, 10 * MIN)).toBe(linear(times, time, 10 * MIN));
      }
    }
  });
});

describe('correlateHealthWithTradesForUser', () => {
  beforeEach(() => jest.clearAllMocks());

  function mockRows({ trades, heartRates = [], sleeps = [] }) {
    db.query
      .mockResolvedValueOnce({ rows: trades })
      .mockResolvedValueOnce({ rows: heartRates })
      .mockResolvedValueOnce({ rows: sleeps })
      .mockResolvedValue({ rows: [], rowCount: 0 });
  }

  test('matches the closest sample and writes only when a value changes (review #13)', async () => {
    mockRows({
      trades: [{ id: 't1', trade_date: '2026-11-30', entry_time: '2026-11-30T14:30:00Z' }],
      heartRates: [
        { timestamp: '2026-11-30T14:22:00Z', value: '70' },
        { timestamp: '2026-11-30T14:33:00Z', value: '88' },
        { timestamp: '2026-11-30T15:00:00Z', value: '120' }
      ],
      sleeps: [{ date: '2026-11-30', value: '7.5', metadata: { sleepQuality: 0.8 } }]
    });

    const result = await healthDataService.correlateHealthWithTradesForUser('user-1');

    const [sql, params] = db.query.mock.calls[3];
    expect(sql).toMatch(/UPDATE trades/);
    // Unchanged values are skipped, so trades.updated_at (export sync's change
    // marker) is only bumped by a real change. Compared at column scale.
    expect(sql).toMatch(/AND \(heart_rate IS DISTINCT FROM \$1::numeric\(5,2\) OR sleep_hours IS DISTINCT FROM \$2::numeric\(4,2\) OR sleep_score IS DISTINCT FROM \$3::numeric\(5,2\) OR stress_level IS DISTINCT FROM \$4::numeric\(3,2\)\)/);
    expect(params[0]).toBe('88');
    expect(params[params.length - 1]).toBe('t1');
    // The endpoint's count keeps meaning "trades carrying health data" even
    // when nothing changed (rowCount 0 here).
    expect(result).toEqual({ updatedCount: 1, heartRateSamples: 3, tradesProcessed: 1 });
  });

  test('trades with nothing to match are not written', async () => {
    mockRows({ trades: [{ id: 't1', trade_date: '2026-11-30', entry_time: '2026-11-30T14:30:00Z' }] });
    const result = await healthDataService.correlateHealthWithTradesForUser('user-1');
    expect(db.query).toHaveBeenCalledTimes(3);
    expect(result.updatedCount).toBe(0);
  });
});
