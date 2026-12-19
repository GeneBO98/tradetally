// Open positions arrive twice on load: first without quotes, then with them,
// and the quoted response is ordered by unrealized P&L. Ordering on the client
// by a field the quotes never change keeps rows from jumping when prices land.

function costMagnitude(position) {
  const cost = Math.abs(Number(position?.totalCost ?? position?.total_cost))
  return Number.isFinite(cost) ? cost : 0
}

function compareText(a, b) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Largest cost basis first, then symbol, then position key. Returns a new array.
 * @param {Array} positions
 * @param {(position: object) => string} keyOf
 */
export function sortOpenPositions(positions, keyOf = position => position?.position_key) {
  return [...(positions || [])].sort((a, b) =>
    costMagnitude(b) - costMagnitude(a) ||
    compareText(a?.symbol, b?.symbol) ||
    compareText(keyOf(a), keyOf(b))
  )
}

/** Sorted, unique symbols that can have a 52-week range (options cannot). */
export function rangeSymbols(positions) {
  const symbols = new Set()
  for (const position of positions || []) {
    if ((position?.instrumentType ?? position?.instrument_type) === 'option') continue
    if (position?.symbol) symbols.add(position.symbol)
  }
  return [...symbols].sort()
}
