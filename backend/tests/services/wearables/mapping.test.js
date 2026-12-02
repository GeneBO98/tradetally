// Provider payload -> health_data point mapping. Payloads follow the field
// names and types in the Oura v2 OpenAPI (1.43) and WHOOP v2 OpenAPI; the
// WHOOP values are the spec's own examples.

jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../../src/utils/aiService', () => ({}));

const ouraClient = require('../../../src/services/wearables/ouraClient');
const whoopClient = require('../../../src/services/wearables/whoopClient');
const healthDataService = require('../../../src/services/healthDataService');

const ouraRaw = {
  dailySleep: [
    {
      id: 'ds-1',
      day: '2026-11-20',
      score: 82,
      timestamp: '2026-11-20T00:00:00+00:00',
      contributors: { deep_sleep: 90, efficiency: 88, latency: 75, rem_sleep: 80, restfulness: 70, timing: 85, total_sleep: 84 }
    }
  ],
  sleep: [
    {
      id: 'sl-main',
      day: '2026-11-20',
      type: 'long_sleep',
      period: 1,
      bedtime_start: '2026-11-19T23:10:00-05:00',
      bedtime_end: '2026-11-20T06:55:00-05:00',
      time_in_bed: 27900,
      total_sleep_duration: 25200,
      deep_sleep_duration: 5400,
      rem_sleep_duration: 6300,
      light_sleep_duration: 13500,
      awake_time: 2700,
      latency: 600,
      efficiency: 90,
      average_heart_rate: 56.25,
      lowest_heart_rate: 49,
      average_hrv: 48,
      low_battery_alert: false
    },
    {
      id: 'sl-nap',
      day: '2026-11-20',
      type: 'sleep',
      period: 2,
      bedtime_start: '2026-11-20T13:00:00-05:00',
      bedtime_end: '2026-11-20T13:40:00-05:00',
      time_in_bed: 2400,
      total_sleep_duration: 1800,
      lowest_heart_rate: 44,
      average_hrv: 70,
      low_battery_alert: false
    },
    {
      id: 'sl-rest',
      day: '2026-11-20',
      type: 'rest',
      period: 3,
      bedtime_start: '2026-11-20T15:00:00-05:00',
      bedtime_end: '2026-11-20T15:20:00-05:00',
      time_in_bed: 1200,
      total_sleep_duration: 1200,
      low_battery_alert: false
    },
    {
      id: 'sl-short-night',
      day: '2026-11-21',
      type: 'sleep',
      period: 1,
      bedtime_start: '2026-11-21T03:00:00-05:00',
      bedtime_end: '2026-11-21T05:30:00-05:00',
      time_in_bed: 9000,
      total_sleep_duration: 8100,
      lowest_heart_rate: 58,
      average_hrv: 30,
      low_battery_alert: false
    }
  ],
  dailyReadiness: [
    { id: 'dr-1', day: '2026-11-20', score: 77, temperature_deviation: -0.12, temperature_trend_deviation: 0.05, timestamp: '2026-11-20T00:00:00+00:00', contributors: {} }
  ],
  dailyStress: [
    { id: 'st-1', day: '2026-11-20', stress_high: 5400, recovery_high: 3600, day_summary: 'normal' }
  ],
  heartrate: [
    { bpm: 72, source: 'awake', timestamp: '2026-11-20T14:30:00+00:00', timestamp_unix: 1795703400000 },
    { bpm: 51, source: 'sleep', timestamp: '2026-11-20T08:30:00+00:00', timestamp_unix: 1795681800000 },
    { bpm: 118, source: 'workout', timestamp: '2026-11-20T22:05:00+00:00', timestamp_unix: 1795730700000 },
    { bpm: 80, source: 'awake', timestamp: '2026-10-01T14:30:00+00:00', timestamp_unix: 1790000000000 }
  ]
};

describe('Oura mapping', () => {
  const points = ouraClient.mapToHealthPoints(ouraRaw, { startDate: '2026-11-01', endDate: '2026-11-30' });
  const find = (date, type, ts) => points.find((p) => p.date === date && p.type === type && (ts ? p.timestamp === ts : !p.timestamp));

  test('sleep row uses the main long_sleep only and a 0-1 sleep quality', () => {
    const sleep = find('2026-11-20', 'sleep');
    expect(sleep.value).toBe(7); // 25200 s; nap and rest periods excluded
    expect(sleep.metadata).toMatchObject({
      sleepQuality: 0.82,
      sleepScore: 82,
      efficiency: 90,
      deepSleepMinutes: 90,
      remSleepMinutes: 105,
      hrv: 48
    });
    // Existing analytics read the score through getSleepQuality.
    expect(healthDataService.getSleepQuality(sleep.metadata)).toBe(0.82);
  });

  test('daily heart_rate row carries resting HR, HRV, readiness and stress', () => {
    const hr = find('2026-11-20', 'heart_rate');
    expect(hr.value).toBe(49);
    expect(hr.metadata).toMatchObject({
      kind: 'resting',
      restingHeartRate: 49,
      hrv: 48,
      readinessScore: 77,
      temperatureDeviation: -0.12,
      stressHighMinutes: 90,
      recoveryHighMinutes: 60,
      stressSummary: 'normal'
    });
  });

  test('a short night without long_sleep falls back to the longest period', () => {
    expect(find('2026-11-21', 'sleep').value).toBe(2.25);
    expect(find('2026-11-21', 'sleep').metadata.sleepQuality).toBeUndefined();
    expect(find('2026-11-21', 'heart_rate').value).toBe(58);
  });

  test('heart rate samples become timestamped rows, excluding sleep samples and out-of-range days', () => {
    const samples = points.filter((p) => p.timestamp);
    expect(samples).toEqual([
      { date: '2026-11-20', type: 'heart_rate', value: 72, timestamp: '2026-11-20T14:30:00.000Z', metadata: { hrSource: 'awake' } },
      { date: '2026-11-20', type: 'heart_rate', value: 118, timestamp: '2026-11-20T22:05:00.000Z', metadata: { hrSource: 'workout' } }
    ]);
    // Samples never carry hrv, so the daily row's HRV survives the per-day merge.
    expect(samples.every((s) => s.metadata.hrv === undefined)).toBe(true);
  });

  test('daily rows correlate with trades the way app-submitted rows do', () => {
    const rows = points.map((p) => ({ date: p.date, data_type: p.type, value: String(p.value), metadata: p.metadata }));
    const healthController = require('../../../src/controllers/health.controller');
    const [correlation] = healthController.calculateCorrelations(rows, [
      { trade_date: '2026-11-20', total_pnl: '120', total_trades: '2', avg_pnl: '60', wins: '1' }
    ]);
    expect(correlation.sleep_hours).toBe(7);
    expect(correlation.sleep_quality).toBe(0.82);
    expect(correlation.heart_rate_variability).toBe(48);
  });
});


const whoopRaw = {
  sleeps: [
    {
      id: 'ecfc6a15-4661-442f-a9a4-f160dd7afae8',
      cycle_id: 93845,
      user_id: 10129,
      created_at: '2022-04-24T11:25:44.774Z',
      updated_at: '2022-04-24T14:25:44.774Z',
      start: '2022-04-24T02:25:44.774Z',
      end: '2022-04-24T10:25:44.774Z',
      timezone_offset: '-05:00',
      nap: false,
      score_state: 'SCORED',
      score: {
        stage_summary: {
          total_in_bed_time_milli: 30272735,
          total_awake_time_milli: 1403507,
          total_no_data_time_milli: 0,
          total_light_sleep_time_milli: 14905851,
          total_slow_wave_sleep_time_milli: 6630370,
          total_rem_sleep_time_milli: 5879573,
          sleep_cycle_count: 3,
          disturbance_count: 12
        },
        sleep_needed: {
          baseline_milli: 27395716,
          need_from_sleep_debt_milli: 352230,
          need_from_recent_strain_milli: 208595,
          need_from_recent_nap_milli: -12312
        },
        respiratory_rate: 16.11328125,
        sleep_performance_percentage: 98.0,
        sleep_consistency_percentage: 90.0,
        sleep_efficiency_percentage: 91.69533848
      }
    },
    {
      id: 'nap-1',
      cycle_id: 93845,
      user_id: 10129,
      start: '2022-04-24T18:00:00.000Z',
      end: '2022-04-24T18:30:00.000Z',
      timezone_offset: '-05:00',
      nap: true,
      score_state: 'SCORED',
      score: { stage_summary: { total_light_sleep_time_milli: 1800000 } }
    },
    {
      id: 'pending-1',
      cycle_id: 93846,
      user_id: 10129,
      start: '2022-04-25T02:00:00.000Z',
      end: '2022-04-25T10:00:00.000Z',
      timezone_offset: '-05:00',
      nap: false,
      score_state: 'PENDING_SCORE'
    }
  ],
  recoveries: [
    {
      cycle_id: 93845,
      sleep_id: 'ecfc6a15-4661-442f-a9a4-f160dd7afae8',
      user_id: 10129,
      created_at: '2022-04-24T11:25:44.774Z',
      updated_at: '2022-04-24T14:25:44.774Z',
      score_state: 'SCORED',
      score: {
        user_calibrating: false,
        recovery_score: 44.0,
        resting_heart_rate: 64.0,
        hrv_rmssd_milli: 31.813562,
        spo2_percentage: 95.6875,
        skin_temp_celsius: 33.7
      }
    }
  ],
  cycles: [
    {
      id: 93845,
      user_id: 10129,
      created_at: '2022-04-24T11:25:44.774Z',
      updated_at: '2022-04-24T14:25:44.774Z',
      start: '2022-04-24T02:25:44.774Z',
      end: '2022-04-24T10:25:44.774Z',
      timezone_offset: '-05:00',
      score_state: 'SCORED',
      score: { strain: 5.2951527, kilojoule: 8288.297, average_heart_rate: 68, max_heart_rate: 141 }
    }
  ]
};

describe('WHOOP mapping', () => {
  const points = whoopClient.mapToHealthPoints(whoopRaw, { startDate: '2022-04-01', endDate: '2022-04-30' });

  test('maps a scored night to a sleep row on the local wake date; naps and unscored sleeps are skipped', () => {
    const sleeps = points.filter((p) => p.type === 'sleep');
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0].date).toBe('2022-04-24');
    // light + slow wave + REM = 27,415,794 ms
    expect(sleeps[0].value).toBe(7.62);
    expect(sleeps[0].metadata).toMatchObject({
      sleepQuality: 0.98,
      sleepPerformance: 98,
      efficiency: 91.69533848,
      respiratoryRate: 16.11328125,
      disturbances: 12
    });
  });

  test('maps recovery and cycle strain onto the daily heart_rate row', () => {
    const hr = points.filter((p) => p.type === 'heart_rate');
    expect(hr).toHaveLength(1);
    expect(hr[0]).toMatchObject({
      date: '2022-04-24',
      value: 64,
      metadata: {
        kind: 'resting',
        restingHeartRate: 64,
        hrv: 31.81,
        recoveryScore: 44,
        spo2: 95.6875,
        strain: 5.2951527,
        dayAverageHeartRate: 68,
        dayMaxHeartRate: 141
      }
    });
    expect(hr[0].timestamp).toBeUndefined();
  });

  test('local wake date honours the timezone offset', () => {
    expect(whoopClient._localDate('2026-11-20T03:30:00.000Z', '-05:00')).toBe('2026-11-19');
    expect(whoopClient._localDate('2026-11-20T23:30:00.000Z', '+02:00')).toBe('2026-11-21');
    expect(whoopClient._localDate('2026-11-20T10:00:00.000Z', 'Z')).toBe('2026-11-20');
  });

  test('drops days outside the requested window', () => {
    expect(whoopClient.mapToHealthPoints(whoopRaw, { startDate: '2022-05-01', endDate: '2022-05-31' })).toEqual([]);
  });
});
