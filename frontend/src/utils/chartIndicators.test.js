import { describe, it, expect } from 'vitest'
import {
  aggregateBars,
  sma,
  ema,
  vwap,
  bollinger,
  rsi,
  macd,
  createStudy,
  normalizeStudies,
  legacyIndicatorsToStudies,
  studyLabel,
  computeStudy
} from './chartIndicators'

function bar(time, open, high, low, close, volume = 100) {
  return { time, open, high, low, close, volume }
}

describe('aggregateBars', () => {
  it('returns the input untouched for 1-minute buckets', () => {
    const bars = [bar(0, 1, 2, 0.5, 1.5)]
    expect(aggregateBars(bars, 60)).toBe(bars)
  })

  it('buckets 1-minute bars into 5-minute OHLCV aligned to exchange time', () => {
    // offset -4h (EDT): 13:30 UTC is 09:30 ET
    const offset = -4 * 3600
    const start = Date.UTC(2026, 5, 15, 13, 30) / 1000
    const bars = []
    for (let i = 0; i < 7; i += 1) {
      bars.push(bar(start + i * 60, 10 + i, 11 + i, 9 + i, 10.5 + i, 10))
    }
    const out = aggregateBars(bars, 300, offset)
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({ time: start, open: 10, high: 15, low: 9, close: 14.5, volume: 50 })
    expect(out[1].time).toBe(start + 300)
    expect(out[1].open).toBe(15)
    expect(out[1].close).toBe(16.5)
    expect(out[1].volume).toBe(20)
  })

  it('aligns hourly buckets to the exchange clock hour', () => {
    const offset = -4 * 3600
    const t = Date.UTC(2026, 5, 15, 13, 45) / 1000 // 09:45 ET
    const out = aggregateBars([bar(t, 1, 1, 1, 1)], 3600, offset)
    expect(out[0].time).toBe(Date.UTC(2026, 5, 15, 13, 0) / 1000)
  })
})

describe('moving averages', () => {
  it('computes a rolling SMA with leading nulls', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4])
  })

  it('seeds the EMA with the SMA of the first period values', () => {
    const out = ema([1, 2, 3, 4], 3)
    expect(out[0]).toBeNull()
    expect(out[1]).toBeNull()
    expect(out[2]).toBeCloseTo(2)
    expect(out[3]).toBeCloseTo(4 * 0.5 + 2 * 0.5)
  })

  it('skips leading nulls when seeding', () => {
    const out = ema([null, null, 2, 4], 2)
    expect(out).toEqual([null, null, null, 3])
  })

  it('is causal: appending a bar never changes earlier values', () => {
    const base = [5, 6, 7, 6, 5, 6, 8, 9]
    const a = ema(base, 3)
    const b = ema([...base, 100], 3)
    expect(b.slice(0, base.length)).toEqual(a)
  })
})

describe('vwap', () => {
  it('weights typical price by volume and resets on session change', () => {
    const bars = [
      bar(0, 0, 12, 9, 9, 100), // typical 10
      bar(60, 0, 22, 19, 19, 300), // typical 20
      bar(86400, 0, 6, 3, 3, 50) // new day, typical 4
    ]
    const out = vwap(bars)
    expect(out[0]).toBeCloseTo(10)
    expect(out[1]).toBeCloseTo((10 * 100 + 20 * 300) / 400)
    expect(out[2]).toBeCloseTo(4)
  })

  it('falls back to the close when there is no volume', () => {
    expect(vwap([bar(0, 1, 2, 0, 1.5, 0)])).toEqual([1.5])
  })
})

describe('bollinger', () => {
  it('builds bands at mult standard deviations around the SMA', () => {
    const { upper, middle, lower } = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2)
    // population std dev of this classic set is exactly 2, mean 5
    expect(middle[7]).toBeCloseTo(5)
    expect(upper[7]).toBeCloseTo(9)
    expect(lower[7]).toBeCloseTo(1)
    expect(upper[6]).toBeNull()
  })
})

describe('rsi', () => {
  it('is 100 for a strictly rising series and 0 for a falling one', () => {
    const up = rsi([1, 2, 3, 4, 5, 6], 3)
    expect(up.slice(0, 3)).toEqual([null, null, null])
    expect(up[5]).toBe(100)
    const down = rsi([6, 5, 4, 3, 2, 1], 3)
    expect(down[5]).toBe(0)
  })

  it('uses Wilder smoothing after the seed window', () => {
    const out = rsi([10, 11, 10, 11, 12], 2)
    // seed: changes +1, -1 -> avgGain 0.5, avgLoss 0.5 -> 50
    expect(out[2]).toBeCloseTo(50)
    // +1: avgGain (0.5 + 1) / 2 = 0.75, avgLoss 0.25 -> 75
    expect(out[3]).toBeCloseTo(75)
  })
})

describe('macd', () => {
  it('derives line, signal and histogram from fast/slow EMAs', () => {
    const values = Array.from({ length: 40 }, (_, i) => 100 + Math.sin(i / 3) * 5 + i * 0.2)
    const result = macd(values, 3, 6, 4)
    const fast = ema(values, 3)
    const slow = ema(values, 6)
    expect(result.macd[4]).toBeNull()
    expect(result.macd[5]).toBeCloseTo(fast[5] - slow[5])
    // signal needs 4 macd values: first at index 8
    expect(result.signal[7]).toBeNull()
    expect(result.signal[8]).not.toBeNull()
    expect(result.histogram[10]).toBeCloseTo(result.macd[10] - result.signal[10])
  })
})

describe('study registry', () => {
  it('creates studies with clamped params and unused colors', () => {
    const a = createStudy('sma', { period: 9999 })
    expect(a.params.period).toBe(500)
    const b = createStudy('sma', {}, [a])
    expect(b.params.period).toBe(20)
    expect(b.color).not.toBe(a.color)
    expect(createStudy('nope')).toBeNull()
  })

  it('normalizes stored lists, dropping unknown and malformed entries', () => {
    const out = normalizeStudies([
      { id: 'x', type: 'rsi', params: { period: '7' }, color: '#123456' },
      { type: 'bogus' },
      null,
      { id: 'x', type: 'bb', params: { mult: 2.345 }, color: 'red' }
    ])
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ id: 'x', type: 'rsi', params: { period: 7 }, color: '#123456' })
    expect(out[1].id).not.toBe('x')
    expect(out[1].params).toEqual({ period: 20, mult: 2.35 })
    expect(out[1].color).toMatch(/^#/)
    expect(normalizeStudies('nope')).toEqual([])
  })

  it('maps legacy indicator toggles', () => {
    const studies = legacyIndicatorsToStudies({ vwap: true, ema9: false, ema20: true, volume: true })
    expect(studies.map(studyLabel)).toEqual(['VWAP', 'EMA 20', 'Volume'])
  })

  it('computes every study type without throwing', () => {
    const bars = Array.from({ length: 60 }, (_, i) => bar(i * 60, 10, 11 + (i % 3), 9, 10 + (i % 5) / 10, 100 + i))
    for (const type of ['vwap', 'sma', 'ema', 'bb', 'rsi', 'macd', 'volume']) {
      const outputs = computeStudy(createStudy(type), bars)
      for (const series of Object.values(outputs)) {
        expect(series).toHaveLength(bars.length)
      }
    }
  })
})
