/**
 * Health data storage and trade correlation shared by the mobile-app
 * submission endpoint (POST /api/health/data) and the server-side wearable
 * syncs in services/wearables.
 *
 * health_data idempotency comes from the two partial unique indexes added in
 * migration 075: one row per (user, data_type, date) for daily aggregates
 * (timestamp IS NULL) and one row per (user, data_type, timestamp) for
 * time-series samples. Migration 929 adds a nullable `source` column for
 * provenance: NULL means the row came from the app submission endpoint.
 *
 * Cross-source rule: a wearable sync only inserts new rows or updates rows it
 * already owns (same source). It never overwrites rows submitted by the app
 * or written by another wearable. App submissions keep their original
 * behaviour and overwrite whatever row exists for that key, which then
 * belongs to the app.
 */
const db = require('../config/database');

function normalizeDataType(type) {
  const normalized = String(type || '').trim();
  const aliases = {
    heartRate: 'heart_rate',
    heart_rate: 'heart_rate',
    heartrate: 'heart_rate',
    sleep: 'sleep'
  };

  return aliases[normalized] || aliases[normalized.toLowerCase()] || normalized;
}

function getDataTypeAliases(type) {
  const normalized = normalizeDataType(type);

  if (normalized === 'heart_rate') {
    return ['heart_rate', 'heartRate'];
  }

  return [normalized];
}

function normalizeMetadata(metadata = {}) {
  const normalized = metadata && typeof metadata === 'object' ? { ...metadata } : {};

  if (normalized.sleepQuality === undefined && normalized.sleep_quality !== undefined) {
    normalized.sleepQuality = normalized.sleep_quality;
  }

  if (normalized.sleep_quality === undefined && normalized.sleepQuality !== undefined) {
    normalized.sleep_quality = normalized.sleepQuality;
  }

  if (normalized.hrv === undefined && normalized.heartRateVariability !== undefined) {
    normalized.hrv = normalized.heartRateVariability;
  }

  if (normalized.hrv === undefined && normalized.heart_rate_variability !== undefined) {
    normalized.hrv = normalized.heart_rate_variability;
  }

  return normalized;
}

function getDateKey(value) {
  if (!value) return null;

  if (value instanceof Date) {
    return value.toISOString().split('T')[0];
  }

  return String(value).split('T')[0];
}

function getSleepQuality(metadata = {}) {
  const normalized = normalizeMetadata(metadata);
  const rawValue = normalized.sleepQuality ?? normalized.quality ?? normalized.sleep_score;

  if (rawValue === undefined || rawValue === null) return null;

  const value = parseFloat(rawValue);
  if (!Number.isFinite(value)) return null;

  return value > 1 ? value / 100 : value;
}

// App submissions (source NULL): the original controller statements. They
// overwrite any existing row for the key and take ownership of it (source
// reset to NULL), so a wearable sync will not overwrite it afterwards.
const APP_TIMESERIES_UPSERT = `
              INSERT INTO health_data (user_id, date, data_type, value, metadata, timestamp, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6, NOW())
              ON CONFLICT (user_id, data_type, timestamp)
              WHERE timestamp IS NOT NULL
              DO UPDATE SET
                value = EXCLUDED.value,
                metadata = EXCLUDED.metadata,
                source = NULL,
                updated_at = NOW()
              RETURNING (xmax = 0) AS inserted
            `;

const APP_DAILY_UPSERT = `
              INSERT INTO health_data (user_id, date, data_type, value, metadata, updated_at)
              VALUES ($1, $2, $3, $4, $5, NOW())
              ON CONFLICT (user_id, data_type, date)
              WHERE timestamp IS NULL
              DO UPDATE SET
                value = EXCLUDED.value,
                metadata = EXCLUDED.metadata,
                source = NULL,
                updated_at = NOW()
              RETURNING (xmax = 0) AS inserted
            `;

// Wearable syncs: only update rows the same source owns. A skipped conflict
// returns no row.
const SOURCE_TIMESERIES_UPSERT = `
  INSERT INTO health_data (user_id, date, data_type, value, metadata, timestamp, updated_at, source)
  VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)
  ON CONFLICT (user_id, data_type, timestamp)
  WHERE timestamp IS NOT NULL
  DO UPDATE SET
    value = EXCLUDED.value,
    metadata = EXCLUDED.metadata,
    updated_at = NOW()
  WHERE health_data.source = EXCLUDED.source
  RETURNING (xmax = 0) AS inserted
`;

const SOURCE_DAILY_UPSERT = `
  INSERT INTO health_data (user_id, date, data_type, value, metadata, updated_at, source)
  VALUES ($1, $2, $3, $4, $5, NOW(), $6)
  ON CONFLICT (user_id, data_type, date)
  WHERE timestamp IS NULL
  DO UPDATE SET
    value = EXCLUDED.value,
    metadata = EXCLUDED.metadata,
    updated_at = NOW()
  WHERE health_data.source = EXCLUDED.source
  RETURNING (xmax = 0) AS inserted
`;

/**
 * Upsert normalized health data points inside an existing transaction client.
 *
 * @param {object} client - pg client (from db.withTransaction)
 * @param {string} userId
 * @param {Array<{date, type, value, timestamp?, metadata?}>} healthData
 * @param {object} [options]
 * @param {string|null} [options.source] - wearable provider id; omit for app submissions
 * @param {function} [options.onInvalid] - called with each skipped invalid point
 * @returns {Promise<{inserted:number, updated:number, skipped:number}>}
 */
async function upsertHealthDataPoints(client, userId, healthData, options = {}) {
  const source = options.source || null;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const dataPoint of healthData) {
    const { date, type, value, timestamp } = dataPoint;
    const dataType = normalizeDataType(type);
    const metadata = normalizeMetadata(dataPoint.metadata || {});

    if (!date || !dataType || value === undefined) {
      if (options.onInvalid) options.onInvalid(dataPoint);
      continue;
    }

    const isTimeSeries = Boolean(timestamp) && dataType === 'heart_rate';
    let result;
    if (source) {
      result = isTimeSeries
        ? await client.query(SOURCE_TIMESERIES_UPSERT, [userId, date, dataType, value, JSON.stringify(metadata), timestamp, source])
        : await client.query(SOURCE_DAILY_UPSERT, [userId, date, dataType, value, JSON.stringify(metadata), source]);
    } else {
      result = isTimeSeries
        ? await client.query(APP_TIMESERIES_UPSERT, [userId, date, dataType, value, JSON.stringify(metadata), timestamp])
        : await client.query(APP_DAILY_UPSERT, [userId, date, dataType, value, JSON.stringify(metadata)]);
    }

    const row = result.rows[0];
    if (!row) {
      skipped++;
    } else if (row.inserted) {
      inserted++;
    } else {
      updated++;
    }
  }

  return { inserted, updated, skipped };
}

const SOURCE_TIMESERIES_BATCH_UPSERT = `
  INSERT INTO health_data (user_id, date, data_type, value, metadata, timestamp, updated_at, source)
  SELECT $1::uuid, x.date, $2::varchar, x.value, x.metadata::jsonb, x.ts, NOW(), $3::varchar
  FROM unnest($4::date[], $5::numeric[], $6::text[], $7::timestamptz[]) AS x(date, value, metadata, ts)
  ON CONFLICT (user_id, data_type, timestamp)
  WHERE timestamp IS NOT NULL
  DO UPDATE SET
    value = EXCLUDED.value,
    metadata = EXCLUDED.metadata,
    updated_at = NOW()
  WHERE health_data.source = EXCLUDED.source
  RETURNING (xmax = 0) AS inserted
`;

const TIMESERIES_BATCH_SIZE = 500;

// Trade health columns and their types (migration that added them), used to
// skip writes that would not change anything. Comparing after casting to the
// column type means a value that only differs below the column's scale (e.g.
// a stress level of 0.333) counts as unchanged.
const TRADE_HEALTH_COLUMN_TYPES = {
  heart_rate: 'numeric(5,2)',
  sleep_hours: 'numeric(4,2)',
  sleep_score: 'numeric(5,2)',
  stress_level: 'numeric(3,2)'
};

/**
 * Index of the sample closest to `time` within ±windowMs, or -1. `times` is
 * ascending (the query orders by timestamp). On a tie the earlier sample
 * wins, and among equal timestamps the first one, matching the linear scan
 * this replaces.
 */
function findClosestSampleIndex(times, time, windowMs) {
  if (!Number.isFinite(time) || times.length === 0) return -1;
  // First index with times[i] >= time.
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  let best = -1;
  let bestDiff = Infinity;
  if (lo > 0) {
    // Latest sample before `time`; step back to the first with that timestamp.
    let before = lo - 1;
    while (before > 0 && times[before - 1] === times[before]) before--;
    const diff = time - times[before];
    if (diff <= windowMs) {
      best = before;
      bestDiff = diff;
    }
  }
  if (lo < times.length) {
    const diff = times[lo] - time;
    if (diff <= windowMs && diff < bestDiff) best = lo;
  }
  return best;
}

/**
 * Upsert points written by a server-side provider (wearable sync). Daily
 * aggregates go row by row; heart-rate time series (hundreds of samples per
 * day) go in batched multi-row statements. Same cross-source rule as
 * upsertHealthDataPoints with a source: rows owned by another source are left
 * alone and counted as skipped.
 */
async function upsertSourcedHealthData(client, userId, points, source) {
  if (!source) throw new Error('upsertSourcedHealthData requires a source');

  const daily = [];
  const seriesByTimestamp = new Map();
  for (const point of points) {
    const dataType = normalizeDataType(point.type);
    if (dataType === 'heart_rate' && point.timestamp) {
      // A statement cannot touch the same conflict key twice; keep the last.
      seriesByTimestamp.set(new Date(point.timestamp).toISOString(), point);
    } else {
      daily.push(point);
    }
  }

  const totals = await upsertHealthDataPoints(client, userId, daily, { source });

  const series = [...seriesByTimestamp.entries()];
  for (let i = 0; i < series.length; i += TIMESERIES_BATCH_SIZE) {
    const chunk = series.slice(i, i + TIMESERIES_BATCH_SIZE);
    const result = await client.query(SOURCE_TIMESERIES_BATCH_UPSERT, [
      userId,
      'heart_rate',
      source,
      chunk.map(([, p]) => p.date),
      chunk.map(([, p]) => p.value),
      chunk.map(([, p]) => JSON.stringify(normalizeMetadata(p.metadata || {}))),
      chunk.map(([ts]) => ts)
    ]);
    const inserted = result.rows.filter((row) => row.inserted).length;
    totals.inserted += inserted;
    totals.updated += result.rows.length - inserted;
    totals.skipped += chunk.length - result.rows.length;
  }

  return totals;
}

/**
 * Copy health metrics onto the user's trades: closest heart-rate sample within
 * ±10 minutes of entry, sleep hours/score for the trade date, and a composite
 * stress level. Same logic the POST /api/health/correlate-trades endpoint
 * (called by the mobile app after a submission) has always used.
 *
 * @param {string} userId
 * @param {object} [options]
 * @param {string} [options.since] - YYYY-MM-DD; only trades on or after this
 *   date (and the health rows that can match them) are considered. Omitted,
 *   the whole history is processed, as the endpoint does.
 * @returns {Promise<{updatedCount:number, heartRateSamples:number, tradesProcessed:number}>}
 */
async function correlateHealthWithTradesForUser(userId, options = {}) {
  const since = options.since || null;

  // Get all trades with entry_time for this user
  const tradesQuery = `
        SELECT id, trade_date, entry_time
        FROM trades
        WHERE user_id = $1
        AND entry_time IS NOT NULL${since ? '\n        AND trade_date >= $2' : ''}
        ORDER BY entry_time
      `;
  const tradesResult = await db.query(tradesQuery, since ? [userId, since] : [userId]);
  console.log(`[HEALTH] Found ${tradesResult.rows.length} trades with entry_time`);

  // Get time-series heart rate data
  const heartRateQuery = `
        SELECT timestamp, value
        FROM health_data
        WHERE user_id = $1
        AND data_type = ANY($2)
        AND timestamp IS NOT NULL${since ? "\n        AND timestamp >= ($3::date - INTERVAL '1 day')" : ''}
        ORDER BY timestamp
      `;
  const heartRateParams = [userId, getDataTypeAliases('heart_rate')];
  if (since) heartRateParams.push(since);
  const heartRateResult = await db.query(heartRateQuery, heartRateParams);
  console.log(`[HEALTH] Found ${heartRateResult.rows.length} heart rate samples with timestamps`);

  // Get daily sleep data
  const sleepQuery = `
        SELECT date, data_type, value, metadata
        FROM health_data
        WHERE user_id = $1
        AND data_type = 'sleep'
        AND timestamp IS NULL${since ? '\n        AND date >= $2' : ''}
        ORDER BY date
      `;
  const sleepResult = await db.query(sleepQuery, since ? [userId, since] : [userId]);

  // Group sleep data by date
  const sleepByDate = {};
  for (const row of sleepResult.rows) {
    const dateKey = getDateKey(row.date);

    // Parse metadata if it's a string
    let metadata = row.metadata;
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata);
      } catch (e) {
        console.error('Failed to parse sleep metadata:', e);
        metadata = {};
      }
    }

    sleepByDate[dateKey] = {
      value: row.value,
      metadata: normalizeMetadata(metadata || {})
    };
  }

  // Sample times parsed once; matching is a binary search per trade instead
  // of a scan of every sample (Oura adds ~288 samples a day).
  const heartRateTimes = heartRateResult.rows.map((row) => new Date(row.timestamp).getTime());

  // Update trades with heart rate matching by timestamp (within ±10 minutes)
  let updatedCount = 0;
  for (const trade of tradesResult.rows) {
    const tradeTime = new Date(trade.entry_time).getTime();

    // Find closest heart rate sample within ±10 minutes.
    // Apple Watch publishes at most one background heart rate per
    // non-overlapping 5-minute window, and only when the wearer is still
    // (Apple: "Using Apple Watch to measure heart rate", Nov 2024) — so
    // ±10 min covers the nominal cadence plus one missed cycle. We take
    // the closest sample, so a wider window never reduces precision.
    const matchWindow = 10 * 60 * 1000; // 10 minutes in milliseconds
    const closestIndex = findClosestSampleIndex(heartRateTimes, tradeTime, matchWindow);
    const closestHR = closestIndex >= 0 ? heartRateResult.rows[closestIndex].value : null;

    // Get sleep data for the trade date
    const tradeDateKey = getDateKey(trade.trade_date);
    const sleep = sleepByDate[tradeDateKey];

    const updateFields = [];
    const updateValues = [];
    const changeChecks = [];
    let paramIndex = 1;
    const setField = (column, value) => {
      changeChecks.push(`${column} IS DISTINCT FROM $${paramIndex}::${TRADE_HEALTH_COLUMN_TYPES[column]}`);
      updateFields.push(`${column} = $${paramIndex++}`);
      updateValues.push(value);
    };

    let heartRateStress = null;
    if (closestHR !== null) {
      setField('heart_rate', closestHR);

      // Calculate heart rate component of stress (0-1 scale)
      // Normal resting: 60-80 BPM (low stress)
      // Slightly elevated: 80-100 BPM (medium stress)
      // Elevated: 100+ BPM (high stress)
      if (closestHR >= 100) {
        heartRateStress = 0.8;
      } else if (closestHR >= 90) {
        heartRateStress = 0.6;
      } else if (closestHR >= 80) {
        heartRateStress = 0.4;
      } else if (closestHR >= 70) {
        heartRateStress = 0.2;
      } else {
        heartRateStress = 0.1;
      }
    }

    let sleepQualityFactor = null;
    if (sleep) {
      setField('sleep_hours', sleep.value);

      const sleepQuality = getSleepQuality(sleep.metadata);
      if (sleepQuality !== null) {
        setField('sleep_score', sleepQuality * 100);
        sleepQualityFactor = sleepQuality; // 0-1 scale
      }
    }

    // Calculate composite stress level
    // Combine heart rate stress with sleep quality (poor sleep increases stress)
    if (heartRateStress !== null || sleepQualityFactor !== null) {
      let stressLevel = 0;

      if (heartRateStress !== null && sleepQualityFactor !== null) {
        // Both metrics available: combine them
        // Poor sleep (low quality) amplifies heart rate stress
        // Formula: HR stress * (1 + inverse of sleep quality)
        // Good sleep (0.8-1.0) reduces stress, poor sleep (0-0.5) increases it
        const sleepStressMultiplier = 1 + (1 - sleepQualityFactor);
        stressLevel = Math.min(1.0, heartRateStress * sleepStressMultiplier);
      } else if (heartRateStress !== null) {
        // Only heart rate available
        stressLevel = heartRateStress;
      } else if (sleepQualityFactor !== null) {
        // Only sleep quality available: inverse relationship
        // Poor sleep = higher stress
        stressLevel = Math.max(0.1, 1 - sleepQualityFactor);
      }

      setField('stress_level', stressLevel);
    }

    if (updateFields.length > 0) {
      updateValues.push(trade.id);
      // Only write when a value changes. Every write bumps trades.updated_at,
      // which export sync treats as "re-export this trade", and the daily
      // wearable sync re-correlates the same days.
      const updateQuery = `
            UPDATE trades
            SET ${updateFields.join(', ')}, updated_at = NOW()
            WHERE id = $${paramIndex++}
              AND (${changeChecks.join(' OR ')})
            RETURNING id
          `;

      await db.query(updateQuery, updateValues);
      // updatedCount keeps its meaning for API clients: trades that carry
      // health data after this run, whether or not this run changed them.
      updatedCount += 1;
    }
  }

  console.log(`[HEALTH] Updated ${updatedCount} trades with health data`);

  return {
    updatedCount,
    heartRateSamples: heartRateResult.rows.length,
    tradesProcessed: tradesResult.rows.length
  };
}

module.exports = {
  normalizeDataType,
  getDataTypeAliases,
  normalizeMetadata,
  getDateKey,
  getSleepQuality,
  findClosestSampleIndex,
  upsertHealthDataPoints,
  upsertSourcedHealthData,
  correlateHealthWithTradesForUser
};
