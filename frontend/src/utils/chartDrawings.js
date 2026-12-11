/**
 * Chart drawing tools for the replay / backtest chart: geometry, hit testing,
 * validation and a lightweight-charts series primitive that renders them.
 *
 * A drawing stores its anchors as canonical (unshifted) epoch seconds plus
 * price. Anchors map to x through the logical bar index of whatever bars are
 * on screen, so drawings stay put across timeframe switches and can sit past
 * the last visible bar (the replay hides the future).
 */

export const DRAWING_TOOLS = Object.freeze([
  { key: 'cursor', label: 'Select', points: 0 },
  { key: 'trend', label: 'Trend', points: 2 },
  { key: 'ray', label: 'Ray', points: 2 },
  { key: 'hline', label: 'H-Line', points: 1 },
  { key: 'fib', label: 'Fib', points: 2 },
  { key: 'rect', label: 'Rect', points: 2 }
])

const POINTS_BY_TYPE = Object.freeze(
  Object.fromEntries(DRAWING_TOOLS.filter((tool) => tool.points > 0).map((tool) => [tool.key, tool.points]))
)

export const FIB_LEVELS = Object.freeze([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1])
export const DEFAULT_DRAWING_COLOR = '#0891b2'
export const MAX_DRAWINGS = 200

const HEX_COLOR = /^#[0-9a-f]{6}$/i
// Sanity window for anchor times: 2000-01-01 .. 2100-01-01
const MIN_TIME = 946684800
const MAX_TIME = 4102444800

export function pointsForType(type) {
  return POINTS_BY_TYPE[type] || 0
}

let drawingIdCounter = 0
export function newDrawingId() {
  drawingIdCounter += 1
  return `d-${Date.now().toString(36)}-${drawingIdCounter}`
}

/**
 * Fib retracement levels between two anchors. Level 1 sits at the first
 * anchor (the swing start) and level 0 at the second, matching the
 * convention most charting platforms use.
 */
export function fibLevelPrices(startPrice, endPrice) {
  return FIB_LEVELS.map((level) => ({
    level,
    price: endPrice + (startPrice - endPrice) * level
  }))
}

/**
 * Maps canonical times to fractional logical indexes over the bars on screen,
 * and back. Times past the last bar extrapolate by `spanSeconds` per bar.
 */
export function createTimeMapper(bars, spanSeconds) {
  const times = (bars || []).map((bar) => Number(bar.time))
  const n = times.length
  const span = spanSeconds > 0 ? spanSeconds : 60

  function floorIndex(time) {
    if (n === 0 || time < times[0]) return -1
    let lo = 0
    let hi = n - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (times[mid] <= time) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  function timeToLogical(time) {
    if (n === 0 || !Number.isFinite(time)) return null
    const i = floorIndex(time)
    if (i < 0) return (time - times[0]) / span
    if (i === n - 1) return i + (time - times[i]) / span
    return i + Math.min(1, (time - times[i]) / span)
  }

  function logicalToTime(logical) {
    if (n === 0 || !Number.isFinite(logical)) return null
    if (logical <= 0) return Math.round(times[0] + logical * span)
    if (logical >= n - 1) return Math.round(times[n - 1] + (logical - (n - 1)) * span)
    const i = Math.floor(logical)
    return Math.round(Math.min(times[i + 1] - 1, times[i] + (logical - i) * span))
  }

  return { timeToLogical, logicalToTime, barCount: n }
}

export function distanceToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lengthSq = dx * dx + dy * dy
  if (lengthSq === 0) return Math.hypot(px - x1, py - y1)
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lengthSq))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

/**
 * Where a ray from a through b leaves a width x height box.
 */
export function extendRay(a, b, width, height) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  if (dx === 0 && dy === 0) return { x: b.x, y: b.y }
  const candidates = []
  if (dx > 0) candidates.push((width - a.x) / dx)
  if (dx < 0) candidates.push(-a.x / dx)
  if (dy > 0) candidates.push((height - a.y) / dy)
  if (dy < 0) candidates.push(-a.y / dy)
  const positive = candidates.filter((t) => t > 0)
  const t = positive.length > 0 ? Math.max(1, Math.min(...positive)) : 1
  return { x: a.x + dx * t, y: a.y + dy * t }
}

/**
 * Pixel geometry for a drawing. `toX(time)` / `toY(price)` return null when
 * the anchor cannot be placed (no bars, price off scale).
 */
export function drawingGeometry(drawing, toX, toY, size) {
  const points = []
  for (const anchor of drawing.points || []) {
    const x = toX(anchor.time)
    const y = toY(anchor.price)
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null
    points.push({ x, y })
  }
  const geometry = { type: drawing.type, points }
  if (drawing.type === 'hline' && points.length === 1) {
    geometry.segments = [[{ x: 0, y: points[0].y }, { x: size.width, y: points[0].y }]]
  } else if (drawing.type === 'trend' && points.length === 2) {
    geometry.segments = [[points[0], points[1]]]
  } else if (drawing.type === 'ray' && points.length === 2) {
    geometry.segments = [[points[0], extendRay(points[0], points[1], size.width, size.height)]]
  } else if (drawing.type === 'rect' && points.length === 2) {
    const [a, b] = points
    const left = Math.min(a.x, b.x)
    const right = Math.max(a.x, b.x)
    const top = Math.min(a.y, b.y)
    const bottom = Math.max(a.y, b.y)
    geometry.rect = { left, right, top, bottom }
    geometry.segments = [
      [{ x: left, y: top }, { x: right, y: top }],
      [{ x: right, y: top }, { x: right, y: bottom }],
      [{ x: right, y: bottom }, { x: left, y: bottom }],
      [{ x: left, y: bottom }, { x: left, y: top }]
    ]
  } else if (drawing.type === 'fib' && points.length === 2) {
    const [startAnchor, endAnchor] = drawing.points
    const left = Math.min(points[0].x, points[1].x)
    const right = Math.max(points[0].x, points[1].x, left + 40)
    geometry.levels = fibLevelPrices(Number(startAnchor.price), Number(endAnchor.price))
      .map(({ level, price }) => ({ level, price, y: toY(price) }))
      .filter((level) => level.y !== null && Number.isFinite(level.y))
    geometry.segments = [
      [points[0], points[1]],
      ...geometry.levels.map((level) => [{ x: left, y: level.y }, { x: right, y: level.y }])
    ]
    geometry.left = left
    geometry.right = right
  } else {
    return null
  }
  return geometry
}

/** Distance in pixels from (x, y) to the drawing; 0 inside a rectangle. */
export function distanceToGeometry(geometry, x, y) {
  if (!geometry) return Infinity
  if (geometry.rect) {
    const { left, right, top, bottom } = geometry.rect
    if (x >= left && x <= right && y >= top && y <= bottom) return 0
  }
  let best = Infinity
  for (const [a, b] of geometry.segments || []) {
    best = Math.min(best, distanceToSegment(x, y, a.x, a.y, b.x, b.y))
  }
  return best
}

/** Index of the anchor handle under (x, y), or -1. */
export function handleAt(geometry, x, y, radius = 7) {
  if (!geometry) return -1
  return geometry.points.findIndex((point) => Math.hypot(point.x - x, point.y - y) <= radius)
}

/**
 * Validate a drawing list from storage or a saved session. Malformed entries
 * are dropped rather than failing the whole list.
 */
export function normalizeDrawings(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const raw of list) {
    if (out.length >= MAX_DRAWINGS) break
    const expected = pointsForType(raw?.type)
    if (!expected || !Array.isArray(raw.points) || raw.points.length !== expected) continue
    const points = []
    for (const point of raw.points) {
      const time = Number(point?.time)
      const price = Number(point?.price)
      if (!Number.isFinite(time) || time < MIN_TIME || time > MAX_TIME || !Number.isFinite(price)) break
      points.push({ time: Math.round(time), price })
    }
    if (points.length !== expected) continue
    let id = typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 64 ? raw.id : newDrawingId()
    if (seen.has(id)) id = newDrawingId()
    seen.add(id)
    out.push({
      id,
      type: raw.type,
      points,
      color: typeof raw.color === 'string' && HEX_COLOR.test(raw.color) ? raw.color : DEFAULT_DRAWING_COLOR
    })
  }
  return out
}

function withAlpha(hex, alpha) {
  const value = HEX_COLOR.test(hex) ? hex : DEFAULT_DRAWING_COLOR
  const r = parseInt(value.slice(1, 3), 16)
  const g = parseInt(value.slice(3, 5), 16)
  const b = parseInt(value.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function strokeSegment(ctx, a, b) {
  ctx.beginPath()
  ctx.moveTo(a.x, a.y)
  ctx.lineTo(b.x, b.y)
  ctx.stroke()
}

/**
 * Series primitive that renders every drawing plus the in-progress preview.
 * `getState()` is called at draw time and returns
 * { drawings, pending, selectedId, toX, toY, formatPrice, isDark }.
 */
export class DrawingsPrimitive {
  constructor(getState) {
    this._getState = getState
    this._requestUpdate = null
    const renderer = { draw: (target) => this._draw(target) }
    this._paneView = {
      zOrder: () => 'top',
      renderer: () => renderer
    }
  }

  attached({ requestUpdate }) {
    this._requestUpdate = requestUpdate
  }

  detached() {
    this._requestUpdate = null
  }

  requestUpdate() {
    if (this._requestUpdate) this._requestUpdate()
  }

  updateAllViews() {}

  paneViews() {
    return [this._paneView]
  }

  _draw(target) {
    const state = this._getState()
    if (!state) return
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const size = { width: mediaSize.width, height: mediaSize.height }
      const items = [...(state.drawings || [])]
      if (state.pending) items.push(state.pending)
      for (const drawing of items) {
        const geometry = drawingGeometry(drawing, state.toX, state.toY, size)
        if (!geometry) continue
        const selected = drawing.id === state.selectedId || drawing === state.pending
        this._drawOne(ctx, drawing, geometry, selected, state, size)
      }
    })
  }

  _drawOne(ctx, drawing, geometry, selected, state, size) {
    const color = drawing.color || DEFAULT_DRAWING_COLOR
    const textColor = state.isDark ? '#e5e7eb' : '#374151'
    ctx.save()
    ctx.lineWidth = selected ? 2 : 1.5
    ctx.strokeStyle = color
    ctx.font = '11px "IBM Plex Sans", ui-sans-serif, system-ui, sans-serif'
    ctx.textBaseline = 'bottom'

    if (geometry.type === 'rect') {
      const { left, right, top, bottom } = geometry.rect
      ctx.fillStyle = withAlpha(color, 0.12)
      ctx.fillRect(left, top, right - left, bottom - top)
      ctx.strokeRect(left, top, right - left, bottom - top)
    } else if (geometry.type === 'fib') {
      ctx.setLineDash([4, 4])
      ctx.globalAlpha = 0.6
      strokeSegment(ctx, geometry.points[0], geometry.points[1])
      ctx.setLineDash([])
      ctx.globalAlpha = 1
      const levels = [...geometry.levels].sort((a, b) => a.y - b.y)
      for (let i = 0; i < levels.length - 1; i += 1) {
        ctx.fillStyle = withAlpha(color, i % 2 === 0 ? 0.08 : 0.04)
        ctx.fillRect(geometry.left, levels[i].y, geometry.right - geometry.left, levels[i + 1].y - levels[i].y)
      }
      ctx.fillStyle = textColor
      for (const level of geometry.levels) {
        strokeSegment(ctx, { x: geometry.left, y: level.y }, { x: geometry.right, y: level.y })
        const label = `${level.level} (${state.formatPrice(level.price)})`
        ctx.fillText(label, geometry.left + 4, level.y - 2)
      }
    } else {
      for (const [a, b] of geometry.segments) strokeSegment(ctx, a, b)
      if (geometry.type === 'hline') {
        ctx.fillStyle = textColor
        ctx.fillText(state.formatPrice(drawing.points[0].price), 6, geometry.points[0].y - 3)
      }
    }

    if (selected) {
      ctx.fillStyle = state.isDark ? '#111827' : '#ffffff'
      ctx.lineWidth = 1.5
      const handles = geometry.type === 'hline'
        ? [{ x: Math.min(size.width - 12, Math.max(12, geometry.points[0].x)), y: geometry.points[0].y }]
        : geometry.points
      for (const point of handles) {
        ctx.beginPath()
        ctx.arc(point.x, point.y, 4, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()
      }
    }
    ctx.restore()
  }
}
