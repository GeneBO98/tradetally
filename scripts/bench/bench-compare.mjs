#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

function fmtMs(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return 'n/a'
  return `${Number(val).toFixed(1)}ms`
}

function fmtKb(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return 'n/a'
  return `${(bytes / 1024).toFixed(1)} KB`
}

function fmtDelta(base, curr, unit = 'ms') {
  if (base === null || base === undefined || curr === null || curr === undefined) return 'n/a'
  if (base === 0 && curr === 0) return '0%'
  const diff = curr - base
  const pct = base !== 0 ? ((diff / base) * 100).toFixed(1) : 'n/a'
  const sign = diff > 0 ? '+' : ''
  const valStr = unit === 'kb'
    ? `${sign}${(diff / 1024).toFixed(1)} KB`
    : unit === 'count'
      ? `${sign}${diff}`
      : `${sign}${diff.toFixed(1)}ms`
  return pct === 'n/a' ? valStr : `${valStr} (${sign}${pct}%)`
}

function renderTable(headers, rows) {
  const lines = []
  lines.push(`| ${headers.join(' | ')} |`)
  lines.push(`| ${headers.map((_, i) => (i === 0 ? '---' : '---:')).join(' | ')} |`)
  for (const row of rows) {
    lines.push(`| ${row.join(' | ')} |`)
  }
  return lines.join('\n')
}

export function compareReports(reports, { regressionPct = 20, failOnRegression = false } = {}) {
  const labels = reports.map((r) => r.label)
  const sections = []
  const regressions = []

  const first = reports[0]
  const last = reports[reports.length - 1]
  const prev = reports.length >= 2 ? reports[reports.length - 2] : first

  sections.push(`# TradeTally Performance Benchmark Comparison`)
  sections.push(
    reports
      .map((r) => `- **${r.label}**: commit \`${r.git_sha}\` (${r.git_date || 'working tree'}), recorded ${r.timestamp}`)
      .join('\n')
  )

  // 1. Bundle sizes
  const bundleKeys = [
    ['Entry JS (gzip)', (r) => r.bundle?.chunks?.entry_js?.gzip_bytes],
    ['Entry CSS (gzip)', (r) => r.bundle?.chunks?.entry_css?.gzip_bytes],
    ['DashboardView (gzip)', (r) => r.bundle?.chunks?.DashboardView?.gzip_bytes],
    ['TradeListView (gzip)', (r) => r.bundle?.chunks?.TradeListView?.gzip_bytes],
    ['TradeDetailView (gzip)', (r) => r.bundle?.chunks?.TradeDetailView?.gzip_bytes],
    ['AnalyticsView (gzip)', (r) => r.bundle?.chunks?.AnalyticsView?.gzip_bytes],
    ['CalendarView (gzip)', (r) => r.bundle?.chunks?.CalendarView?.gzip_bytes],
    ['DiaryView (gzip)', (r) => r.bundle?.chunks?.DiaryView?.gzip_bytes],
    ['SettingsView (gzip)', (r) => r.bundle?.chunks?.SettingsView?.gzip_bytes],
    ['Total JS (gzip)', (r) => r.bundle?.total_js_gzip_bytes]
  ]
  const bundleHeaders = ['Bundle Asset', ...labels, `Delta (${prev.label} -> ${last.label})`]
  const bundleRows = bundleKeys.map(([name, getter]) => [
    name,
    ...reports.map((r) => fmtKb(getter(r))),
    fmtDelta(getter(prev), getter(last), 'kb')
  ])
  sections.push(`## Frontend Production Bundle (gzip)\n\n${renderTable(bundleHeaders, bundleRows)}`)

  // 2. UI Navigation & Interactions
  const uiMetricSpecs = [
    ['Boot reload `/dashboard` paint', (r) => r.ui?.boot_dashboard_reload?.paint_ms, (r) => r.ui?.boot_dashboard_reload?.api_request_count],
    ['Boot reload `/dashboard` settled', (r) => r.ui?.boot_dashboard_reload?.settled_ms, (r) => r.ui?.boot_dashboard_reload?.api_request_count],
    ['Cold nav -> `/trades` paint', (r) => r.ui?.cold_navigations?.to_trades?.paint_ms, (r) => r.ui?.cold_navigations?.to_trades?.api_request_count],
    ['Cold nav -> `/trades/:id` paint', (r) => r.ui?.cold_navigations?.to_trade_detail?.paint_ms, (r) => r.ui?.cold_navigations?.to_trade_detail?.api_request_count],
    ['Cold nav -> `/metrics` paint', (r) => r.ui?.cold_navigations?.to_metrics?.paint_ms, (r) => r.ui?.cold_navigations?.to_metrics?.api_request_count],
    ['Cold nav -> `/calendar` paint', (r) => r.ui?.cold_navigations?.to_calendar?.paint_ms, (r) => r.ui?.cold_navigations?.to_calendar?.api_request_count],
    ['Cold nav -> `/diary` paint', (r) => r.ui?.cold_navigations?.to_diary?.paint_ms, (r) => r.ui?.cold_navigations?.to_diary?.api_request_count],
    ['Cold nav -> `/settings` paint', (r) => r.ui?.cold_navigations?.to_settings?.paint_ms, (r) => r.ui?.cold_navigations?.to_settings?.api_request_count],
    ['Warm revisit -> `/dashboard` paint', (r) => r.ui?.warm_revisits?.revisit_dashboard?.paint_ms, (r) => r.ui?.warm_revisits?.revisit_dashboard?.api_request_count],
    ['Warm revisit -> `/trades` paint', (r) => r.ui?.warm_revisits?.revisit_trades?.paint_ms, (r) => r.ui?.warm_revisits?.revisit_trades?.api_request_count],
    ['Warm revisit -> `/metrics` paint', (r) => r.ui?.warm_revisits?.revisit_metrics?.paint_ms, (r) => r.ui?.warm_revisits?.revisit_metrics?.api_request_count],
    ['Warm revisit -> `/calendar` paint', (r) => r.ui?.warm_revisits?.revisit_calendar?.paint_ms, (r) => r.ui?.warm_revisits?.revisit_calendar?.api_request_count],
    ['Warm revisit -> `/diary` paint', (r) => r.ui?.warm_revisits?.revisit_diary?.paint_ms, (r) => r.ui?.warm_revisits?.revisit_diary?.api_request_count],
    ['Interact: Trades Filters modal', (r) => r.ui?.interactions?.trades?.open_filters_modal?.elapsed_ms, (r) => r.ui?.interactions?.trades?.open_filters_modal?.api_request_count],
    ['Interact: Trades Next page', (r) => r.ui?.interactions?.trades?.paginate_next?.elapsed_ms, (r) => r.ui?.interactions?.trades?.paginate_next?.api_request_count],
    ['Interact: Calendar Change year', (r) => r.ui?.interactions?.calendar?.change_year?.elapsed_ms, (r) => r.ui?.interactions?.calendar?.change_year?.api_request_count]
  ]

  const uiHeaders = ['UI Flow (time / API calls)', ...labels, `Time Delta (${prev.label} -> ${last.label})`, `API Calls Delta`]
  const uiRows = uiMetricSpecs.map(([name, getMs, getCalls]) => {
    const prevMs = getMs(prev)
    const lastMs = getMs(last)
    const prevCalls = getCalls(prev)
    const lastCalls = getCalls(last)
    if (prevMs > 30 && lastMs !== null && lastMs !== undefined && ((lastMs - prevMs) / prevMs) * 100 > regressionPct) {
      regressions.push(`UI "${name}" regressed: ${fmtMs(prevMs)} -> ${fmtMs(lastMs)}`)
    }
    return [
      name,
      ...reports.map((r) => `${fmtMs(getMs(r))} (${getCalls(r) ?? 'n/a'} req)`),
      fmtDelta(prevMs, lastMs, 'ms'),
      fmtDelta(prevCalls, lastCalls, 'count')
    ]
  })
  sections.push(`## Browser Navigation & Interactions (Real Chrome)\n\n${renderTable(uiHeaders, uiRows)}`)

  // 3. API Endpoint Latencies (Cold & Warm p50 / p95)
  const endpointNames = Array.from(
    new Set(reports.flatMap((r) => Object.keys(r.api?.endpoints || {})))
  )
  const apiHeaders = [
    'API Endpoint (cold / warm p50 / p95)',
    ...labels,
    `Cold Delta (${prev.label} -> ${last.label})`,
    `Warm p50 Delta`
  ]
  const apiRows = endpointNames.map((name) => {
    const prevEp = prev.api?.endpoints?.[name]
    const lastEp = last.api?.endpoints?.[name]
    const prevP50 = prevEp?.warm?.p50_ms
    const lastP50 = lastEp?.warm?.p50_ms
    if (prevP50 > 10 && lastP50 !== undefined && ((lastP50 - prevP50) / prevP50) * 100 > regressionPct) {
      regressions.push(`API "${name}" warm p50 regressed: ${fmtMs(prevP50)} -> ${fmtMs(lastP50)}`)
    }
    return [
      `\`${name}\``,
      ...reports.map((r) => {
        const ep = r.api?.endpoints?.[name]
        if (!ep) return 'n/a'
        return `${fmtMs(ep.cold_ms)} / ${fmtMs(ep.warm?.p50_ms)} / ${fmtMs(ep.warm?.p95_ms)}`
      }),
      fmtDelta(prevEp?.cold_ms, lastEp?.cold_ms, 'ms'),
      fmtDelta(prevP50, lastP50, 'ms')
    ]
  })
  sections.push(`## Authenticated API Latency\n\n${renderTable(apiHeaders, apiRows)}`)

  const markdown = sections.join('\n\n')
  return { markdown, regressions, shouldFail: failOnRegression && regressions.length > 0 }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const failOnRegression = args.includes('--fail-on-regression')
  const files = args.filter((a) => !a.startsWith('--'))
  if (files.length < 2) {
    console.error('Usage: node scripts/bench/bench-compare.mjs <baseline.json> <current.json> [more.json...] [--fail-on-regression]')
    process.exit(1)
  }

  const reports = files.map((file) => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')))
  const { markdown, regressions, shouldFail } = compareReports(reports, { failOnRegression })
  console.log(markdown)

  if (regressions.length > 0) {
    console.error('\n[WARN] Potential regressions detected:')
    for (const msg of regressions) {
      console.error(`  - ${msg}`)
    }
  }
  if (shouldFail) {
    process.exit(1)
  }
}
