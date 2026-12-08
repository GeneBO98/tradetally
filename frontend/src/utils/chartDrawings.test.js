import { describe, it, expect } from 'vitest'
import {
  createTimeMapper,
  fibLevelPrices,
  extendRay,
  drawingGeometry,
  distanceToGeometry,
  handleAt,
  normalizeDrawings,
  pointsForType
} from './chartDrawings'

const T0 = 1781000000 // a 2026 timestamp, inside the sanity window

describe('createTimeMapper', () => {
  const bars = [{ time: T0 }, { time: T0 + 60 }, { time: T0 + 120 }]
  const mapper = createTimeMapper(bars, 60)

  it('maps bar times to integer logical indexes and back', () => {
    expect(mapper.timeToLogical(T0)).toBe(0)
    expect(mapper.timeToLogical(T0 + 120)).toBe(2)
    expect(mapper.logicalToTime(1)).toBe(T0 + 60)
  })

  it('interpolates inside a bar and extrapolates past the last bar', () => {
    expect(mapper.timeToLogical(T0 + 30)).toBeCloseTo(0.5)
    expect(mapper.timeToLogical(T0 + 300)).toBeCloseTo(5)
    expect(mapper.logicalToTime(5)).toBe(T0 + 300)
    expect(mapper.timeToLogical(T0 - 60)).toBeCloseTo(-1)
  })

  it('keeps anchors meaningful across timeframes', () => {
    // A 1-minute anchor at 10:03 lands 3/5 of the way into a 5-minute bar
    const fiveMinute = createTimeMapper([{ time: T0 }, { time: T0 + 300 }], 300)
    expect(fiveMinute.timeToLogical(T0 + 180)).toBeCloseTo(0.6)
  })

  it('collapses session gaps onto the next bar', () => {
    const gapped = createTimeMapper([{ time: T0 }, { time: T0 + 3600 }], 60)
    expect(gapped.timeToLogical(T0 + 1800)).toBe(1)
  })

  it('returns null without bars', () => {
    expect(createTimeMapper([], 60).timeToLogical(T0)).toBeNull()
  })
})

describe('fibLevelPrices', () => {
  it('puts level 1 at the swing start and 0 at the swing end', () => {
    const levels = fibLevelPrices(100, 200)
    expect(levels.find((l) => l.level === 1).price).toBe(100)
    expect(levels.find((l) => l.level === 0).price).toBe(200)
    expect(levels.find((l) => l.level === 0.5).price).toBe(150)
    expect(levels.find((l) => l.level === 0.618).price).toBeCloseTo(138.2)
  })
})

describe('geometry and hit testing', () => {
  const toX = (time) => (time - T0) / 60 * 10
  const toY = (price) => 200 - price
  const size = { width: 400, height: 300 }

  it('extends a ray to the pane edge', () => {
    expect(extendRay({ x: 0, y: 100 }, { x: 10, y: 100 }, 400, 300)).toEqual({ x: 400, y: 100 })
    const end = extendRay({ x: 0, y: 0 }, { x: 10, y: 10 }, 400, 300)
    expect(end).toEqual({ x: 300, y: 300 })
  })

  it('hits trend lines near the segment only', () => {
    const drawing = { type: 'trend', points: [{ time: T0, price: 100 }, { time: T0 + 600, price: 100 }] }
    const geometry = drawingGeometry(drawing, toX, toY, size)
    expect(distanceToGeometry(geometry, 50, 102)).toBeCloseTo(2)
    expect(distanceToGeometry(geometry, 200, 100)).toBeGreaterThan(50)
  })

  it('treats the inside of a rectangle as a hit', () => {
    const drawing = { type: 'rect', points: [{ time: T0, price: 150 }, { time: T0 + 600, price: 100 }] }
    const geometry = drawingGeometry(drawing, toX, toY, size)
    expect(distanceToGeometry(geometry, 50, 75)).toBe(0)
  })

  it('spans the full width for horizontal lines', () => {
    const geometry = drawingGeometry({ type: 'hline', points: [{ time: T0, price: 120 }] }, toX, toY, size)
    expect(distanceToGeometry(geometry, 390, 80)).toBe(0)
  })

  it('builds one segment per fib level plus the diagonal', () => {
    const drawing = { type: 'fib', points: [{ time: T0, price: 100 }, { time: T0 + 600, price: 150 }] }
    const geometry = drawingGeometry(drawing, toX, toY, size)
    expect(geometry.levels).toHaveLength(7)
    expect(geometry.segments).toHaveLength(8)
  })

  it('finds anchor handles', () => {
    const drawing = { type: 'trend', points: [{ time: T0, price: 100 }, { time: T0 + 600, price: 150 }] }
    const geometry = drawingGeometry(drawing, toX, toY, size)
    expect(handleAt(geometry, 101, 50)).toBe(1)
    expect(handleAt(geometry, 50, 50)).toBe(-1)
  })

  it('skips drawings whose anchors cannot be placed', () => {
    const drawing = { type: 'trend', points: [{ time: T0, price: 100 }, { time: T0 + 60, price: 101 }] }
    expect(drawingGeometry(drawing, () => null, toY, size)).toBeNull()
  })
})

describe('normalizeDrawings', () => {
  it('keeps valid drawings and drops malformed ones', () => {
    const out = normalizeDrawings([
      { id: 'a', type: 'trend', points: [{ time: T0, price: 1 }, { time: T0 + 60, price: '2' }], color: '#ff0000' },
      { id: 'b', type: 'trend', points: [{ time: T0, price: 1 }] },
      { id: 'c', type: 'hline', points: [{ time: 5, price: 1 }] },
      { id: 'd', type: 'circle', points: [] },
      { id: 'a', type: 'hline', points: [{ time: T0, price: 3 }], color: 'javascript:alert(1)' }
    ])
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({ id: 'a', type: 'trend', points: [{ time: T0, price: 1 }, { time: T0 + 60, price: 2 }], color: '#ff0000' })
    expect(out[1].id).not.toBe('a')
    expect(out[1].color).toMatch(/^#[0-9a-f]{6}$/i)
  })

  it('knows how many anchors each tool takes', () => {
    expect(pointsForType('hline')).toBe(1)
    expect(pointsForType('fib')).toBe(2)
    expect(pointsForType('cursor')).toBe(0)
  })
})
