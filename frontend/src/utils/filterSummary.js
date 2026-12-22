// Turns a trade filter object (the clean shape TradeFilters emits, or a page's
// own superset of it) into short human-readable chips for the sticky filter
// bar. Empty values are skipped, so pages can pass their state as-is.
// Multi-value fields may arrive as arrays or comma-separated strings.

const DAY_LABELS = { 0: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' }
const SESSION_LABELS = { pre_market: 'Pre-market', regular: 'Market', post_market: 'Post-market' }
const INSTRUMENT_LABELS = {
  stock: 'Stocks',
  option: 'Options',
  future: 'Futures',
  crypto: 'Crypto',
  forex: 'Forex',
  cfd: 'CFD / Metal'
}
const OPTION_TYPE_LABELS = { call: 'Calls', put: 'Puts' }
const PNL_TYPE_LABELS = {
  profit: 'Winners',
  positive: 'Winners',
  loss: 'Losers',
  negative: 'Losers',
  breakeven: 'Breakeven'
}
const DATE_PRESET_LABELS = { this_month: 'This month', last_month: 'Last month' }

function isEmpty(value) {
  if (value === null || value === undefined || value === '' || value === false) return true
  if (Array.isArray(value)) return value.length === 0
  return false
}

function toList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  return String(value).split(',').map((v) => v.trim()).filter(Boolean)
}

function listLabel(values, mapLabel = (v) => v, max = 2) {
  const labels = values.map(mapLabel)
  if (labels.length <= max) return labels.join(', ')
  return `${labels.slice(0, max).join(', ')} +${labels.length - max}`
}

const DATE_FORMAT = { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }
const DATE_FORMAT_NO_YEAR = { month: 'short', day: 'numeric', timeZone: 'UTC' }

// 'YYYY-MM-DD' -> Date at UTC midnight so formatting never shifts the day
function parseDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''))
  if (!match) return null
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
}

export function formatDateRange(startDate, endDate) {
  const start = parseDay(startDate)
  const end = parseDay(endDate)
  if (start && end) {
    if (start.getTime() === end.getTime()) return start.toLocaleDateString('en-US', DATE_FORMAT)
    const sameYear = start.getUTCFullYear() === end.getUTCFullYear()
    const from = start.toLocaleDateString('en-US', sameYear ? DATE_FORMAT_NO_YEAR : DATE_FORMAT)
    return `${from} - ${end.toLocaleDateString('en-US', DATE_FORMAT)}`
  }
  if (start) return `Since ${start.toLocaleDateString('en-US', DATE_FORMAT)}`
  if (end) return `Until ${end.toLocaleDateString('en-US', DATE_FORMAT)}`
  return ''
}

function rangeLabel(name, min, max, money = false) {
  const fmt = (value) => {
    if (!money) return String(value)
    const num = Number(value)
    return Number.isFinite(num) && num < 0 ? `-$${Math.abs(num)}` : `$${value}`
  }
  const hasMin = !isEmpty(min)
  const hasMax = !isEmpty(max)
  if (hasMin && hasMax) return `${name}: ${fmt(min)} to ${fmt(max)}`
  if (hasMin) return `${name}: from ${fmt(min)}`
  if (hasMax) return `${name}: up to ${fmt(max)}`
  return ''
}

/**
 * @param {Object} filters - applied filters
 * @param {Object} [options]
 * @param {string} [options.accountLabel] - display name for filters.accounts
 * @param {boolean} [options.includeDates=true] - pages with their own date
 *   control (the dashboard) pass false and add their own chip
 * @returns {Array<{ key: string, label: string }>}
 */
export function describeTradeFilters(filters = {}, { accountLabel = '', includeDates = true } = {}) {
  const f = filters || {}
  const chips = []
  const push = (key, label) => {
    if (label) chips.push({ key, label })
  }

  if (includeDates) {
    if (f.date_preset && DATE_PRESET_LABELS[f.date_preset]) {
      push('dates', DATE_PRESET_LABELS[f.date_preset])
    } else if (!isEmpty(f.startDate) || !isEmpty(f.endDate)) {
      push('dates', formatDateRange(f.startDate, f.endDate))
    }
  }

  if (!isEmpty(f.accounts)) {
    const accounts = toList(f.accounts)
    push('accounts', accountLabel
      ? `Account: ${accountLabel}`
      : `Account${accounts.length > 1 ? 's' : ''}: ${listLabel(accounts)}`)
  }

  if (!isEmpty(f.symbol)) {
    push('symbol', `Symbol: ${String(f.symbol).toUpperCase()}${f.symbolExact === true || f.symbolExact === 'true' ? ' (exact)' : ''}`)
  }

  const multi = [
    ['strategies', 'Strategy', 'Strategies'],
    ['setups', 'Setup', 'Setups'],
    ['tags', 'Tag', 'Tags'],
    ['sectors', 'Sector', 'Sectors'],
    ['brokers', 'Broker', 'Brokers']
  ]
  // Drill-down links still use the legacy single-value keys (strategy,
  // broker, sector); fold them in so a linked view never reads "All trades"
  const legacySingular = { strategies: 'strategy', brokers: 'broker', sectors: 'sector' }
  for (const [key, singular, plural] of multi) {
    const raw = isEmpty(f[key]) ? f[legacySingular[key]] : f[key]
    if (isEmpty(raw)) continue
    const values = toList(raw)
    push(key, `${values.length > 1 ? plural : singular}: ${listLabel(values)}`)
  }

  if (!isEmpty(f.side)) push('side', f.side === 'short' ? 'Short only' : 'Long only')
  if (!isEmpty(f.status)) push('status', f.status === 'open' ? 'Open trades' : 'Closed trades')
  if (!isEmpty(f.pnlType)) push('pnlType', PNL_TYPE_LABELS[f.pnlType] || `P&L: ${f.pnlType}`)
  if (!isEmpty(f.holdTime)) {
    push('holdTime', `Hold: ${f.holdTime}`)
  } else {
    push('holdTime', rangeLabel('Hold (min)', f.minHoldTime, f.maxHoldTime))
  }
  if (!isEmpty(f.hasNews)) {
    push('hasNews', f.hasNews === 'true' || f.hasNews === true ? 'With news' : 'Without news')
  }
  if (!isEmpty(f.playbook_review)) {
    push('playbook_review', f.playbook_review === 'reviewed' ? 'Playbook reviewed' : 'Playbook not reviewed')
  }

  if (!isEmpty(f.daysOfWeek)) {
    push('daysOfWeek', `Days: ${listLabel(toList(f.daysOfWeek), (d) => DAY_LABELS[d] || d, 3)}`)
  }
  if (!isEmpty(f.market_sessions)) {
    push('market_sessions', `Session: ${listLabel(toList(f.market_sessions), (s) => SESSION_LABELS[s] || s)}`)
  }
  if (!isEmpty(f.instrumentTypes)) {
    push('instrumentTypes', listLabel(toList(f.instrumentTypes), (t) => INSTRUMENT_LABELS[t] || t))
  }
  if (!isEmpty(f.optionTypes)) {
    push('optionTypes', listLabel(toList(f.optionTypes), (t) => OPTION_TYPE_LABELS[t] || t))
  }
  if (!isEmpty(f.qualityGrades)) {
    push('qualityGrades', `Grade: ${listLabel(toList(f.qualityGrades), (g) => g, 5)}`)
  }

  push('price', rangeLabel('Price', f.minPrice, f.maxPrice, true))
  push('quantity', rangeLabel('Qty', f.minQuantity, f.maxQuantity))
  push('pnl', rangeLabel('P&L', f.minPnl, f.maxPnl, true))

  if (!isEmpty(f.importId)) push('importId', 'From one import')
  if (!isEmpty(f.needs_review)) push('needs_review', 'Needs a check')
  if (f.includeArchived === true || f.includeArchived === 'true') push('includeArchived', 'Incl. archived')

  return chips
}
