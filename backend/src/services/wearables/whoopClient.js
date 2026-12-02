/**
 * WHOOP developer API v2 client and payload mapping.
 *
 * Docs (verified Dec 2026):
 * - OAuth2: https://developer.whoop.com/docs/developing/oauth
 *   authorize https://api.prod.whoop.com/oauth/oauth2/auth, token
 *   https://api.prod.whoop.com/oauth/oauth2/token. The `offline` scope is
 *   required for a refresh token; refresh tokens rotate and concurrent
 *   refreshes invalidate each other. The page says "The state parameter must
 *   be eight characters long if you need to generate it yourself"; WHOOP's
 *   own Passport tutorial (state: true) sends passport-oauth2's 24-character
 *   state, so we read it as a minimum and send 64 hex characters.
 * - Refresh example (form-urlencoded, scope=offline):
 *   https://developer.whoop.com/docs/tutorials/refresh-token-javascript
 * - API reference / OpenAPI: https://developer.whoop.com/api/
 *   GET /developer/v2/activity/sleep, /developer/v2/recovery,
 *   /developer/v2/cycle (limit <= 25, start/end date-times, nextToken);
 *   DELETE /developer/v2/user/access revokes the grant.
 * - Rate limits: 100 requests/minute, 10,000/day per client
 *   https://developer.whoop.com/docs/developing/rate-limiting
 *
 * WHOOP exposes no intraday heart-rate series, so WHOOP data cannot match
 * individual trades to a heart-rate sample. It provides daily figures only.
 *
 * Mapping into health_data:
 * - `sleep` daily row on the local wake date (sleep `end` shifted by
 *   `timezone_offset`): value = asleep hours (light + slow wave + REM) of
 *   scored, non-nap sleeps; metadata.sleepQuality = sleep performance / 100.
 * - `heart_rate` daily row on the same date from the recovery linked to that
 *   sleep: value = resting heart rate, metadata.hrv = HRV RMSSD (ms), plus
 *   recovery score and the cycle's day strain.
 */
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

const AUTHORIZE_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';
const API_BASE = 'https://api.prod.whoop.com/developer';
const SCOPES = 'offline read:sleep read:recovery read:cycles';
const PAGE_LIMIT = 25;
const MAX_PAGES = 40;

const PROVIDER_NAME = 'WHOOP';

function buildAuthorizeUrl({ clientId, redirectUri, state }) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', state);
  return url.toString();
}

function exchangeCode({ clientId, clientSecret, redirectUri, code }) {
  return postTokenRequest(TOKEN_URL, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    client_secret: clientSecret
  }, { providerName: PROVIDER_NAME });
}

function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  return postTokenRequest(TOKEN_URL, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    scope: 'offline'
  }, { providerName: PROVIDER_NAME });
}

async function revokeAccess(accessToken) {
  await axios.delete(`${API_BASE}/v2/user/access`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': USER_AGENT },
    timeout: 15000
  });
}

async function fetchCollection(path, accessToken, params) {
  const records = [];
  let nextToken = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = { ...params, limit: PAGE_LIMIT };
    if (nextToken) query.nextToken = nextToken;
    const body = await bearerGet(`${API_BASE}${path}`, accessToken, query, { providerName: PROVIDER_NAME });
    if (Array.isArray(body?.records)) records.push(...body.records);
    nextToken = body?.next_token || null;
    if (!nextToken) break;
  }
  return records;
}

async function fetchRaw(withToken, { startDate, endDate }) {
  // Start a day early so a sleep that began the evening before startDate
  // (and ends on startDate) is included.
  const params = {
    start: `${addDays(startDate, -1)}T00:00:00.000Z`,
    end: `${addDays(endDate, 1)}T12:00:00.000Z`
  };
  const sleeps = await withToken((token) => fetchCollection('/v2/activity/sleep', token, params));
  // Sleep is essential; recovery and cycles degrade to empty if the grant lacks them.
  const recoveries = await optionalCollection(withToken((token) => fetchCollection('/v2/recovery', token, params)));
  const cycles = await optionalCollection(withToken((token) => fetchCollection('/v2/cycle', token, params)));
  return { sleeps, recoveries, cycles };
}

/**
 * Local calendar date of an ISO instant given a TZD offset ("+hh:mm",
 * "-hh:mm" or "Z").
 */
function localDate(isoInstant, timezoneOffset) {
  const instant = new Date(isoInstant);
  if (Number.isNaN(instant.getTime())) return null;
  let offsetMinutes = 0;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(String(timezoneOffset || '').trim());
  if (match) {
    offsetMinutes = (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '-' ? -1 : 1);
  }
  return new Date(instant.getTime() + offsetMinutes * 60000).toISOString().slice(0, 10);
}

function asleepMillis(sleep) {
  const s = sleep?.score?.stage_summary || {};
  return (toNumber(s.total_light_sleep_time_milli) || 0)
    + (toNumber(s.total_slow_wave_sleep_time_milli) || 0)
    + (toNumber(s.total_rem_sleep_time_milli) || 0);
}

function msToMinutes(value) {
  const n = toNumber(value);
  return n === null ? null : round(n / 60000, 1);
}

/**
 * Pure mapping from raw WHOOP collections to health_data points.
 */
function mapToHealthPoints(raw, { startDate, endDate } = {}) {
  const lo = startDate || '0000-00-00';
  const hi = endDate || '9999-99-99';

  const days = new Map();
  const sleepDateById = new Map();
  const sleepDateByCycle = new Map();

  for (const sleep of raw.sleeps || []) {
    if (!sleep || sleep.nap || sleep.score_state !== 'SCORED' || !sleep.end) continue;
    const date = localDate(sleep.end, sleep.timezone_offset);
    if (!date) continue;
    sleepDateById.set(String(sleep.id), date);
    if (sleep.cycle_id !== undefined && sleep.cycle_id !== null) {
      sleepDateByCycle.set(String(sleep.cycle_id), date);
    }
    if (date < lo || date > hi) continue;
    if (!days.has(date)) days.set(date, { sleeps: [] });
    days.get(date).sleeps.push(sleep);
  }

  for (const recovery of raw.recoveries || []) {
    if (!recovery || recovery.score_state !== 'SCORED') continue;
    const date = sleepDateById.get(String(recovery.sleep_id))
      || sleepDateByCycle.get(String(recovery.cycle_id));
    if (!date || date < lo || date > hi) continue;
    if (!days.has(date)) days.set(date, { sleeps: [] });
    days.get(date).recovery = recovery;
  }

  for (const cycle of raw.cycles || []) {
    if (!cycle || cycle.score_state !== 'SCORED') continue;
    const date = sleepDateByCycle.get(String(cycle.id));
    if (!date || !days.has(date)) continue;
    days.get(date).cycle = cycle;
  }

  const points = [];
  for (const [date, entry] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const primary = entry.sleeps.reduce((best, s) => (asleepMillis(s) > asleepMillis(best) ? s : best), null);
    const totalMillis = entry.sleeps.reduce((sum, s) => sum + asleepMillis(s), 0);

    if (totalMillis > 0 && primary) {
      const score = primary.score || {};
      const stages = score.stage_summary || {};
      const performance = toNumber(score.sleep_performance_percentage);
      points.push({
        date,
        type: 'sleep',
        value: round(totalMillis / 3600000),
        metadata: compact({
          sleepQuality: performance !== null ? round(performance / 100, 4) : null,
          sleepPerformance: performance,
          efficiency: toNumber(score.sleep_efficiency_percentage),
          sleepConsistency: toNumber(score.sleep_consistency_percentage),
          respiratoryRate: toNumber(score.respiratory_rate),
          deepSleepMinutes: msToMinutes(stages.total_slow_wave_sleep_time_milli),
          remSleepMinutes: msToMinutes(stages.total_rem_sleep_time_milli),
          lightSleepMinutes: msToMinutes(stages.total_light_sleep_time_milli),
          awakeMinutes: msToMinutes(stages.total_awake_time_milli),
          disturbances: toNumber(stages.disturbance_count),
          bedtimeStart: primary.start || null,
          bedtimeEnd: primary.end || null
        })
      });
    }

    const recoveryScore = entry.recovery?.score || {};
    const restingHeartRate = toNumber(recoveryScore.resting_heart_rate);
    if (restingHeartRate !== null) {
      const cycleScore = entry.cycle?.score || {};
      points.push({
        date,
        type: 'heart_rate',
        value: round(restingHeartRate),
        metadata: compact({
          kind: 'resting',
          restingHeartRate: round(restingHeartRate),
          hrv: round(toNumber(recoveryScore.hrv_rmssd_milli)),
          recoveryScore: toNumber(recoveryScore.recovery_score),
          spo2: toNumber(recoveryScore.spo2_percentage),
          skinTempCelsius: toNumber(recoveryScore.skin_temp_celsius),
          calibrating: recoveryScore.user_calibrating === true ? true : null,
          strain: toNumber(cycleScore.strain),
          dayAverageHeartRate: toNumber(cycleScore.average_heart_rate),
          dayMaxHeartRate: toNumber(cycleScore.max_heart_rate)
        })
      });
    }
  }

  return points;
}

module.exports = {
  id: 'whoop',
  name: PROVIDER_NAME,
  usesPkce: false,
  SCOPES,
  buildAuthorizeUrl,
  exchangeCode,
  refreshAccessToken,
  revokeAccess,
  fetchRaw,
  mapToHealthPoints,
  _localDate: localDate
};
