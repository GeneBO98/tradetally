// Price levels of a journal trade (entry, exit, stop, target) as the trade
// chart labels them, plus the layout helpers those labels need. Pure: the
// chart component turns the result into klinecharts figures.

import { calculateChartPnlMeasurement, formatSignedChartCurrency } from './chartPnlMeasurement'

const LEVEL_COLORS = Object.freeze({
  neutral: '#6b7280',
  profit: '#15803d',
  loss: '#dc2626',
  original_stop: '#ea580c',
})

function finite(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * Directional move from entry in percent: positive when the price is on the
 * profitable side of entry for this trade's side (above for a long, below for
 * a short). Price distance only, so it is not the trade's net return.
 */
export function directionalPercentFromEntry(entry_price, price, side = 'long') {
  const entry = finite(entry_price)
  const level = finite(price)
  if (entry === null || level === null || entry === 0) return null
  const direction = String(side).toLowerCase() === 'short' ? -1 : 1
  return ((level - entry) / Math.abs(entry)) * 100 * direction
}

function formatSignedPercent(value) {
  if (value === null) return ''
  const rounded = Number(value.toFixed(2))
  if (rounded > 0) return `+${rounded.toFixed(2)}%`
  if (rounded < 0) return `${rounded.toFixed(2)}%`
  return '0.00%'
}

/**
 * The stop the trade started with, from its stop history (the oldest stop
 * change's old value, as the trade management R analysis reads it), or null
 * when the stop was never moved.
 */
export function originalStopFromHistory(history) {
  let entries = history
  if (typeof entries === 'string') {
    try { entries = JSON.parse(entries) } catch { return null }
  }
  if (!Array.isArray(entries)) return null
  // Prefer dated changes, retaining input order for undated legacy history.
  const first = entries
    .filter((entry) => entry?.type === 'stop_loss' && finite(entry.old_value) > 0)
    .sort((a, b) => {
      const left = Date.parse(a.timestamp)
      const right = Date.parse(b.timestamp)
      if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0
      return Number.isFinite(right) ? left - right : -1
    })[0]
  return first ? finite(first.old_value) : null
}

/**
 * The trade's price levels, each with a short name, a colour and the pane
 * label text. Missing levels are left out. Returns [] when the chart's prices
 * are not the trade's own (an option's underlying, or another currency).
 */
export function buildTradeLevels(trade, { price_comparable = true } = {}) {
  if (!trade || !price_comparable) return []

  const side = String(trade.side || 'long').toLowerCase() === 'short' ? 'short' : 'long'
  const entry_price = finite(trade.entry_price ?? trade.entryPrice)
  const exit_price = finite(trade.exit_price ?? trade.exitPrice)
  const stop_loss = finite(trade.stop_loss ?? trade.stopLoss)
  const take_profit = finite(trade.take_profit ?? trade.takeProfit)
  // Entry and exit lines take their execution marker's colour: buys green,
  // sells red. A long enters with a buy and exits with a sell; a short is the
  // other way round.
  const buy_color = LEVEL_COLORS.profit
  const sell_color = LEVEL_COLORS.loss
  const entry_color = side === 'short' ? sell_color : buy_color
  const exit_color = side === 'short' ? buy_color : sell_color

  const levels = []
  const percent = (price) => directionalPercentFromEntry(entry_price, price, side)
  // Dollar amount if the trade closed at this level (gross, before commission
  // and fees), with the same multipliers as the chart's P&L tool. Only when
  // the trade has a quantity.
  const quantity = finite(trade.quantity)
  const dollars = (price) => {
    if (quantity === null || quantity === 0) return null
    const measurement = calculateChartPnlMeasurement({
      entry_price,
      exit_price: price,
      quantity,
      side,
      instrument_type: trade.instrumentType ?? trade.instrument_type,
      contract_size: trade.contractSize ?? trade.contract_size,
      point_value: trade.point_value ?? trade.pointValue,
    })
    return measurement ? formatSignedChartCurrency(measurement.dollar_pnl, trade.effective_currency || trade.currency || 'USD') : null
  }
  const label = (name, price) => {
    const parts = [formatSignedPercent(percent(price)), dollars(price)].filter(Boolean)
    return parts.length ? `${name} ${parts.join(' · ')}` : name
  }

  if (entry_price !== null) {
    levels.push({ id: 'entry', name: 'Entry', price: entry_price, color: entry_color, label: 'Entry' })
  }

  const original_stop = originalStopFromHistory(trade.risk_level_history)
  if (original_stop !== null && original_stop > 0 && original_stop !== stop_loss) {
    levels.push({
      id: 'original_stop',
      name: 'Original stop',
      price: original_stop,
      color: LEVEL_COLORS.original_stop,
      label: label('Original stop', original_stop),
    })
  }

  if (stop_loss !== null && stop_loss > 0) {
    levels.push({ id: 'stop', name: 'Stop', price: stop_loss, color: LEVEL_COLORS.loss, label: label('Stop', stop_loss) })
  }

  if (take_profit !== null && take_profit > 0) {
    levels.push({ id: 'target', name: 'Target', price: take_profit, color: LEVEL_COLORS.profit, label: label('Target', take_profit) })
  }

  if (exit_price !== null) {
    levels.push({ id: 'exit', name: 'Exit', price: exit_price, color: exit_color, label: label('Exit', exit_price) })
  }

  return levels
}

/**
 * Spread label centres so that no two are closer than `gap` pixels, keeping
 * them inside [gap / 2, height - gap / 2]. Labels whose own y lies outside the
 * pane are dropped (their line is not on screen either). Input order is kept;
 * each item comes back with `label_y`.
 */
export function stackLabelPositions(items, { gap = 18, height } = {}) {
  if (!Array.isArray(items) || !Number.isFinite(height) || height <= 0) return []

  const visible = items
    .filter((item) => Number.isFinite(item?.y) && item.y >= 0 && item.y <= height)
    .map((item, index) => ({ item, index, label_y: item.y }))
    .sort((left, right) => left.label_y - right.label_y || left.index - right.index)

  if (visible.length === 0) return []

  const half = gap / 2
  const top = half
  const bottom = Math.max(half, height - half)

  // Push down from the top so nothing overlaps the label above it.
  for (let i = 0; i < visible.length; i += 1) {
    const min = i === 0 ? top : visible[i - 1].label_y + gap
    visible[i].label_y = Math.max(visible[i].label_y, min)
  }

  // Then push up from the bottom so nothing falls off the pane.
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const max = i === visible.length - 1 ? bottom : visible[i + 1].label_y - gap
    visible[i].label_y = Math.min(visible[i].label_y, max)
  }

  // Too many labels for the pane: keep the first pass's order from the top.
  for (let i = 0; i < visible.length; i += 1) {
    const min = i === 0 ? top : visible[i - 1].label_y + gap
    visible[i].label_y = Math.max(visible[i].label_y, min)
  }

  return visible
    .sort((left, right) => left.index - right.index)
    .map(({ item, label_y }) => ({ ...item, label_y }))
}
