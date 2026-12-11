/**
 * Chart indicator math and the study registry used by the replay / backtest
 * chart.
 *
 * Every function is pure and causal: the value at index i only depends on
 * bars 0..i, so a developing last bar can be recomputed without touching
 * earlier values. Arrays returned are aligned with the input bars and hold
 * null where a study does not have enough history yet.
 *
 * Bar times are canonical epoch seconds UTC.
 */

export const TIMEFRAMES = Object.freeze([
  { seconds: 60, label: '1m' },
  { seconds: 5 * 60, label: '5m' },
  { seconds: 15 * 60, label: '15m' },
  { seconds: 60 * 60, label: '1h' }
])

export const STUDY_COLORS = Object.freeze([
  '#0ea5e9',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#eab308',
  '#64748b',
  '#22c55e',
  '#f43f5e'
])

export const MAX_STUDIES = 12

/**
 * Bucket bars into a coarser timeframe. Buckets align to exchange-local wall
 * clock (offsetSeconds shifts UTC to exchange time), so an hourly bar covers
 * 10:00-11:00 ET regardless of the browser timezone. Returns the input
 * unchanged when no aggregation is needed.
 */
export function aggregateBars(bars, bucketSeconds, offsetSeconds = 0) {
  if (!Array.isArray(bars) || bars.length === 0) return []
  if (!bucketSeconds || bucketSeconds <= 60) return bars

  const out = []
  let current = null
  for (const bar of bars) {
    const time = Number(bar.time)
    const bucket = Math.floor((time + offsetSeconds) / bucketSeconds) * bucketSeconds - offsetSeconds
    const open = Number(bar.open)
    const high = Number(bar.high)
    const low = Number(bar.low)
    const close = Number(bar.close)
    const volume = Number(bar.volume) || 0
    if (!current || current.time !== bucket) {
      current = { time: bucket, open, high, low, close, volume }
      out.push(current)
    } else {
      current.high = Math.max(current.high, high)
      current.low = Math.min(current.low, low)
      current.close = close
      current.volume += volume
    }
  }
  return out
}

export function sma(values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period >= 1)) return out
  let sum = 0
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    if (i >= period - 1) out[i] = sum / period
  }
  return out
}

/**
 * Exponential moving average seeded with the simple average of the first
 * `period` valid values (the TradingView convention). Leading nulls in the
 * input are skipped, which lets MACD feed its own partially-null line in.
 */
export function ema(values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period >= 1)) return out
  const k = 2 / (period + 1)
  let seedSum = 0
  let seedCount = 0
  let prev = null
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (value === null || value === undefined || !Number.isFinite(value)) continue
    if (prev === null) {
      seedSum += value
      seedCount += 1
      if (seedCount === period) {
        prev = seedSum / period
        out[i] = prev
      }
      continue
    }
    prev = value * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

/**
 * Session-anchored VWAP. `sessionKey(time)` returns an identifier that
 * changes at each session boundary, where the running sums reset.
 */
export function vwap(bars, sessionKey = (time) => Math.floor(time / 86400)) {
  const out = new Array(bars.length).fill(null)
  let cumPv = 0
  let cumVol = 0
  let currentKey = null
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]
    const key = sessionKey(Number(bar.time))
    if (currentKey !== null && key !== currentKey) {
      cumPv = 0
      cumVol = 0
    }
    currentKey = key
    const close = Number(bar.close)
    const typical = (Number(bar.high) + Number(bar.low) + close) / 3
    const vol = Number(bar.volume) || 0
    cumPv += typical * vol
    cumVol += vol
    out[i] = cumVol > 0 ? cumPv / cumVol : close
  }
  return out
}

export function bollinger(values, period, mult) {
  const middle = sma(values, period)
  const upper = new Array(values.length).fill(null)
  const lower = new Array(values.length).fill(null)
  for (let i = period - 1; i < values.length; i += 1) {
    const mean = middle[i]
    if (mean === null) continue
    let variance = 0
    for (let j = i - period + 1; j <= i; j += 1) {
      variance += (values[j] - mean) ** 2
    }
    const deviation = Math.sqrt(variance / period)
    upper[i] = mean + mult * deviation
    lower[i] = mean - mult * deviation
  }
  return { upper, middle, lower }
}

/**
 * Wilder RSI: the first average gain/loss is a simple mean over `period`
 * changes, later values use Wilder smoothing.
 */
export function rsi(values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period >= 1) || values.length <= period) return out
  let gainSum = 0
  let lossSum = 0
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1]
    if (change > 0) gainSum += change
    else lossSum -= change
  }
  let avgGain = gainSum / period
  let avgLoss = lossSum / period
  const toRsi = () => {
    if (avgLoss === 0) return avgGain === 0 ? 50 : 100
    return 100 - 100 / (1 + avgGain / avgLoss)
  }
  out[period] = toRsi()
  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1]
    const gain = change > 0 ? change : 0
    const loss = change < 0 ? -change : 0
    avgGain = (avgGain * (period - 1) + gain) / period
    avgLoss = (avgLoss * (period - 1) + loss) / period
    out[i] = toRsi()
  }
  return out
}

export function macd(values, fast, slow, signal) {
  const fastEma = ema(values, fast)
  const slowEma = ema(values, slow)
  const line = values.map((_, i) =>
    fastEma[i] !== null && slowEma[i] !== null ? fastEma[i] - slowEma[i] : null
  )
  const signalLine = ema(line, signal)
  const histogram = line.map((value, i) =>
    value !== null && signalLine[i] !== null ? value - signalLine[i] : null
  )
  return { macd: line, signal: signalLine, histogram }
}

/**
 * Study registry. `pane` is 'price' (overlaid on candles), 'volume'
 * (overlay histogram at the bottom of the price pane) or 'oscillator'
 * (its own pane below the price pane).
 */
export const STUDY_TYPES = Object.freeze({
  vwap: {
    label: 'VWAP',
    pane: 'price',
    params: [],
    defaultColor: '#F0812A'
  },
  sma: {
    label: 'SMA',
    pane: 'price',
    params: [{ key: 'period', label: 'Length', min: 1, max: 500, step: 1, default: 20 }]
  },
  ema: {
    label: 'EMA',
    pane: 'price',
    params: [{ key: 'period', label: 'Length', min: 1, max: 500, step: 1, default: 9 }]
  },
  bb: {
    label: 'Bollinger Bands',
    shortLabel: 'BB',
    pane: 'price',
    params: [
      { key: 'period', label: 'Length', min: 2, max: 500, step: 1, default: 20 },
      { key: 'mult', label: 'StdDev', min: 0.5, max: 5, step: 0.1, default: 2 }
    ]
  },
  rsi: {
    label: 'RSI',
    pane: 'oscillator',
    params: [{ key: 'period', label: 'Length', min: 2, max: 200, step: 1, default: 14 }],
    defaultColor: '#8b5cf6'
  },
  macd: {
    label: 'MACD',
    pane: 'oscillator',
    params: [
      { key: 'fast', label: 'Fast', min: 1, max: 200, step: 1, default: 12 },
      { key: 'slow', label: 'Slow', min: 2, max: 400, step: 1, default: 26 },
      { key: 'signal', label: 'Signal', min: 1, max: 200, step: 1, default: 9 }
    ],
    defaultColor: '#0ea5e9'
  },
  volume: {
    label: 'Volume',
    pane: 'volume',
    params: []
  }
})

export const STUDY_TYPE_KEYS = Object.freeze(Object.keys(STUDY_TYPES))

let studyIdCounter = 0
function nextStudyId(type) {
  studyIdCounter += 1
  return `${type}-${Date.now().toString(36)}-${studyIdCounter}`
}

function clampParam(def, raw) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return def.default
  const clamped = Math.min(def.max, Math.max(def.min, num))
  return def.step >= 1 ? Math.round(clamped) : Math.round(clamped * 100) / 100
}

/**
 * Build a study with defaults filled in. `existing` is the current list, used
 * to pick an unused color.
 */
export function createStudy(type, params = {}, existing = []) {
  const def = STUDY_TYPES[type]
  if (!def) return null
  const normalizedParams = {}
  for (const param of def.params) {
    normalizedParams[param.key] = clampParam(param, params[param.key] ?? param.default)
  }
  let color = def.defaultColor
  if (!color) {
    const used = new Set(existing.map((study) => study.color))
    color = STUDY_COLORS.find((candidate) => !used.has(candidate)) || STUDY_COLORS[existing.length % STUDY_COLORS.length]
  }
  return { id: nextStudyId(type), type, params: normalizedParams, color }
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i

/**
 * Validate a study list from storage or a saved session. Unknown types and
 * malformed entries are dropped, params are clamped.
 */
export function normalizeStudies(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seenIds = new Set()
  for (const raw of list) {
    if (out.length >= MAX_STUDIES) break
    const def = STUDY_TYPES[raw?.type]
    if (!def) continue
    const study = createStudy(raw.type, raw.params || {}, out)
    if (typeof raw.id === 'string' && raw.id.length <= 64 && !seenIds.has(raw.id)) study.id = raw.id
    if (typeof raw.color === 'string' && HEX_COLOR.test(raw.color)) study.color = raw.color
    seenIds.add(study.id)
    out.push(study)
  }
  return out
}

/** Map the legacy { vwap, ema9, ema20, volume } toggles onto studies. */
export function legacyIndicatorsToStudies(indicators = {}) {
  const studies = []
  if (indicators.vwap) studies.push({ id: 'legacy-vwap', type: 'vwap', params: {}, color: '#F0812A' })
  if (indicators.ema9) studies.push({ id: 'legacy-ema9', type: 'ema', params: { period: 9 }, color: '#0ea5e9' })
  if (indicators.ema20) studies.push({ id: 'legacy-ema20', type: 'ema', params: { period: 20 }, color: '#ec4899' })
  if (indicators.volume) studies.push({ id: 'legacy-volume', type: 'volume', params: {}, color: '#64748b' })
  return studies
}

export function studyLabel(study) {
  const def = STUDY_TYPES[study?.type]
  if (!def) return ''
  const name = def.shortLabel || def.label
  const values = def.params.map((param) => study.params?.[param.key])
  return values.length > 0 ? `${name} ${values.join(' ')}` : name
}

/**
 * Compute a study's output arrays over `bars`. `context.sessionKey` anchors
 * VWAP resets.
 */
export function computeStudy(study, bars, context = {}) {
  const closes = bars.map((bar) => Number(bar.close))
  const params = study.params || {}
  switch (study.type) {
    case 'vwap':
      return { value: vwap(bars, context.sessionKey) }
    case 'sma':
      return { value: sma(closes, params.period) }
    case 'ema':
      return { value: ema(closes, params.period) }
    case 'bb':
      return bollinger(closes, params.period, params.mult)
    case 'rsi':
      return { value: rsi(closes, params.period) }
    case 'macd':
      return macd(closes, params.fast, params.slow, params.signal)
    case 'volume':
      return { value: bars.map((bar) => Number(bar.volume) || 0) }
    default:
      return {}
  }
}
