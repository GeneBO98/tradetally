// P&L preview for the trade form, following the rules the server applies when
// the trade is saved: fills are matched first in, first out, and when a trade
// has executions their own commissions and fees are the ones that count.

const toNumber = (value) => {
  const parsed = parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}
const SIDE_OF_ACTION = { buy: 'long', sell: 'short' }
const cost = (execution) => (toNumber(execution.commission) || 0) + (toNumber(execution.fees) || 0)

function fillsPnl(executions, side, multiplier) {
  const fills = executions
    .map(execution => ({ ...execution, quantity: toNumber(execution.quantity), price: toNumber(execution.price) }))
    .filter(fill => (fill.action === 'buy' || fill.action === 'sell') && fill.quantity > 0 && fill.price !== null)
    .sort((a, b) => (Date.parse(a.datetime) || 0) - (Date.parse(b.datetime) || 0))
  if (fills.length === 0) return null

  const entryAction = side === 'short' ? 'sell' : 'buy'
  const direction = side === 'short' ? -1 : 1
  const entries = fills.filter(fill => fill.action === entryAction).map(fill => ({ ...fill, open: fill.quantity }))

  let pnl = 0
  let matched = 0
  for (const exit of fills.filter(fill => fill.action !== entryAction)) {
    let remaining = exit.quantity
    for (const entry of entries) {
      const quantity = Math.min(remaining, entry.open)
      if (quantity <= 0) continue
      pnl += (exit.price - entry.price) * direction * quantity * multiplier
      pnl -= (cost(entry) / entry.quantity + cost(exit) / exit.quantity) * quantity
      entry.open -= quantity
      remaining -= quantity
      matched += quantity
    }
  }
  return matched > 0 ? pnl : null
}

function roundTripPnl({ side, entryPrice, exitPrice, quantity, costs, multiplier }) {
  const entry = toNumber(entryPrice)
  const exit = toNumber(exitPrice)
  const size = toNumber(quantity)
  if (entry === null || exit === null || !(size > 0) || (side !== 'long' && side !== 'short')) return null
  return (side === 'short' ? entry - exit : exit - entry) * size * multiplier - costs
}

/**
 * Realised P&L of what is entered so far, or null while nothing is closed.
 * @param {object} trade - trade form values
 * @param {number} [trade.multiplier=1] - option contract size or futures point value
 */
export function previewPnl({
  side, executions = [], entryPrice, exitPrice, quantity,
  entryCommission, exitCommission, fees, multiplier = 1
}) {
  const rows = executions || []
  if (rows.length > 0) {
    // The same test the form uses to tell round trips from single fills.
    const isGrouped = rows.some(row => row.entryPrice !== undefined || row.exitPrice !== undefined || row.entryTime !== undefined)
    if (!isGrouped) return fillsPnl(rows, side, multiplier)

    const closed = rows
      .map(row => roundTripPnl({ ...row, side: row.side || SIDE_OF_ACTION[row.action] || side, costs: cost(row), multiplier }))
      .filter(pnl => pnl !== null)
    return closed.length > 0 ? closed.reduce((sum, pnl) => sum + pnl, 0) : null
  }

  return roundTripPnl({
    side, entryPrice, exitPrice, quantity, multiplier,
    costs: (toNumber(entryCommission) || 0) + (toNumber(exitCommission) || 0) + (toNumber(fees) || 0)
  })
}
