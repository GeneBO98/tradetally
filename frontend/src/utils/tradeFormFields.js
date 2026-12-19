// Pure helpers for the Add/Edit Trade form (TradeFormView).

const DATETIME_LOCAL = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/

/**
 * `step` for a datetime-local input. Minute precision (60) hides the seconds
 * segment so typing "04 00 PM" fills hours, minutes and AM/PM. A value that
 * already carries non-zero seconds (broker imports) keeps step 1: with step 60
 * the browser would mark it invalid and block the form from submitting.
 */
export function datetimeInputStep(value) {
  const match = DATETIME_LOCAL.exec(String(value || ''))
  if (match && match[2] && match[2] !== '00') return 1
  return 60
}

/** Trim a datetime-local value to minutes; used for new, empty-form defaults only. */
export function toMinutePrecision(value) {
  const match = DATETIME_LOCAL.exec(String(value || ''))
  return match ? match[1] : value
}

/** Confidence is optional: anything outside 1-10 means "not rated" (null). */
export function normalizeConfidence(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) return null
  return parsed
}

function hasValue(value) {
  return value !== null && value !== undefined && value !== ''
}

/**
 * Problems with take profit quantities that would otherwise be silently
 * dropped or truncated on save. `owner` has takeProfit, takeProfitQty and
 * takeProfitTargets (TP2+); `label` prefixes each message.
 */
export function takeProfitQuantityErrors(owner, label = '') {
  const errors = []
  const prefix = label ? `${label}: ` : ''
  const rows = [
    { name: 'TP1', price: owner?.takeProfit, shares: owner?.takeProfitQty },
    ...(owner?.takeProfitTargets || []).map((target, index) => ({
      name: `TP${index + 2}`, price: target?.price, shares: target?.shares
    }))
  ]
  for (const row of rows) {
    if (!hasValue(row.shares)) continue
    const shares = Number(row.shares)
    if (!Number.isInteger(shares) || shares <= 0) {
      errors.push(`${prefix}${row.name} quantity must be a whole number greater than 0`)
    } else if (!hasValue(row.price)) {
      errors.push(`${prefix}${row.name} has a quantity but no price`)
    }
  }
  return errors
}

/** Non-blocking note when planned target quantities exceed the position. */
export function takeProfitQuantityWarning(owner, positionQuantity) {
  const position = Number(positionQuantity)
  if (!Number.isFinite(position) || position <= 0) return ''
  const total = [owner?.takeProfitQty, ...(owner?.takeProfitTargets || []).map(target => target?.shares)]
    .filter(hasValue)
    .map(Number)
    .filter(Number.isFinite)
    .reduce((sum, shares) => sum + shares, 0)
  if (total <= position) return ''
  return `Target quantity (${total}) is larger than the position (${position}).`
}
