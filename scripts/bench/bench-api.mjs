#!/usr/bin/env node
import { performance } from 'node:perf_hooks'

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    count: sorted.length,
    min_ms: Number((sorted[0] || 0).toFixed(2)),
    p50_ms: percentile(sorted, 50),
    p95_ms: percentile(sorted, 95),
    p99_ms: percentile(sorted, 99),
    avg_ms: Number((sorted.length ? sum / sorted.length : 0).toFixed(2))
  }
}

function extractCookies(response, jar) {
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : [])

  for (const header of setCookies) {
    const pair = header.split(';')[0]
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) continue
    const name = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    if (!value) {
      jar.delete(name)
    } else {
      jar.set(name, value)
    }
  }
}

function formatCookieHeader(jar) {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

async function login(apiBase, email, password) {
  const jar = new Map()
  const res = await fetch(`${apiBase}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  })
  extractCookies(res, jar)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(`Login failed (${res.status}): ${body.error || body.message || 'unknown error'}`)
  }
  const token = body.token || body.accessToken || null
  return { jar, token, user: body.user || null }
}

async function timedRequest(apiBase, endpoint, auth) {
  const headers = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip, deflate, br'
  }
  if (auth.token) {
    headers.Authorization = `Bearer ${auth.token}`
  }
  const cookieHeader = formatCookieHeader(auth.jar)
  if (cookieHeader) {
    headers.Cookie = cookieHeader
  }

  const start = performance.now()
  const res = await fetch(`${apiBase}${endpoint}`, { headers })
  const text = await res.text()
  const elapsedMs = performance.now() - start
  return {
    status: res.status,
    elapsedMs,
    bytes: Buffer.byteLength(text, 'utf8'),
    text
  }
}

export async function benchmarkApi({
  apiBase = process.env.BENCH_API_URL || 'http://127.0.0.1:3030/api',
  email = process.env.BENCH_EMAIL || 'demo@example.com',
  password = process.env.BENCH_PASSWORD || 'DemoUser25',
  iterations = Number(process.env.BENCH_ITERATIONS || 12),
  warmup = Number(process.env.BENCH_WARMUP || 2)
} = {}) {
  const auth = await login(apiBase, email, password)

  // Probe latest trade date/year so calendar benchmarks hit real data
  let calendarYear = new Date().getFullYear()
  let calendarDate = `${calendarYear}-01-15`
  try {
    const latestTrade = await timedRequest(apiBase, '/trades?limit=1&offset=0&skipCount=true', auth)
    if (latestTrade.status === 200) {
      const parsed = JSON.parse(latestTrade.text)
      const list = parsed.trades || parsed
      const firstDate = list?.[0]?.trade_date
      if (firstDate) {
        calendarDate = String(firstDate).slice(0, 10)
        calendarYear = parseInt(calendarDate.slice(0, 4), 10) || calendarYear
      }
    }
  } catch {
    // Keep defaults
  }

  const endpoints = [
    { name: 'auth_me', path: '/auth/me' },
    { name: 'settings', path: '/settings' },
    { name: 'trades_list', path: '/trades?limit=50&offset=0&skipCount=true' },
    { name: 'trades_analytics', path: '/trades/analytics' },
    { name: 'trades_open_fast', path: '/trades/open-positions-quotes?skipQuotes=true' },
    { name: 'trades_accounts', path: '/trades/accounts' },
    { name: 'trades_symbols', path: '/trades/symbols' },
    { name: 'trades_brokers', path: '/trades/brokers' },
    { name: 'accounts_list', path: '/accounts' },
    { name: 'analytics_overview', path: '/analytics/overview' },
    { name: 'analytics_calendar', path: `/analytics/calendar?year=${calendarYear}` },
    { name: 'analytics_calendar_day', path: `/analytics/calendar/day?date=${calendarDate}` },
    { name: 'analytics_recommendations_summary', path: '/analytics/recommendations?summary=true' },
    { name: 'behavioral_dashboard_summary', path: '/behavioral-analytics/dashboard-summary' },
    { name: 'diary_list', path: '/diary?page=1&limit=20' },
    { name: 'diary_today', path: '/diary/today' },
    { name: 'diary_tags', path: '/diary/tags' },
    { name: 'onboarding_status', path: '/users/onboarding-status' },
    { name: 'sample_data_check', path: '/trades/sample-data/check' },
    { name: 'billing_status', path: '/billing/status' },
    { name: 'billing_subscription', path: '/billing/subscription' },
    { name: 'notifications_unread_count', path: '/notifications/unread-count' }
  ]

  const results = {}

  for (const ep of endpoints) {
    // First hit measures cold cache latency (fresh process)
    const cold = await timedRequest(apiBase, ep.path, auth)

    // Warmup hits
    for (let i = 0; i < warmup; i++) {
      await timedRequest(apiBase, ep.path, auth)
    }

    // Measured warm hits
    const samples = []
    let lastStatus = cold.status
    let lastBytes = cold.bytes
    for (let i = 0; i < iterations; i++) {
      const sample = await timedRequest(apiBase, ep.path, auth)
      samples.push(sample.elapsedMs)
      lastStatus = sample.status
      lastBytes = sample.bytes
    }

    results[ep.name] = {
      path: ep.path,
      status: lastStatus,
      bytes: lastBytes,
      cold_ms: Number(cold.elapsedMs.toFixed(2)),
      warm: summarize(samples)
    }
  }

  return {
    api_base: apiBase,
    iterations,
    warmup,
    calendar_year: calendarYear,
    calendar_date: calendarDate,
    endpoints: results
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  benchmarkApi()
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('[ERROR] API benchmark failed:', err)
      process.exit(1)
    })
}
