# TradeTally Performance Benchmarks

Zero-dependency Node 24 + Headless Chrome (CDP) benchmark suite covering production bundle sizes, authenticated API latencies, and real-browser SPA navigation & interaction metrics.

## Quick Start

```bash
# Run full benchmark (bundle + API + real Chrome UI) against current working tree
node scripts/bench/run-bench.mjs --label current

# Run against another checkout / git worktree (e.g., HEAD or an older tag)
node scripts/bench/run-bench.mjs --label head --target-dir /tmp/tt-head

# Compare two or more saved JSON reports
node scripts/bench/bench-compare.mjs \
  benchmarks/results/v2.12.0-*.json \
  benchmarks/results/head-*.json \
  benchmarks/results/current-*.json

# Fail with non-zero exit code if latency regresses by >20%
node scripts/bench/bench-compare.mjs baseline.json current.json --fail-on-regression
```

## Individual Scripts

- `scripts/bench/bench-bundle.mjs` — Raw + gzip sizes of entry, route, and vendor chunks in `frontend/dist/assets`.
- `scripts/bench/bench-api.mjs` — Cold + warm (p50/p95/p99) latencies across authenticated navigation endpoints.
- `scripts/bench/bench-ui.mjs` — Real Chrome navigation & interaction timings, spinner-free paint latency, API request counts, and Long Tasks (>50ms).
- `scripts/bench/bench-compare.mjs` — Side-by-side Markdown comparison tables and regression detector.
- `scripts/bench/run-bench.mjs` — End-to-end runner that boots an isolated backend + gzip static/proxy server on ephemeral ports against your local database.

## Environment Variables

- `BENCH_EMAIL` (default `demo@example.com`)
- `BENCH_PASSWORD` (default `DemoUser25`)
- `BENCH_ITERATIONS` (default `12`)
- `CHROME_PATH` (auto-detects Google Chrome / Chromium on macOS & Linux)
