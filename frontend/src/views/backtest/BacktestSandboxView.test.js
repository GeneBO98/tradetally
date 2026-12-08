import { shallowMount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import BacktestSandboxView from './BacktestSandboxView.vue'

const { get, post, put } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn()
}))
vi.mock('@/services/api', () => ({ default: { get, post, put, delete: vi.fn() } }))

const T0 = 1796397540

function candles(count) {
  return Array.from({ length: count }, (_, i) => ({
    time: T0 + i * 60, open: 10, high: 11, low: 9, close: 10 + i / 100, volume: 100
  }))
}

function sessionPayload(extra = {}) {
  return {
    symbol: 'AAPL',
    instrument_type: 'stock',
    multiplier: 1,
    tick_size: null,
    resolution: '1min',
    session: { date: '2026-12-04', from_ts: T0, to_ts: T0 + 3600, timezone: 'America/New_York', display_offset_seconds: -18000 },
    candles: candles(30),
    warmup_candles: candles(5).map((bar) => ({ ...bar, time: bar.time - 86400 })),
    warmup_session_date: '2026-12-03',
    ...extra
  }
}

const savedSession = {
  id: '0834f62d-8469-4e5e-a5b3-47df62ff1ea6',
  symbol: 'AAPL',
  session_date: '2026-12-04',
  instrument_type: 'stock',
  total_pnl: 1,
  round_trips: 1,
  wins: 1,
  losses: 0,
  notes: null,
  created_at: '2026-12-08T00:00:00Z',
  fills: [
    { time: T0 + 60, price: 10, quantity: 1, action: 'buy' },
    { time: T0 + 120, price: 11, quantity: 1, action: 'sell' }
  ],
  chart_state: {
    version: 1,
    timeframe: 300,
    studies: [
      { id: 'sma-a', type: 'sma', params: { period: 200 }, color: '#ec4899' },
      { id: 'rsi-a', type: 'rsi', params: { period: 14 }, color: null }
    ],
    drawings: [
      { id: 'd-1', type: 'hline', points: [{ time: T0, price: 10.5 }], color: null }
    ]
  }
}

function mountView() {
  return shallowMount(BacktestSandboxView, {
    global: { stubs: { ReplayChart: true, ChartStudiesMenu: true, ReplayControls: true, ReplayStatsBar: true } }
  })
}

describe('BacktestSandboxView chart state', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    get.mockReset()
    post.mockReset()
    put.mockReset()
    get.mockImplementation(async (url) => {
      if (url === '/backtest/sessions') return { data: { sessions: [savedSession] } }
      if (url === '/backtest/quota') return { data: { unlimited: true } }
      if (url === `/backtest/sessions/${savedSession.id}`) {
        return { data: sessionPayload({ saved_session: savedSession }) }
      }
      if (url === '/backtest/session-data') return { data: sessionPayload() }
      throw new Error(`unexpected GET ${url}`)
    })
  })

  it('restores the saved timeframe, studies and drawings when reviewing', async () => {
    const wrapper = mountView()
    await flushPromises()
    await wrapper.vm.reviewSession(savedSession)
    await flushPromises()

    const chart = wrapper.findComponent({ name: 'ReplayChart' })
    expect(chart.props('timeframeSeconds')).toBe(300)
    expect(chart.props('studies').map((s) => s.type)).toEqual(['sma', 'rsi'])
    expect(chart.props('studies')[1].color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(chart.props('drawings')).toHaveLength(1)
    expect(chart.props('warmupCandles')).toHaveLength(5)
    // Restoring the layout is not an edit
    expect(wrapper.vm.chartDirty).toBe(false)

    // Annotating during review marks the chart dirty and saves via PUT
    chart.vm.$emit('update:drawings', [])
    await flushPromises()
    expect(wrapper.vm.chartDirty).toBe(true)
    put.mockResolvedValue({ data: { chart_state: { version: 1, timeframe: 300, studies: [], drawings: [] } } })
    await wrapper.vm.saveChartState()
    expect(put).toHaveBeenCalledWith(
      `/backtest/sessions/${savedSession.id}/chart-state`,
      { chart_state: expect.objectContaining({ timeframe: 300, drawings: [] }) }
    )
    expect(wrapper.vm.chartDirty).toBe(false)
    // Review edits never overwrite the user's default chart preferences
    expect(localStorage.getItem('backtestChartPreferences')).toBeNull()
    wrapper.unmount()
  })

  it('saves the chart layout with a new session and remembers studies as the default', async () => {
    const wrapper = mountView()
    await flushPromises()
    wrapper.vm.form.symbol = 'AAPL'
    wrapper.vm.form.date = '2026-12-04'
    await wrapper.vm.loadSessionData()
    await flushPromises()

    const chart = wrapper.findComponent({ name: 'ReplayChart' })
    expect(chart.props('studies').map((s) => s.type)).toEqual(['vwap', 'volume'])
    wrapper.vm.timeframe = 900
    await flushPromises()
    expect(JSON.parse(localStorage.getItem('backtestChartPreferences')).timeframe).toBe(900)

    const drawing = { id: 'd-9', type: 'hline', points: [{ time: T0, price: 10 }], color: '#0891b2' }
    chart.vm.$emit('update:drawings', [drawing])
    wrapper.vm.placeOrder('buy')
    post.mockResolvedValue({ data: { session: {} } })
    await wrapper.vm.saveSession()
    expect(post).toHaveBeenCalledWith('/backtest/sessions', expect.objectContaining({
      chart_state: expect.objectContaining({ timeframe: 900, drawings: [drawing] })
    }))
    wrapper.unmount()
  })
})
