import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'

// Run the same workload against another checkout by passing its root directory.
const root = process.argv[2] || resolve(import.meta.dirname, '../..')
const require = createRequire(resolve(root, 'backend/package.json'))
const { computeTradePnl } = require('./src/services/pnlEngine')
const { buildExecutionDailyPnlRows } = require('./src/utils/executionPnlByDate')
const { convertTradeDatetimesToUTC } = require('./src/utils/csv/grouping')

const timezone = 'America/New_York'
const trades = Array.from({ length: 5000 }, (_, trade_id) => {
  const start = Date.UTC(2025, 0, 1) + trade_id * 3600000
  return {
    trade_id, side: 'long', instrument_type: 'stock', timezone,
    executions: [
      { action: 'buy', quantity: 10, price: 100, datetime: new Date(start).toISOString() },
      { action: 'sell', quantity: 10, price: 101, datetime: new Date(start + 1800000).toISOString() }
    ]
  }
})
const compute = trade => computeTradePnl({ ...trade, instrumentType: trade.instrument_type })
const stamped = trades.map(trade => ({
  ...trade, executions: compute(trade).annotatedExecutions
}))

function benchmark(label, run, setup = () => trades) {
  run(setup())
  const samples = Array.from({ length: 7 }, () => {
    const input = setup()
    const start = performance.now()
    run(input)
    return performance.now() - start
  }).sort((a, b) => a - b)
  console.log(`${label}: ${samples[3].toFixed(2)} ms`)
}

console.log(`Node ${process.version}, ${trades.length} trades, median of 7 runs`)
benchmark('Compute trade P&L', rows => rows.map(compute))
benchmark('Dashboard daily P&L (stamped fills)', rows => buildExecutionDailyPnlRows(rows, timezone), () => stamped)
benchmark('Dashboard daily P&L (legacy fills)', rows => buildExecutionDailyPnlRows(rows, timezone))
benchmark('CSV time conversion', rows => convertTradeDatetimesToUTC(rows, timezone), () =>
  trades.map(({ executions }) => ({
    entryTime: executions[0].datetime.slice(0, 19),
    exitTime: executions[1].datetime.slice(0, 19)
  }))
)
