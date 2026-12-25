/**
 * Re-discount a DCF projection at any rate.
 *
 * The backend returns the undiscounted yearly amounts and the final share price
 * for each scenario. Neither depends on the discount rate, so the chart can try
 * other rates without another request. At the projection's own rate the total
 * equals the scenario's fair value.
 *
 * @param {object} projection - `projection_low|medium|high` from the calculate endpoint
 * @param {number} rate - Discount rate as a decimal (0.10 = 10%)
 */
export function discountProjection(projection, rate) {
  const years = projection.years.map(({ year, cash_flow }) => ({
    year,
    cash_flow,
    present_value: cash_flow / Math.pow(1 + rate, year)
  }))
  const cash_flow_value = years.reduce((sum, item) => sum + item.present_value, 0)
  const terminal_value = projection.terminal_price / Math.pow(1 + rate, years.length)

  return {
    years,
    cash_flow_value,
    terminal_value,
    total: cash_flow_value + terminal_value
  }
}

/** What the yearly amounts are, based on the multiples the user filled in. */
export function describeCashFlow(methods = []) {
  if (methods.includes('pe') && methods.includes('pfcf')) return 'Average of earnings and free cash flow'
  return methods.includes('pfcf') ? 'Free cash flow' : 'Earnings'
}

export const DCF_SCENARIOS = [
  { key: 'low', label: 'Bear' },
  { key: 'medium', label: 'Base' },
  { key: 'high', label: 'Bull' }
]

/** The chosen scenario if it has a projection, otherwise Base, otherwise any that does. */
export function resolveScenario(results, key) {
  return [key, 'medium', 'low', 'high'].find(item => results[`projection_${item}`]) ?? null
}

/**
 * Fair value if only the growth rate changed. The final share price is a
 * multiple of the last year's amount, so it grows at the same rate.
 */
export function fairValueAtGrowth(projection, growth) {
  const { base_cash_flow, discount_rate, growth_rate, terminal_price } = projection
  const count = projection.years.length
  const ratio = (1 + growth) / (1 + discount_rate)
  let total = terminal_price / Math.pow(1 + growth_rate, count) * Math.pow(ratio, count)
  for (let year = 1; year <= count; year++) total += base_cash_flow * Math.pow(ratio, year)
  return total
}

/**
 * Growth rate at which the fair value equals the price, i.e. what the price
 * needs. Fair value only rises with growth, so bisection finds the one answer.
 * Returns null when there is no usable price or the answer is above 1,000%.
 */
export function impliedGrowth(projection, price) {
  if (!(price > 0) || !(projection.growth_rate > -1)) return null
  let low = -1
  let high = 10
  if (!(fairValueAtGrowth(projection, high) >= price)) return null
  for (let i = 0; i < 60; i++) {
    const middle = (low + high) / 2
    if (fairValueAtGrowth(projection, middle) < price) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/** Chart.js tick callback: no needless decimals, compact from 10,000. */
export function moneyAxisTick(money) {
  return (value, _index, ticks) => {
    if (ticks.some(tick => Math.abs(tick.value) >= 10000)) {
      const digits = ticks.every(tick => tick.value % 1000 === 0) ? 0 : 1
      return money(value, { compact: true, minimumFractionDigits: digits, maximumFractionDigits: digits })
    }
    const digits = ticks.every(tick => Number.isInteger(tick.value)) ? 0 : 2
    return money(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
  }
}
