/**
 * Oura API v2 client and payload mapping.
 *
 * Docs (verified Dec 2026):
 * - OAuth2: https://cloud.ouraring.com/docs/authentication
 *   authorize https://cloud.ouraring.com/oauth/authorize, token
 *   https://api.ouraring.com/oauth/token (form-urlencoded), PKCE S256
 *   recommended, refresh tokens are single-use and rotate, revoke
 *   https://api.ouraring.com/oauth/revoke?access_token=... (method not
 *   documented; probed Dec 2026: GET answers 405, POST answers 401
 *   invalid_token for a bad token, so it is POST with the token in the
 *   documented query parameter). Every request needs a non-empty User-Agent.
 * - API reference / OpenAPI 1.43: https://cloud.ouraring.com/v2/docs
 *   GET /v2/usercollection/{daily_sleep,sleep,daily_readiness,daily_stress}
 *   take start_date/end_date and page with next_token; /heartrate takes
 *   start_datetime/end_datetime. 429 responses carry Retry-After.
 *
 * Mapping into health_data (the shape the mobile app submits):
 * - `sleep` daily row keyed by Oura's `day` (the wake day): value = hours of
 *   the night's main sleep (long_sleep periods; naps are excluded),
 *   metadata.sleepQuality = daily sleep score / 100.
 * - `heart_rate` daily row on the same day: value = lowest heart rate during
 *   the main sleep (Oura's resting heart rate), metadata.hrv = average HRV of
 *   that sleep, plus readiness and stress figures.
 * - `heart_rate` time-series rows from /heartrate (awake, workout, live,
 *   session and rest samples) so trades can be matched to the closest sample.
 */
const crypto = require('crypto');
const axios = require('axios');
const {
  USER_AGENT,
  postTokenRequest,
  bearerGet,
  optionalCollection,
  addDays,
  toNumber,
  round,
  compact
} = require('./http');

const AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize';
const TOKEN_URL = 'https://api.ouraring.com/oauth/token';
const REVOKE_URL = 'https://api.ouraring.com/oauth/revoke';
const API_BASE = 'https://api.ouraring.com/v2/usercollection';
const SCOPES = 'daily heartrate';
const HEARTRATE_CHUNK_DAYS = 7;
const MAX_PAGES = 50;
const HEART_RATE_SAMPLE_SOURCES = new Set(['awake', 'workout', 'live', 'session', 'rest']);

const PROVIDER_NAME = 'Oura';

function createPkcePair() {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function buildAuthorizeUrl({ clientId, redirectUri, state, codeChallenge }) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', state);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

function exchangeCode({ clientId, clientSecret, redirectUri, code, codeVerifier }) {
  const params = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    client_secret: clientSecret
  };
  if (codeVerifier) params.code_verifier = codeVerifier;
  return postTokenRequest(TOKEN_URL, params, { providerName: PROVIDER_NAME });
}

function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  return postTokenRequest(TOKEN_URL, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret
  }, { providerName: PROVIDER_NAME });
}

async function revokeAccess(accessToken) {
  await axios.post(REVOKE_URL, null, {
    params: { access_token: accessToken },
    headers: { 'User-Agent': USER_AGENT },
    timeout: 15000
  });
}

async function fetchCollection(path, accessToken, params) {
  const records = [];
  let nextToken = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = { ...params };
    if (nextToken) query.next_token = nextToken;
    const body = await bearerGet(`${API_BASE}/${path}`, accessToken, query, { providerName: PROVIDER_NAME });
    if (Array.isArray(body?.data)) records.push(...body.data);
    nextToken = body?.next_token || null;
    if (!nextToken) break;
  }
  return records;
}

/**
 * Fetch every collection we map, for days [startDate, endDate] (YYYY-MM-DD).
 * `withToken(fn)` runs fn(accessToken) and handles refresh/401 retries.
 */
async function fetchRaw(withToken, { startDate, endDate }) {
  // end_date is treated as exclusive by some collections, so ask for one more day.
  const dateParams = { start_date: startDate, end_date: addDays(endDate, 1) };
  const dailySleep = await withToken((token) => fetchCollection('daily_sleep', token, dateParams));
  const sleep = await withToken((token) => fetchCollection('sleep', token, dateParams));
  // Sleep is essential; the rest degrade to empty if the grant lacks them.
  const dailyReadiness = await optionalCollection(withToken((token) => fetchCollection('daily_readiness', token, dateParams)));
  const dailyStress = await optionalCollection(withToken((token) => fetchCollection('daily_stress', token, dateParams)));

  const heartrate = [];
  let heartrateDenied = false;
  let chunkStart = startDate;
  const stopAt = addDays(endDate, 1);
  // Without the heartrate scope every chunk would fail the same way, so stop
  // at the first denial.
  while (chunkStart < stopAt && !heartrateDenied) {
    const chunkEnd = addDays(chunkStart, HEARTRATE_CHUNK_DAYS) < stopAt
      ? addDays(chunkStart, HEARTRATE_CHUNK_DAYS)
      : stopAt;
    const params = {
      start_datetime: `${chunkStart}T00:00:00Z`,
      end_datetime: `${chunkEnd}T00:00:00Z`
    };
    const rows = await optionalCollection(
      withToken((token) => fetchCollection('heartrate', token, params)),
      () => { heartrateDenied = true; }
    );
    heartrate.push(...rows);
    chunkStart = chunkEnd;
  }

  return { dailySleep, sleep, dailyReadiness, dailyStress, heartrate };
}

function inRange(day, startDate, endDate) {
  return typeof day === 'string' && day >= startDate && day <= endDate;
}

// The night's main sleep: every long_sleep period for the day (Oura splits a
// night that was interrupted). Days without one fall back to the single
// longest short period, so a night under three hours still counts. Naps that
// Oura moved to the next day (late_nap), rejected (rest) and deleted periods
// are ignored.
function pickMainSleep(periods) {
  const usable = periods.filter((p) => p && !['deleted', 'rest', 'late_nap'].includes(p.type));
  const longSleeps = usable.filter((p) => p.type === 'long_sleep');
  if (longSleeps.length > 0) return longSleeps;
  const longest = usable.reduce(
    (best, p) => ((toNumber(p.total_sleep_duration) || 0) > (toNumber(best?.total_sleep_duration) || 0) ? p : best),
    null
  );
  return longest ? [longest] : [];
}

/**
 * Pure mapping from raw Oura collections to health_data points.
 */
function mapToHealthPoints(raw, { startDate, endDate } = {}) {
  const lo = startDate || '0000-00-00';
  const hi = endDate || '9999-99-99';
  const days = new Map();
  const dayEntry = (day) => {
    if (!days.has(day)) days.set(day, { periods: [] });
    return days.get(day);
  };

  for (const period of raw.sleep || []) {
    if (inRange(period?.day, lo, hi)) dayEntry(period.day).periods.push(period);
  }
  for (const doc of raw.dailySleep || []) {
    if (inRange(doc?.day, lo, hi)) dayEntry(doc.day).dailySleep = doc;
  }
  for (const doc of raw.dailyReadiness || []) {
    if (inRange(doc?.day, lo, hi)) dayEntry(doc.day).readiness = doc;
  }
  for (const doc of raw.dailyStress || []) {
    if (inRange(doc?.day, lo, hi)) dayEntry(doc.day).stress = doc;
  }

  const points = [];
  for (const [day, entry] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const mainPeriods = pickMainSleep(entry.periods);
    const primary = mainPeriods.reduce(
      (best, p) => ((toNumber(p.total_sleep_duration) || 0) > (toNumber(best?.total_sleep_duration) || 0) ? p : best),
      null
    );
    const totalSeconds = mainPeriods.reduce((sum, p) => sum + (toNumber(p.total_sleep_duration) || 0), 0);
    const sleepScore = toNumber(entry.dailySleep?.score);

    if (totalSeconds > 0) {
      points.push({
        date: day,
        type: 'sleep',
        value: round(totalSeconds / 3600),
        metadata: compact({
          sleepQuality: sleepScore !== null ? round(sleepScore / 100, 4) : null,
          sleepScore,
          efficiency: toNumber(primary?.efficiency),
          deepSleepMinutes: secondsToMinutes(mainPeriods, 'deep_sleep_duration'),
          remSleepMinutes: secondsToMinutes(mainPeriods, 'rem_sleep_duration'),
          lightSleepMinutes: secondsToMinutes(mainPeriods, 'light_sleep_duration'),
          awakeMinutes: secondsToMinutes(mainPeriods, 'awake_time'),
          latencyMinutes: primary?.latency != null ? round(primary.latency / 60, 1) : null,
          averageSleepHeartRate: toNumber(primary?.average_heart_rate),
          hrv: toNumber(primary?.average_hrv),
          bedtimeStart: primary?.bedtime_start || null,
          bedtimeEnd: primary?.bedtime_end || null
        })
      });
    }

    const restingHeartRate = toNumber(primary?.lowest_heart_rate) ?? toNumber(primary?.average_heart_rate);
    if (restingHeartRate !== null) {
      const stressHigh = toNumber(entry.stress?.stress_high);
      const recoveryHigh = toNumber(entry.stress?.recovery_high);
      points.push({
        date: day,
        type: 'heart_rate',
        value: restingHeartRate,
        metadata: compact({
          kind: 'resting',
          restingHeartRate,
          hrv: toNumber(primary?.average_hrv),
          readinessScore: toNumber(entry.readiness?.score),
          temperatureDeviation: toNumber(entry.readiness?.temperature_deviation),
          stressHighMinutes: stressHigh !== null ? round(stressHigh / 60, 1) : null,
          recoveryHighMinutes: recoveryHigh !== null ? round(recoveryHigh / 60, 1) : null,
          stressSummary: entry.stress?.day_summary || null
        })
      });
    }
  }

  for (const sample of raw.heartrate || []) {
    const bpm = toNumber(sample?.bpm);
    const timestamp = sample?.timestamp;
    if (bpm === null || !timestamp || !HEART_RATE_SAMPLE_SOURCES.has(sample.source)) continue;
    const parsed = new Date(timestamp);
    if (Number.isNaN(parsed.getTime())) continue;
    const date = parsed.toISOString().slice(0, 10);
    if (!inRange(date, lo, hi)) continue;
    points.push({
      date,
      type: 'heart_rate',
      value: bpm,
      timestamp: parsed.toISOString(),
      metadata: { hrSource: sample.source }
    });
  }

  return points;
}

function secondsToMinutes(periods, field) {
  let total = null;
  for (const p of periods) {
    const v = toNumber(p?.[field]);
    if (v !== null) total = (total || 0) + v;
  }
  return total === null ? null : round(total / 60, 1);
}

module.exports = {
  id: 'oura',
  name: PROVIDER_NAME,
  usesPkce: true,
  SCOPES,
  createPkcePair,
  buildAuthorizeUrl,
  exchangeCode,
  refreshAccessToken,
  revokeAccess,
  fetchRaw,
  mapToHealthPoints
};
