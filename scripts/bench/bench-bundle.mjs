#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const TRACKED_CHUNKS = [
  { key: 'entry_js', pattern: /^index-[^.]+\.js$/ },
  { key: 'entry_css', pattern: /^index-[^.]+\.css$/ },
  { key: 'DashboardView', pattern: /^DashboardView-[^.]+\.js$/ },
  { key: 'TradeListView', pattern: /^TradeListView-[^.]+\.js$/ },
  { key: 'TradeDetailView', pattern: /^TradeDetailView-[^.]+\.js$/ },
  { key: 'AnalyticsView', pattern: /^AnalyticsView-[^.]+\.js$/ },
  { key: 'CalendarView', pattern: /^CalendarView-[^.]+\.js$/ },
  { key: 'DiaryView', pattern: /^DiaryView-[^.]+\.js$/ },
  { key: 'SettingsView', pattern: /^SettingsView-[^.]+\.js$/ },
  { key: 'TradeFilters', pattern: /^TradeFilters-[^.]+\.js$/ },
  { key: 'vendor_chart', pattern: /^chart-[^.]+\.js$/ },
  { key: 'vendor_lwcharts', pattern: /^lwcharts-[^.]+\.js$/ },
  { key: 'vendor_klinecharts', pattern: /^klinecharts-[^.]+\.js$/ },
  { key: 'vendor_draggable', pattern: /^draggable-[^.]+\.js$/ }
]

export function measureBundle(targetDir) {
  const assetsDir = path.join(targetDir, 'frontend', 'dist', 'assets')
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Missing built frontend assets at ${assetsDir}. Run vite build first.`)
  }

  const files = fs.readdirSync(assetsDir)
  let totalJsRaw = 0
  let totalJsGzip = 0
  let totalCssRaw = 0
  let totalCssGzip = 0
  let jsFileCount = 0
  let cssFileCount = 0
  const chunks = {}

  for (const file of files) {
    if (!file.endsWith('.js') && !file.endsWith('.css')) continue
    const fullPath = path.join(assetsDir, file)
    const content = fs.readFileSync(fullPath)
    const rawBytes = content.length
    const gzipBytes = zlib.gzipSync(content, { level: 9 }).length

    if (file.endsWith('.js')) {
      totalJsRaw += rawBytes
      totalJsGzip += gzipBytes
      jsFileCount += 1
    } else if (file.endsWith('.css')) {
      totalCssRaw += rawBytes
      totalCssGzip += gzipBytes
      cssFileCount += 1
    }

    for (const spec of TRACKED_CHUNKS) {
      if (spec.pattern.test(file)) {
        chunks[spec.key] = {
          file,
          raw_bytes: rawBytes,
          gzip_bytes: gzipBytes
        }
      }
    }
  }

  return {
    js_file_count: jsFileCount,
    css_file_count: cssFileCount,
    total_js_raw_bytes: totalJsRaw,
    total_js_gzip_bytes: totalJsGzip,
    total_css_raw_bytes: totalCssRaw,
    total_css_gzip_bytes: totalCssGzip,
    chunks
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targetDir = path.resolve(process.argv[2] || process.cwd())
  const result = measureBundle(targetDir)
  console.log(JSON.stringify(result, null, 2))
}
