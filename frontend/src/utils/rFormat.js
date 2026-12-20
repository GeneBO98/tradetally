// Shared display formatting for R-multiples: '+1.3R' / '-0.5R' (one decimal), '-' when absent.
// Unsigned magnitude for amounts that are described in words (cost, avg loss): '1.3R', never '+1.3R'.
export function formatRMagnitude(value) {
  const num = Number(value)
  if (value === null || value === undefined || !Number.isFinite(num)) return '-'
  return `${Math.abs(num).toFixed(1)}R`
}

export function formatR(value) {
  if (value === null || value === undefined) return '-'
  const num = Number(value)
  if (!Number.isFinite(num)) return '-'
  const prefix = num > 0 ? '+' : ''
  return `${prefix}${num.toFixed(1)}R`
}
