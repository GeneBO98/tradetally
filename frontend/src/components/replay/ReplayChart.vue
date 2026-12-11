<template>
  <div class="relative w-full">
    <div
      ref="chartContainer"
      class="w-full"
      :class="drawingEnabled && drawingTool !== 'cursor' ? 'cursor-crosshair' : ''"
      :style="{ height: chartHeight + 'px' }"
    ></div>
    <div
      v-if="legendItems.length > 0"
      class="pointer-events-none absolute left-2 top-1 z-10 flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums"
    >
      <span v-for="item in legendItems" :key="item.id" class="whitespace-nowrap">
        <span class="font-medium" :style="{ color: item.color }">{{ item.label }}</span>
        <span v-if="item.value" class="ml-1 text-gray-600 dark:text-gray-300">{{ item.value }}</span>
      </span>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import * as LightweightCharts from 'lightweight-charts'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal } from '@/utils/formatters'
import {
  STUDY_TYPES,
  aggregateBars,
  computeStudy,
  legacyIndicatorsToStudies,
  studyLabel
} from '@/utils/chartIndicators'
import {
  DrawingsPrimitive,
  DEFAULT_DRAWING_COLOR,
  createTimeMapper,
  distanceToGeometry,
  drawingGeometry,
  handleAt,
  newDrawingId,
  pointsForType
} from '@/utils/chartDrawings'

/**
 * Candlestick chart driven by the replay cursor. Bars up to the cursor are
 * shown; consecutive cursor advances use series.update() (cheap), while
 * scrubs rebuild with setData() and keep the user's zoom.
 *
 * Bar and fill times arrive as epoch seconds UTC. For intraday data every
 * timestamp fed to the chart is shifted by displayOffsetSeconds so the time
 * axis reads as exchange-local wall clock (lightweight-charts renders labels
 * in UTC), independent of the browser timezone.
 *
 * Studies (indicators) come from the registry in utils/chartIndicators and
 * are recomputed over the visible bars on every render; all of them are
 * causal, so only the developing last bar changes between steps. Studies are
 * added and removed incrementally, so toggling one never resets the zoom.
 *
 * Optional extras used by the backtest sandbox:
 *  - warmupCandles: prior-session bars shown before the session (context and
 *    indicator history only; the replay cursor never enters them)
 *  - timeframeSeconds: aggregate the 1-minute bars for display
 *  - drawings / drawingTool: trend lines, rays, horizontal lines, fibs and
 *    rectangles rendered by a series primitive (v-model:drawings,
 *    v-model:drawing-tool). Passing drawings = null disables drawing.
 */

const props = defineProps({
  candles: {
    type: Array,
    required: true
  },
  warmupCandles: {
    type: Array,
    default: () => []
  },
  fills: {
    type: Array,
    default: () => []
  },
  executedFills: {
    type: Array,
    default: () => []
  },
  cursor: {
    type: Number,
    required: true
  },
  liveBar: {
    type: Object,
    default: null
  },
  trade: {
    type: Object,
    default: null
  },
  displayOffsetSeconds: {
    type: Number,
    default: 0
  },
  resolution: {
    type: String,
    default: '1min'
  },
  // Legacy toggles ({ vwap, ema9, ema20, volume }); ignored when `studies` is set
  indicators: {
    type: Object,
    default: () => ({ vwap: false, ema9: false, ema20: false, volume: false })
  },
  // Rich study list from utils/chartIndicators ({ id, type, params, color })
  studies: {
    type: Array,
    default: null
  },
  timeframeSeconds: {
    type: Number,
    default: null
  },
  // Shifts the VWAP reset point: 0 resets at exchange midnight; 6h resets a
  // futures Globex session at 18:00 ET
  sessionAnchorOffsetSeconds: {
    type: Number,
    default: 0
  },
  drawings: {
    type: Array,
    default: null
  },
  drawingTool: {
    type: String,
    default: 'cursor'
  },
  height: {
    type: Number,
    default: 480
  }
})

const emit = defineEmits(['update:drawings', 'update:drawingTool', 'selection-change'])

const RESOLUTION_SECONDS = {
  '1min': 60,
  '5min': 300,
  '15min': 900,
  '1hour': 3600,
  daily: 86400
}
const OSCILLATOR_PANE_HEIGHT = 120
const UP_VOLUME = 'rgba(16, 185, 129, 0.35)'
const DOWN_VOLUME = 'rgba(239, 68, 68, 0.35)'
const DRAG_THRESHOLD_PX = 3
const HIT_TOLERANCE_PX = 6
const INITIAL_VISIBLE_BARS = 150
const RIGHT_OFFSET_BARS = 8

const { currencySymbol } = useCurrencyFormatter()

const chartContainer = ref(null)
const legendItems = ref([])
const selectedId = ref(null)

let chart = null
let candleSeries = null
let candleMarkers = null
let drawingsPrimitive = null
// study id -> { signature, pane, series: { outputKey: seriesApi } }
const studySeries = new Map()
let renderedOscillatorLayout = ''

let displayBars = []
let studyOutputs = {}
let timeMapper = createTimeMapper([], 60)
let renderedLength = 0
let renderedLastTime = null
let renderedFillCount = -1
let renderedMarkerKey = ''

let pending = null // in-progress drawing { id, type, points, color }
let drag = null // active pointer interaction
let dragPreview = null // drawings list while a drag is in flight

const activeStudies = computed(() =>
  Array.isArray(props.studies) ? props.studies : legacyIndicatorsToStudies(props.indicators)
)
const oscillatorStudies = computed(() =>
  activeStudies.value.filter((study) => STUDY_TYPES[study.type]?.pane === 'oscillator')
)
const chartHeight = computed(() => props.height + OSCILLATOR_PANE_HEIGHT * oscillatorStudies.value.length)
const drawingEnabled = computed(() => Array.isArray(props.drawings))

const isIntraday = () => props.resolution !== 'daily'
const offset = () => (isIntraday() ? props.displayOffsetSeconds : 0)
const spanSeconds = () =>
  (isIntraday() && props.timeframeSeconds) || RESOLUTION_SECONDS[props.resolution] || 60
const isDarkMode = () => document.documentElement.classList.contains('dark')

function formatPrice(value) {
  const tickSize = Number(props.trade?.tick_size)
  if (Number.isFinite(tickSize) && tickSize > 0) {
    const precision = Math.min(8, Math.max(2, Math.ceil(-Math.log10(tickSize))))
    return Number(value).toFixed(precision)
  }
  return formatDecimal(value, { nullValue: '' })
}

function formatStudyValue(study, value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '--'
  if (study.type === 'volume') {
    if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
    return String(Math.round(value))
  }
  if (study.type === 'rsi') return value.toFixed(2)
  if (study.type === 'macd') return value.toFixed(Math.abs(value) < 1 ? 4 : 2)
  return formatPrice(value)
}

function sessionKey(time) {
  return Math.floor((time + offset() + props.sessionAnchorOffsetSeconds) / 86400)
}

function activeBarFor(cursor) {
  const canonical = props.candles[cursor]
  if (props.liveBar && canonical && props.liveBar.time === canonical.time) {
    return props.liveBar
  }
  return canonical
}

function clampCursor() {
  return Math.max(0, Math.min(props.cursor, props.candles.length - 1))
}

// Warmup bars + session bars up to the cursor (developing bar last),
// aggregated to the display timeframe.
function buildDisplayBars(cursor) {
  const session = props.candles.slice(0, cursor + 1)
  if (session.length > 0) session[session.length - 1] = activeBarFor(cursor)
  const warmup = isIntraday() && Array.isArray(props.warmupCandles) ? props.warmupCandles : []
  const source = warmup.length > 0 ? warmup.concat(session) : session
  return isIntraday() && props.timeframeSeconds ? aggregateBars(source, props.timeframeSeconds, offset()) : source
}

function computeOutputs(bars) {
  const outputs = {}
  for (const study of activeStudies.value) {
    outputs[study.id] = computeStudy(study, bars, { sessionKey })
  }
  return outputs
}

function candlePoint(bar) {
  return {
    time: Number(bar.time) + offset(),
    open: Number(bar.open),
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close)
  }
}

function studyPoint(study, outputKey, index) {
  const bar = displayBars[index]
  const time = Number(bar.time) + offset()
  const value = studyOutputs[study.id]?.[outputKey]?.[index]
  if (value === null || value === undefined || !Number.isFinite(value)) return { time }
  if (study.type === 'volume') {
    return { time, value, color: Number(bar.close) >= Number(bar.open) ? UP_VOLUME : DOWN_VOLUME }
  }
  if (study.type === 'macd' && outputKey === 'histogram') {
    return { time, value, color: value >= 0 ? UP_VOLUME : DOWN_VOLUME }
  }
  return { time, value }
}

function studySignature(study) {
  return JSON.stringify([study.type, study.params, study.color])
}

const LINE_DEFAULTS = {
  lineWidth: 1,
  priceLineVisible: false,
  lastValueVisible: false,
  crosshairMarkerVisible: false
}

function addStudySeries(study, paneIndex) {
  const series = {}
  const color = study.color
  switch (study.type) {
    case 'vwap':
    case 'sma':
    case 'ema':
      series.value = chart.addSeries(LightweightCharts.LineSeries, { ...LINE_DEFAULTS, color, lineWidth: 2 })
      break
    case 'bb':
      series.upper = chart.addSeries(LightweightCharts.LineSeries, { ...LINE_DEFAULTS, color })
      series.middle = chart.addSeries(LightweightCharts.LineSeries, {
        ...LINE_DEFAULTS,
        color,
        lineStyle: LightweightCharts.LineStyle.Dashed
      })
      series.lower = chart.addSeries(LightweightCharts.LineSeries, { ...LINE_DEFAULTS, color })
      break
    case 'volume':
      series.value = chart.addSeries(LightweightCharts.HistogramSeries, {
        priceScaleId: 'volume',
        priceFormat: { type: 'volume' },
        priceLineVisible: false,
        lastValueVisible: false
      })
      chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
      break
    case 'rsi': {
      series.value = chart.addSeries(
        LightweightCharts.LineSeries,
        {
          ...LINE_DEFAULTS,
          color,
          lastValueVisible: true,
          priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
          autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } })
        },
        paneIndex
      )
      chart.priceScale('right', paneIndex).applyOptions({ scaleMargins: { top: 0.08, bottom: 0.08 } })
      for (const level of [70, 30]) {
        series.value.createPriceLine({
          price: level,
          color: '#9ca3af',
          lineWidth: 1,
          lineStyle: LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: false
        })
      }
      break
    }
    case 'macd':
      series.histogram = chart.addSeries(
        LightweightCharts.HistogramSeries,
        { priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } },
        paneIndex
      )
      series.macd = chart.addSeries(
        LightweightCharts.LineSeries,
        { ...LINE_DEFAULTS, color, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } },
        paneIndex
      )
      series.signal = chart.addSeries(
        LightweightCharts.LineSeries,
        { ...LINE_DEFAULTS, color: '#f97316', priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } },
        paneIndex
      )
      break
    default:
      return null
  }
  return series
}

function removeStudyEntry(entry) {
  for (const api of Object.values(entry.series)) {
    try {
      chart.removeSeries(api)
    } catch {
      // pane already removed it
    }
  }
}

/**
 * Reconcile chart series with the study list. Returns the ids of studies
 * that were (re)created and need their data set.
 */
function syncStudies() {
  const desired = activeStudies.value.filter((study) => STUDY_TYPES[study.type])
  const desiredById = new Map(desired.map((study) => [study.id, study]))
  const oscillators = desired.filter((study) => STUDY_TYPES[study.type].pane === 'oscillator')
  const oscillatorLayout = oscillators.map((study) => `${study.id}:${studySignature(study)}`).join('|')

  // Oscillator panes are positional, so any change to that set rebuilds them
  if (oscillatorLayout !== renderedOscillatorLayout) {
    for (const [id, entry] of studySeries) {
      if (entry.pane === 'oscillator') {
        removeStudyEntry(entry)
        studySeries.delete(id)
      }
    }
    while (chart.panes().length > 1) {
      chart.removePane(chart.panes().length - 1)
    }
    renderedOscillatorLayout = oscillatorLayout
  }

  for (const [id, entry] of studySeries) {
    const study = desiredById.get(id)
    if (!study || entry.signature !== studySignature(study)) {
      removeStudyEntry(entry)
      studySeries.delete(id)
    }
  }

  const added = []
  for (const study of desired) {
    if (studySeries.has(study.id)) continue
    const pane = STUDY_TYPES[study.type].pane
    const paneIndex = pane === 'oscillator' ? oscillators.indexOf(study) + 1 : 0
    const series = addStudySeries(study, paneIndex)
    if (!series) continue
    studySeries.set(study.id, { signature: studySignature(study), pane, series })
    added.push(study.id)
  }

  const panes = chart.panes()
  if (panes.length > 1) {
    panes[0].setStretchFactor(props.height)
    for (let i = 1; i < panes.length; i += 1) panes[i].setStretchFactor(OSCILLATOR_PANE_HEIGHT)
  }
  return added
}

function setStudyData(study) {
  const entry = studySeries.get(study.id)
  if (!entry) return
  for (const [outputKey, api] of Object.entries(entry.series)) {
    api.setData(displayBars.map((_, i) => studyPoint(study, outputKey, i)))
  }
}

function updateStudyPoint(study, index) {
  const entry = studySeries.get(study.id)
  if (!entry) return
  for (const [outputKey, api] of Object.entries(entry.series)) {
    api.update(studyPoint(study, outputKey, index))
  }
}

/**
 * Keep the user's zoom across a data reset. When the newest bar would land
 * outside the old window (scrub, timeframe switch), slide the window so the
 * newest bar sits at the right edge with the same number of bars visible.
 */
function withPreservedRange(fn, { follow = false } = {}) {
  const timeScale = chart.timeScale()
  const before = renderedLength > 0 ? timeScale.getVisibleLogicalRange() : null
  fn()
  const last = displayBars.length - 1
  if (!before) {
    if (displayBars.length > INITIAL_VISIBLE_BARS + 30) {
      timeScale.setVisibleLogicalRange({ from: last - INITIAL_VISIBLE_BARS, to: last + RIGHT_OFFSET_BARS })
    } else {
      timeScale.fitContent()
    }
    return
  }
  const width = before.to - before.from
  if (follow || last < before.from || last > before.to) {
    // Never open a window wider than the data (e.g. 150 bars wide on a 1h
    // view with 25 bars) - that would leave most of the pane empty
    const from = Math.max(-1, last + RIGHT_OFFSET_BARS - width)
    timeScale.setVisibleLogicalRange({ from, to: last + RIGHT_OFFSET_BARS })
  } else {
    timeScale.setVisibleLogicalRange(before)
  }
}

function setAllData() {
  candleSeries.setData(displayBars.map(candlePoint))
  for (const study of activeStudies.value) setStudyData(study)
}

function render({ force = false, follow = false } = {}) {
  if (!chart || !candleSeries || props.candles.length === 0) return
  const cursor = clampCursor()
  displayBars = buildDisplayBars(cursor)
  timeMapper = createTimeMapper(displayBars, spanSeconds())
  studyOutputs = computeOutputs(displayBars)
  const n = displayBars.length

  const canIncrement =
    !force &&
    renderedLength > 0 &&
    n >= renderedLength &&
    n - renderedLength <= 60 &&
    displayBars[renderedLength - 1].time === renderedLastTime

  if (canIncrement) {
    const range = chart.timeScale().getVisibleLogicalRange()
    const wasAtEdge = range && range.to >= renderedLength - 1
    for (let i = renderedLength - 1; i < n; i += 1) {
      candleSeries.update(candlePoint(displayBars[i]))
      for (const study of activeStudies.value) updateStudyPoint(study, i)
    }
    // Follow the newest bar only when the user is watching the live edge;
    // panning back to study earlier price action is left alone
    if (n > renderedLength && wasAtEdge) {
      chart.timeScale().scrollToRealTime()
    }
  } else {
    withPreservedRange(setAllData, { follow })
  }
  renderedLength = n
  renderedLastTime = n > 0 ? displayBars[n - 1].time : null

  const markerKey = `${props.timeframeSeconds}|${props.executedFills.length}`
  if (force || markerKey !== renderedMarkerKey || props.executedFills.length !== renderedFillCount) {
    candleMarkers?.setMarkers(buildMarkers())
    renderedFillCount = props.executedFills.length
    renderedMarkerKey = markerKey
  }
  updateLegend(null)
  drawingsPrimitive?.requestUpdate()
}

function displayIndexForTime(time) {
  let lo = 0
  let hi = displayBars.length - 1
  if (hi < 0 || time < displayBars[0].time) return -1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (displayBars[mid].time <= time) lo = mid
    else hi = mid - 1
  }
  return lo
}

function buildMarkers() {
  if (displayBars.length === 0) return []
  return props.executedFills
    .map((fill) => {
      const index = Math.max(0, displayIndexForTime(Number(fill.time)))
      return {
        time: Number(displayBars[index].time) + offset(),
        position: fill.action === 'buy' ? 'belowBar' : 'aboveBar',
        color: fill.action === 'buy' ? '#15803d' : '#ef4444',
        shape: fill.action === 'buy' ? 'arrowUp' : 'arrowDown',
        text: `${fill.action === 'buy' ? 'BUY' : 'SELL'} ${fill.quantity} @ ${currencySymbol.value}${formatPrice(fill.price)}`,
        size: 2
      }
    })
    .sort((a, b) => a.time - b.time)
}

function updateLegend(hoverIndex) {
  const index = hoverIndex !== null && hoverIndex >= 0 && hoverIndex < displayBars.length
    ? hoverIndex
    : displayBars.length - 1
  legendItems.value = activeStudies.value.map((study) => {
    const outputs = studyOutputs[study.id] || {}
    let value = ''
    if (index >= 0) {
      const keys = study.type === 'bb'
        ? ['upper', 'middle', 'lower']
        : study.type === 'macd'
          ? ['macd', 'signal', 'histogram']
          : ['value']
      value = keys.map((key) => formatStudyValue(study, outputs[key]?.[index])).join(' / ')
    }
    return { id: study.id, label: studyLabel(study), color: study.type === 'volume' ? '#64748b' : study.color, value }
  })
}

function handleCrosshairMove(param) {
  if (param?.logical === undefined || param.logical === null) {
    updateLegend(null)
    return
  }
  updateLegend(Math.round(param.logical))
}

// --- Drawing support -------------------------------------------------------

// lightweight-charts only maps integer logical indexes (fractions come back
// as 0), so interpolate between the two neighbouring bar slots
function toX(time) {
  const logical = timeMapper.timeToLogical(Number(time))
  if (logical === null || !chart) return null
  const timeScale = chart.timeScale()
  const base = Math.floor(logical)
  const x0 = timeScale.logicalToCoordinate(base)
  if (x0 === null) return null
  const fraction = logical - base
  if (fraction === 0) return x0
  const x1 = timeScale.logicalToCoordinate(base + 1)
  return x1 === null ? x0 : x0 + (x1 - x0) * fraction
}

function toY(price) {
  return candleSeries ? candleSeries.priceToCoordinate(Number(price)) : null
}

function drawingState() {
  if (!drawingEnabled.value) return null
  return {
    drawings: dragPreview || props.drawings,
    pending,
    selectedId: selectedId.value,
    toX,
    toY,
    formatPrice,
    isDark: isDarkMode()
  }
}

function paneSize() {
  return chart ? chart.paneSize(0) : { width: 0, height: 0 }
}

function localPoint(event) {
  const rect = chartContainer.value.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function inMainPane(point) {
  const size = paneSize()
  return point.x >= 0 && point.y >= 0 && point.x <= size.width && point.y <= size.height
}

function logicalAt(x) {
  const logical = chart.timeScale().coordinateToLogical(x)
  return logical === null ? null : Math.round(logical)
}

// Anchor at a pixel: time snaps to the nearest bar slot, price is exact
function anchorAt(point) {
  const logical = logicalAt(point.x)
  const price = candleSeries.coordinateToPrice(point.y)
  const time = logical === null ? null : timeMapper.logicalToTime(logical)
  if (time === null || price === null || !Number.isFinite(price)) return null
  return { time, price: Number(price) }
}

function hitTest(point) {
  const size = paneSize()
  const list = props.drawings || []
  let best = null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const geometry = drawingGeometry(list[i], toX, toY, size)
    if (!geometry) continue
    const handle = list[i].id === selectedId.value ? handleAt(geometry, point.x, point.y) : -1
    const distance = handle >= 0 ? 0 : distanceToGeometry(geometry, point.x, point.y)
    if (distance <= HIT_TOLERANCE_PX && (!best || distance < best.distance)) {
      best = { drawing: list[i], handle, distance }
    }
  }
  return best
}

function setSelected(id) {
  if (selectedId.value === id) return
  selectedId.value = id
  emit('selection-change', id)
  drawingsPrimitive?.requestUpdate()
}

function commitDrawings(list) {
  emit('update:drawings', list)
}

function finishPending(anchor) {
  if (!pending) return
  const points = [pending.points[0], anchor]
  const degenerate = points[0].time === points[1].time && points[0].price === points[1].price
  const type = pending.type
  pending = null
  if (!degenerate) {
    const drawing = { id: newDrawingId(), type, points, color: DEFAULT_DRAWING_COLOR }
    commitDrawings([...(props.drawings || []), drawing])
    setSelected(drawing.id)
  }
  emit('update:drawingTool', 'cursor')
  drawingsPrimitive?.requestUpdate()
}

function cancelPending() {
  if (!pending) return false
  pending = null
  drawingsPrimitive?.requestUpdate()
  return true
}

function consume(event) {
  event.preventDefault()
  event.stopPropagation()
}

function handleMouseDown(event) {
  if (event.button !== 0 || !drawingEnabled.value || !chart || !candleSeries) return
  const point = localPoint(event)
  if (!inMainPane(point)) return

  const tool = props.drawingTool
  if (tool && tool !== 'cursor' && pointsForType(tool) > 0) {
    consume(event)
    const anchor = anchorAt(point)
    if (!anchor) return
    if (pending) {
      finishPending(anchor)
      return
    }
    if (pointsForType(tool) === 1) {
      const drawing = { id: newDrawingId(), type: tool, points: [anchor], color: DEFAULT_DRAWING_COLOR }
      commitDrawings([...(props.drawings || []), drawing])
      setSelected(drawing.id)
      emit('update:drawingTool', 'cursor')
      return
    }
    pending = { id: '__pending', type: tool, points: [anchor, anchor], color: DEFAULT_DRAWING_COLOR }
    startDrag({ kind: 'create', origin: point, moved: false })
    drawingsPrimitive?.requestUpdate()
    return
  }

  const hit = hitTest(point)
  if (!hit) {
    setSelected(null)
    return
  }
  consume(event)
  setSelected(hit.drawing.id)
  startDrag({
    kind: hit.handle >= 0 ? 'handle' : 'move',
    id: hit.drawing.id,
    handle: hit.handle,
    origin: point,
    originLogical: chart.timeScale().coordinateToLogical(point.x),
    originPrice: candleSeries.coordinateToPrice(point.y),
    originalPoints: hit.drawing.points.map((p) => ({ ...p })),
    moved: false
  })
}

function startDrag(state) {
  drag = state
  chart.applyOptions({ handleScroll: false, handleScale: false })
  window.addEventListener('mousemove', handleDragMove)
  window.addEventListener('mouseup', handleDragEnd)
}

function stopDrag() {
  drag = null
  dragPreview = null
  window.removeEventListener('mousemove', handleDragMove)
  window.removeEventListener('mouseup', handleDragEnd)
  if (chart) chart.applyOptions({ handleScroll: true, handleScale: true })
}

function movedDrawingPoints(point) {
  const logical = chart.timeScale().coordinateToLogical(point.x)
  const price = candleSeries.coordinateToPrice(point.y)
  if (logical === null || price === null || drag.originLogical === null || drag.originPrice === null) return null
  const deltaLogical = Math.round(logical - drag.originLogical)
  const deltaPrice = price - drag.originPrice
  return drag.originalPoints.map((p) => {
    const base = timeMapper.timeToLogical(p.time)
    const time = base === null ? p.time : timeMapper.logicalToTime(base + deltaLogical)
    return { time, price: p.price + deltaPrice }
  })
}

function handleDragMove(event) {
  if (!drag || !chart) return
  const point = localPoint(event)
  if (Math.hypot(point.x - drag.origin.x, point.y - drag.origin.y) > DRAG_THRESHOLD_PX) drag.moved = true

  if (drag.kind === 'create') {
    const anchor = anchorAt(point)
    if (anchor && pending) pending.points = [pending.points[0], anchor]
  } else if (drag.moved) {
    let points = null
    if (drag.kind === 'handle') {
      const anchor = anchorAt(point)
      if (anchor) {
        points = drag.originalPoints.map((p, i) => (i === drag.handle ? anchor : p))
      }
    } else {
      points = movedDrawingPoints(point)
    }
    if (points) {
      dragPreview = (props.drawings || []).map((d) => (d.id === drag.id ? { ...d, points } : d))
    }
  }
  drawingsPrimitive?.requestUpdate()
}

function handleDragEnd() {
  if (!drag) return
  if (drag.kind === 'create') {
    // A drag places both anchors; a plain click leaves the drawing waiting
    // for its second click
    if (drag.moved && pending) finishPending(pending.points[1])
    stopDrag()
    return
  }
  const preview = dragPreview
  stopDrag()
  if (preview) commitDrawings(preview)
  drawingsPrimitive?.requestUpdate()
}

// Live preview of the second anchor between the two clicks
function handleHoverMove(event) {
  if (!pending || drag || !chart) return
  const anchor = anchorAt(localPoint(event))
  if (anchor) {
    pending.points = [pending.points[0], anchor]
    drawingsPrimitive?.requestUpdate()
  }
}

function deleteSelected() {
  if (!selectedId.value || !drawingEnabled.value) return false
  commitDrawings(props.drawings.filter((d) => d.id !== selectedId.value))
  setSelected(null)
  return true
}

function handleKeydown(event) {
  if (!drawingEnabled.value) return
  const target = event.target
  if (target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)) return
  if (event.key === 'Escape') {
    if (cancelPending()) return
    if (props.drawingTool !== 'cursor') {
      emit('update:drawingTool', 'cursor')
      return
    }
    setSelected(null)
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId.value) {
    event.preventDefault()
    deleteSelected()
  }
}

// --- Chart lifecycle -------------------------------------------------------

function addTradePriceLines() {
  // Only draw stop/target lines when they sit near the data - a level far
  // outside the bar range (mismatched fill/data spaces) would squash the
  // price scale and mislead
  const lows = props.candles.map((bar) => Number(bar.low))
  const highs = props.candles.map((bar) => Number(bar.high))
  const dataMin = Math.min(...lows)
  const dataMax = Math.max(...highs)
  const nearData = (price) => price >= dataMin * 0.7 && price <= dataMax * 1.3
  const lines = [
    { key: 'stop_loss', color: '#ca8a04', title: 'Stop' },
    { key: 'take_profit', color: '#15803d', title: 'Target' }
  ]
  if (props.trade?.instrument_type === 'option') {
    lines.push({ key: 'strike_price', color: '#F0812A', title: 'Strike' })
  }
  for (const line of lines) {
    const value = props.trade?.[line.key]
    if (value === null || value === undefined || !nearData(Number(value))) continue
    candleSeries.createPriceLine({
      price: Number(value),
      color: line.color,
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      axisLabelVisible: true,
      title: line.title
    })
  }
}

function createChart({ preserveRange = false } = {}) {
  if (!chartContainer.value) return
  const savedRange = preserveRange && chart ? chart.timeScale().getVisibleLogicalRange() : null
  destroyChart()
  if (props.candles.length === 0) return

  const isDark = isDarkMode()
  chart = LightweightCharts.createChart(chartContainer.value, {
    autoSize: true,
    layout: {
      background: { type: 'solid', color: 'transparent' },
      textColor: isDark ? '#e5e7eb' : '#111827',
      panes: {
        separatorColor: isDark ? '#4b5563' : '#d1d5db'
      }
    },
    grid: {
      vertLines: { color: isDark ? '#374151' : '#e5e7eb' },
      horzLines: { color: isDark ? '#374151' : '#e5e7eb' }
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal
    },
    timeScale: {
      borderColor: isDark ? '#4b5563' : '#d1d5db',
      timeVisible: isIntraday(),
      secondsVisible: false,
      rightOffset: RIGHT_OFFSET_BARS
    },
    rightPriceScale: {
      borderColor: isDark ? '#4b5563' : '#d1d5db'
    }
  })

  // Futures ticks (0.25, 0.1, 1/32...) drive the price-scale increments
  const tickSize = Number(props.trade?.tick_size)
  const seriesOptions = {
    upColor: '#15803d',
    downColor: '#ef4444',
    borderUpColor: '#15803d',
    borderDownColor: '#ef4444',
    wickUpColor: '#15803d',
    wickDownColor: '#ef4444'
  }
  if (Number.isFinite(tickSize) && tickSize > 0) {
    seriesOptions.priceFormat = {
      type: 'price',
      minMove: tickSize,
      precision: Math.min(8, Math.max(2, Math.ceil(-Math.log10(tickSize))))
    }
  }
  candleSeries = chart.addSeries(LightweightCharts.CandlestickSeries, seriesOptions)
  // Held rather than recreated: playback re-sets markers as fills come into view.
  candleMarkers = LightweightCharts.createSeriesMarkers(candleSeries)
  drawingsPrimitive = new DrawingsPrimitive(drawingState)
  candleSeries.attachPrimitive(drawingsPrimitive)
  addTradePriceLines()

  syncStudies()
  chart.subscribeCrosshairMove(handleCrosshairMove)

  renderedLength = 0
  renderedLastTime = null
  renderedFillCount = -1
  renderedMarkerKey = ''
  render({ force: true })
  if (savedRange) chart.timeScale().setVisibleLogicalRange(savedRange)
}

function destroyChart() {
  if (drag) stopDrag()
  if (chart) {
    try {
      chart.unsubscribeCrosshairMove(handleCrosshairMove)
      chart.remove()
    } catch {
      // already disposed
    }
  }
  chart = null
  candleSeries = null
  candleMarkers = null
  drawingsPrimitive = null
  studySeries.clear()
  renderedOscillatorLayout = ''
  renderedLength = 0
}

function handleStudiesChange() {
  if (!chart) return
  syncStudies()
  // New studies need full data; existing series keep theirs but a full,
  // range-preserving reset is simplest and cheap at these sizes
  render({ force: true })
}

watch(() => props.cursor, () => render())
watch(() => props.liveBar, () => render())
watch(() => props.executedFills.length, () => render())
watch(() => [props.candles, props.warmupCandles], () => {
  pending = null
  setSelected(null)
  createChart()
})
watch(() => props.timeframeSeconds, () => render({ force: true, follow: true }))
watch(
  () => activeStudies.value.map((study) => `${study.id}:${studySignature(study)}`).join('|'),
  () => handleStudiesChange()
)
watch(() => props.drawings, () => {
  if (selectedId.value && !(props.drawings || []).some((d) => d.id === selectedId.value)) {
    setSelected(null)
  }
  drawingsPrimitive?.requestUpdate()
})
watch(() => props.drawingTool, (tool) => {
  if (tool === 'cursor' || !tool) cancelPending()
  else if (pending && pending.type !== tool) cancelPending()
})

// Recreate on theme change so grid/text colors follow
let themeObserver = null
let lastIsDark = false

onMounted(() => {
  lastIsDark = isDarkMode()
  createChart()
  chartContainer.value?.addEventListener('mousedown', handleMouseDown, true)
  chartContainer.value?.addEventListener('mousemove', handleHoverMove)
  window.addEventListener('keydown', handleKeydown)
  if (typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      const nextIsDark = isDarkMode()
      if (nextIsDark !== lastIsDark) {
        lastIsDark = nextIsDark
        createChart({ preserveRange: true })
      }
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  }
})

onUnmounted(() => {
  if (themeObserver) {
    themeObserver.disconnect()
    themeObserver = null
  }
  chartContainer.value?.removeEventListener('mousedown', handleMouseDown, true)
  chartContainer.value?.removeEventListener('mousemove', handleHoverMove)
  window.removeEventListener('keydown', handleKeydown)
  destroyChart()
})

defineExpose({ deleteSelected })
</script>
