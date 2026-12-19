import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import KLineTradeChart from './KLineTradeChart.vue'
import contracts from '../../../../tests/fixtures/trading-calculation-contracts.json'

const { registeredOverlays } = vi.hoisted(() => ({ registeredOverlays: new Map() }))

const chartMock = {
  setSymbol: vi.fn(),
  setPeriod: vi.fn(),
  setDataLoader: vi.fn(),
  createIndicator: vi.fn(),
  removeIndicator: vi.fn(),
  createOverlay: vi.fn(),
  removeOverlay: vi.fn(),
  getOverlays: vi.fn(),
  setStyles: vi.fn(),
  setBarSpace: vi.fn(),
  setOffsetRightDistance: vi.fn(),
  scrollToRealTime: vi.fn(),
  scrollToTimestamp: vi.fn(),
  scrollByDistance: vi.fn(),
  resize: vi.fn(),
}

vi.mock('klinecharts', () => ({
  init: vi.fn(() => chartMock),
  dispose: vi.fn(),
  registerOverlay: vi.fn((template) => registeredOverlays.set(template.name, template)),
}))

class ResizeObserverMock {
  observe = vi.fn()
  disconnect = vi.fn()
}

const chartData = {
  interval: 'daily',
  source: 'alphavantage',
  candles: [
    { time: 1_700_000_000, open: 100, high: 105, low: 99, close: 104, volume: 1000 },
    { time: 1_700_086_400, open: 104, high: 108, low: 103, close: 107, volume: 1200 },
  ],
  trade: {
    id: 'trade-1',
    symbol: 'WDC',
    side: 'long',
    quantity: 25,
    entryTime: '2023-11-14T22:13:20.000Z',
    exitTime: '2023-11-15T22:13:20.000Z',
    entryPrice: 101,
    exitPrice: 107,
    executions: null,
  },
}

describe('KLineTradeChart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    chartMock.createIndicator.mockImplementation((value) => (
      typeof value === 'string' ? `${value}-id` : `${value.name}-id`
    ))
    chartMock.createOverlay.mockImplementation((value) => `${value.name}-id`)
    chartMock.getOverlays.mockReturnValue([])
    global.ResizeObserver = ResizeObserverMock
    global.requestAnimationFrame = (callback) => {
      callback()
      return 1
    }
    localStorage.clear()
  })

  it.each(contracts.chart_currency_cases)('allows trade overlays only with compatible currencies: $id', async (fixture) => {
    const price_currency = fixture.expected.price_currency || fixture.expected.effective_currency
    const compatible = fixture.expected.candles_currency === price_currency
    if (!compatible) {
      localStorage.setItem(`trade_chart_drawings:${fixture.chart_data.trade.id}`, JSON.stringify([{
        name: 'tradePnlMeasurement',
        points: [{ timestamp: 1788264000000, value: 80 }, { timestamp: 1788264060000, value: 90 }],
      }]))
    }
    const wrapper = mount(KLineTradeChart, {
      props: {
        currencyCode: fixture.expected.candles_currency,
        chartData: {
          ...fixture.chart_data,
          candles_currency: fixture.expected.candles_currency,
          candles: fixture.chart_data.candles.map(bar => ({ ...bar, close: fixture.expected.close })),
          trade: { ...fixture.chart_data.trade, entryPrice: fixture.expected.native_entry_price ?? fixture.expected.entry_price, effective_currency: price_currency, side: 'long', stop_loss: 70, take_profit: 120 },
        },
      },
    })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    const pnl_button = wrapper.findAll('button').find(button => button.text() === 'P&L')
    expect(pnl_button.element.disabled).toBe(!compatible)
    const markers = chartMock.createOverlay.mock.calls.map(([overlay]) => overlay)
      .filter(overlay => overlay.groupId === 'trade-executions')
    if (!compatible) {
      expect(markers).toEqual([])
      expect(chartMock.createOverlay.mock.calls.some(([overlay]) => (
        overlay.name === 'tradePnlMeasurement' || overlay.groupId === 'trade-planned-position'
      ))).toBe(false)
    } else {
      expect(chartMock.createOverlay.mock.calls.length).toBeGreaterThan(0)
    }
    wrapper.unmount()
  })

  it('loads API candles into KLineChart and adds trade context', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: { chartData, timezone: 'Europe/Rome' },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const loader = chartMock.setDataLoader.mock.calls[0][0]
    const callback = vi.fn()
    loader.getBars({ type: 'init', callback })

    expect(callback).toHaveBeenCalledWith([
      expect.objectContaining({ timestamp: 1_700_000_000_000, close: 104, turnover: 104_000 }),
      expect.objectContaining({ timestamp: 1_700_086_400_000, close: 107, turnover: 128_400 }),
    ], false)
    expect(chartMock.setSymbol).toHaveBeenCalledWith({
      ticker: 'WDC',
      pricePrecision: 2,
      volumePrecision: 0,
    })
    expect(chartMock.createIndicator).not.toHaveBeenCalled()
    expect(wrapper.get('button[title="Toggle 20 and 50 period moving averages"]')
      .attributes('aria-pressed')).toBe('false')
    expect(chartMock.createOverlay).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'tradeExecutionMarker', groupId: 'trade-executions', lock: true })
    )
    const tradeMarkers = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .filter((overlay) => overlay.groupId === 'trade-executions')
    expect(tradeMarkers[0]).toMatchObject({
      points: [{ timestamp: 1_700_000_000_000, value: 99 }],
      extendData: expect.objectContaining({
        label: 'ENTRY @ 101.00',
        price: 101,
        price_mismatch: false,
      }),
    })
    expect(chartMock.scrollToTimestamp).toHaveBeenCalledWith(1_700_000_000_000)
    expect(chartMock.scrollByDistance).toHaveBeenCalledWith(expect.any(Number))
    expect(chartMock.scrollByDistance.mock.calls[0][0]).toBeLessThan(0)

    wrapper.unmount()
  })

  it('adds moving averages only when the user enables them', async () => {
    const wrapper = mount(KLineTradeChart, { props: { chartData } })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    await wrapper.get('button[title="Toggle 20 and 50 period moving averages"]').trigger('click')

    expect(chartMock.createIndicator).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'MA', paneId: 'candle_pane', calcParams: [20, 50] }),
      true
    )

    wrapper.unmount()
  })

  it('starts editable support and resistance drawing mode', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: { chartData },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    await wrapper.get('button[title="Draw an editable support or resistance level"]').trigger('click')

    expect(chartMock.createOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'horizontalStraightLine',
        groupId: 'trade-user-drawings',
        mode: 'weak_magnet',
      })
    )
    expect(wrapper.text()).toContain('Drawing mode active')

    wrapper.unmount()
  })

  it('starts a P&L measurement with the trade size, side, and display currency', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: { chartData, currencyCode: 'CAD' },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    await wrapper.get('button[title*="recorded entry price"]').trigger('click')

    expect(chartMock.createOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'tradePnlMeasurement',
        groupId: 'trade-user-drawings',
        mode: 'weak_magnet',
        extendData: {
          quantity: 25,
          side: 'long',
          instrument_type: 'stock',
          contract_size: 100,
          point_value: 1,
          entry_price: 101,
          price_precision: 2,
          currency_code: 'CAD',
          show_dollar_pnl: true,
        },
      })
    )
    expect(wrapper.text()).toContain('P&L starts at the recorded entry price')

    wrapper.unmount()
  })

  it('renders the measured dollar and percentage P&L in the custom overlay', () => {
    const pnlTemplate = registeredOverlays.get('tradePnlMeasurement')
    const figures = pnlTemplate.createPointFigures({
      coordinates: [{ x: 100, y: 200 }, { x: 300, y: 100 }],
      overlay: {
        points: [{ value: 100 }, { value: 105 }],
        extendData: {
          quantity: 25,
          side: 'long',
          instrument_type: 'stock',
          currency_code: 'USD',
        },
      },
      bounding: { width: 800, height: 480 },
    })

    expect(figures).toEqual([
      expect.objectContaining({
        type: 'rect',
        attrs: { x: 100, y: 100, width: 200, height: 100 },
        styles: expect.objectContaining({ borderColor: '#15803d' }),
      }),
      expect.objectContaining({
        type: 'text',
        attrs: expect.objectContaining({ text: '+$125.00 (+5.00% trade return)' }),
        styles: expect.objectContaining({ backgroundColor: '#15803d' }),
      }),
    ])
  })

  it('pins the first P&L anchor to the recorded trade entry price', () => {
    const pnlTemplate = registeredOverlays.get('tradePnlMeasurement')
    const points = [{ value: 99 }, { value: 105 }]
    const performPoint = points[0]

    pnlTemplate.performEventMoveForDrawing.call(
      { extendData: { entry_price: 101 } },
      { performPointIndex: 0, performPoint, points }
    )

    expect(points[0].value).toBe(101)
  })

  it('lets a placed P&L box be dragged anywhere and measures from its new start', () => {
    const pnlTemplate = registeredOverlays.get('tradePnlMeasurement')
    expect(pnlTemplate.performEventPressedMove).toBeUndefined()

    const figures = pnlTemplate.createPointFigures({
      coordinates: [{ x: 40, y: 200 }, { x: 240, y: 120 }],
      overlay: {
        points: [{ value: 99 }, { value: 104 }],
        extendData: { entry_price: 101, quantity: 25, side: 'long', instrument_type: 'stock', currency_code: 'USD', price_precision: 2 },
      },
      bounding: { width: 800, height: 480 },
    })
    const rect = figures.find((figure) => figure.type === 'rect')
    const label = figures.find((figure) => figure.type === 'text')
    expect(rect.ignoreEvent).toBeUndefined()
    expect(label.attrs.text).toBe('+$125.00 (+5.05% from 99.00)')
  })

  it('restores a saved P&L drawing where the user left it', async () => {
    localStorage.setItem('trade_chart_drawings:trade-1', JSON.stringify([{
      name: 'tradePnlMeasurement',
      points: [
        { timestamp: 1_700_000_000_000, value: 99 },
        { timestamp: 1_700_086_400_000, value: 105 },
      ],
      extendData: { quantity: 10, side: 'long', instrument_type: 'stock' },
    }]))

    const wrapper = mount(KLineTradeChart, { props: { chartData } })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    const restoredDrawing = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .find((overlay) => overlay.groupId === 'trade-user-drawings')

    expect(restoredDrawing).toMatchObject({
      name: 'tradePnlMeasurement',
      points: [
        expect.objectContaining({ value: 99 }),
        expect.objectContaining({ value: 105 }),
      ],
      extendData: expect.objectContaining({ entry_price: 101, quantity: 25 }),
    })

    wrapper.unmount()
  })

  it('drops the saved label colour from restored drawings so the theme keeps them readable', async () => {
    localStorage.setItem('trade_chart_drawings:trade-1', JSON.stringify([{
      name: 'fibonacciLine',
      points: [
        { timestamp: 1_700_000_000_000, value: 99 },
        { timestamp: 1_700_086_400_000, value: 105 },
      ],
      styles: { line: { color: '#F0812A', size: 2 }, text: { color: '#F0812A' } },
    }]))

    const wrapper = mount(KLineTradeChart, { props: { chartData } })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    const restoredDrawing = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .find((overlay) => overlay.groupId === 'trade-user-drawings')

    expect(restoredDrawing.styles).toEqual({ line: { color: '#F0812A', size: 2 } })

    wrapper.unmount()
  })

  it('disables P&L measurement when an option chart shows underlying prices', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: { ...chartData.trade, instrumentType: 'option' },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    const pnlButton = wrapper.get('button[title*="option underlying"]')

    expect(pnlButton.attributes()).toHaveProperty('disabled')

    wrapper.unmount()
  })

  it('integrates resolution controls into the chart footer', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData,
        selectedResolution: '5',
        availableResolutions: ['1', '5', '15'],
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    expect(wrapper.get('button[data-resolution="5"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('button[data-resolution="60"]').attributes()).toHaveProperty('disabled')

    await wrapper.get('button[data-resolution="15"]').trigger('click')
    expect(wrapper.emitted('resolution-change')).toEqual([['15']])

    wrapper.unmount()
  })

  it('uses continuous-contract metadata for futures chart formatting', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          chart_symbol: 'ZN.c.0',
          tick_size: 0.015625,
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setSymbol).toHaveBeenCalledOnce())

    expect(chartMock.setSymbol).toHaveBeenCalledWith({
      ticker: 'ZN.c.0',
      pricePrecision: 6,
      volumePrecision: 0,
    })

    wrapper.unmount()
  })

  it('frames the complete entry-to-exit window when initially focusing the chart', async () => {
    const start_timestamp = 1_700_000_000_000
    const candles = Array.from({ length: 100 }, (_, index) => ({
      time: (start_timestamp + (index * 60_000)) / 1000,
      open: 100 + index,
      high: 101 + index,
      low: 99 + index,
      close: 100.5 + index,
      volume: 1000,
    }))
    const entry_timestamp = start_timestamp + (10 * 60_000)
    const exit_timestamp = start_timestamp + (80 * 60_000)
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          candles,
          trade: {
            ...chartData.trade,
            entryTime: new Date(entry_timestamp).toISOString(),
            exitTime: new Date(exit_timestamp).toISOString(),
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const expected_focus_timestamp = start_timestamp + (45 * 60_000)
    const expected_visible_bar_count = 71 + (11 * 2)
    expect(chartMock.scrollToTimestamp).toHaveBeenCalledWith(expected_focus_timestamp)
    expect(chartMock.setBarSpace).toHaveBeenLastCalledWith(710 / expected_visible_bar_count)

    wrapper.unmount()
  })

  it('adds a planned long-position overlay and keeps the entry and exit markers', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            side: 'long',
            stop_loss: 98,
            take_profit: 107,
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const positionOverlay = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .find((overlay) => overlay.groupId === 'trade-planned-position')
    const executions = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .filter((overlay) => overlay.groupId === 'trade-executions')

    expect(positionOverlay).toMatchObject({
      name: 'tradePositionOverlay',
      lock: true,
      extendData: {
        side: 'long',
        entry_price: 101,
        stop_loss: 98,
        take_profit: 107,
        risk_reward: 2,
      },
    })
    expect(positionOverlay.points).toEqual([
      { timestamp: 1_700_000_000_000, value: 101 },
      { timestamp: 1_700_086_400_000, value: 101 },
      { timestamp: 1_700_086_400_000, value: 107 },
      { timestamp: 1_700_086_400_000, value: 98 },
    ])
    expect(executions.map((overlay) => [overlay.name, overlay.extendData.kind])).toEqual([
      ['tradeExecutionMarker', 'entry'],
      ['tradeExecutionMarker', 'exit'],
    ])

    wrapper.unmount()
  })

  it('orients a valid short-position plan and omits incomplete plans', async () => {
    const shortWrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            side: 'short',
            stop_loss: 105,
            take_profit: 97,
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    expect(chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .find((overlay) => overlay.groupId === 'trade-planned-position')
      .extendData).toMatchObject({ side: 'short', risk_reward: 4 / 4 })
    shortWrapper.unmount()

    vi.clearAllMocks()
    chartMock.createIndicator.mockImplementation((value) => (
      typeof value === 'string' ? `${value}-id` : `${value.name}-id`
    ))
    chartMock.createOverlay.mockImplementation((value) => `${value.name}-id`)
    chartMock.getOverlays.mockReturnValue([])

    const incompleteWrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            side: 'long',
            stop_loss: null,
            take_profit: 107,
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    expect(chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .some((overlay) => overlay.groupId === 'trade-planned-position')).toBe(false)
    incompleteWrapper.unmount()
  })

  it('renders the planned position without text labels', () => {
    const template = registeredOverlays.get('tradePositionOverlay')
    const figures = template.createPointFigures({
      coordinates: [{ x: 40, y: 96 }, { x: 240, y: 96 }],
      overlay: {
        extendData: {
          side: 'long',
          entry_price: 101,
          stop_loss: 98,
          take_profit: 107,
          risk_reward: 2,
          price_precision: 2,
        },
      },
      yAxis: { convertToPixel: (value) => 500 - value * 4 },
      bounding: { width: 800, height: 480 },
    })

    const rects = figures.filter((figure) => figure.type === 'rect')
    expect(rects).toHaveLength(2)
    // Fill only: no outline, and no lines of its own (the level lines span the chart).
    expect(rects.map((figure) => figure.styles)).toEqual([
      { style: 'fill', color: 'rgba(5, 150, 105, 0.14)' },
      { style: 'fill', color: 'rgba(220, 38, 38, 0.12)' },
    ])
    expect(figures.filter((figure) => figure.type === 'text')).toHaveLength(0)
    expect(figures.some((figure) => figure.type === 'line')).toBe(false)
  })

  it('writes money and R:R inside the bands only when level labels are on', () => {
    const template = registeredOverlays.get('tradePositionOverlay')
    const params = (show_labels) => ({
      coordinates: [{ x: 40, y: 96 }, { x: 240, y: 96 }],
      overlay: {
        extendData: {
          side: 'long',
          entry_price: 101,
          stop_loss: 98,
          take_profit: 107,
          risk_reward: 2,
          price_precision: 2,
          target_pnl_label: '+$150.00',
          stop_pnl_label: '-$75.00',
          show_labels,
        },
      },
      yAxis: { convertToPixel: (value) => 2400 - value * 20 },
      bounding: { width: 800, height: 480 },
    })

    const texts = template.createPointFigures(params(true))
      .filter((figure) => figure.type === 'text')
      .map((figure) => figure.attrs.text)
    expect(texts).toEqual(['+$150.00 · R:R 2.0', '-$75.00'])
    expect(template.createPointFigures(params(false)).some((figure) => figure.type === 'text')).toBe(false)
  })

  it('adds a price-level overlay with stop and target money for a planned trade', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: { ...chartData.trade, side: 'long', stop_loss: 98, take_profit: 107, pnl: 150 },
        },
      },
    })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const overlays = chartMock.createOverlay.mock.calls.map(([overlay]) => overlay)
    const position = overlays.find((overlay) => overlay.groupId === 'trade-planned-position')
    expect(position.extendData).toMatchObject({
      target_pnl_label: '+$150.00',
      stop_pnl_label: '-$75.00',
      show_labels: true,
    })

    const levels = overlays.find((overlay) => overlay.groupId === 'trade-price-levels')
    expect(levels).toMatchObject({ name: 'tradePriceLevels', lock: true })
    expect(levels.extendData.levels.map(({ id, label }) => [id, label])).toEqual([
      ['entry', 'Entry'],
      ['stop', 'Stop -2.97% · -$75.00'],
      ['target', 'Target +5.94% · +$150.00'],
      ['exit', 'Exit +5.94% · +$150.00'],
    ])
    wrapper.unmount()
  })

  it('fills the window with the chart and closes on the button or Esc', async () => {
    const wrapper = mount(KLineTradeChart, { props: { chartData }, attachTo: document.body })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const button = () => wrapper.get('button[title="Full screen"], button[title="Exit full screen"]')
    const chartPane = () => wrapper.get('[data-testid="kline-chart-pane"]')
    expect(button().attributes('aria-pressed')).toBe('false')
    expect(chartPane().classes()).toContain('h-[480px]')

    // jsdom has no Fullscreen API, so this is the page-covering fallback (iPhone Safari).
    await button().trigger('click')
    expect(button().attributes('title')).toBe('Exit full screen')
    expect(button().attributes('aria-pressed')).toBe('true')
    expect(wrapper.classes()).toEqual(expect.arrayContaining(['fixed', 'inset-0', 'flex', 'flex-col']))
    expect(wrapper.classes()).not.toContain('rounded-lg')
    expect(wrapper.classes()).not.toContain('border')
    expect(chartPane().classes()).toContain('flex-1')
    expect(chartPane().classes()).not.toContain('h-[480px]')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await wrapper.vm.$nextTick()
    expect(wrapper.classes()).not.toContain('fixed')
    expect(button().attributes('title')).toBe('Full screen')

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body })
    document.exitFullscreen = vi.fn()
    try {
      await button().trigger('click')
      await button().trigger('click')
      expect(document.exitFullscreen).not.toHaveBeenCalled()
      expect(wrapper.classes()).not.toContain('fixed')
    } finally {
      delete document.fullscreenElement
      delete document.exitFullscreen
    }
    wrapper.unmount()
  })

  it('uses the browser Fullscreen API where it exists', async () => {
    const wrapper = mount(KLineTradeChart, { props: { chartData }, attachTo: document.body })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    const requestFullscreen = vi.fn(() => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: wrapper.element })
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    })
    wrapper.element.requestFullscreen = requestFullscreen
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true })
    const exitFullscreen = vi.fn(() => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null })
      document.dispatchEvent(new Event('fullscreenchange'))
      return Promise.resolve()
    })
    document.exitFullscreen = exitFullscreen

    await wrapper.get('button[title="Full screen"]').trigger('click')
    expect(requestFullscreen).toHaveBeenCalledOnce()
    await wrapper.vm.$nextTick()
    expect(wrapper.classes()).toEqual(expect.arrayContaining(['flex', 'flex-col']))
    expect(wrapper.classes()).not.toContain('fixed')
    expect(wrapper.get('[data-testid="kline-chart-pane"]').classes()).toContain('flex-1')

    await wrapper.get('button[title="Exit full screen"]').trigger('click')
    expect(exitFullscreen).toHaveBeenCalledOnce()
    await wrapper.vm.$nextTick()
    expect(wrapper.get('button[title="Full screen"]').attributes('aria-pressed')).toBe('false')

    delete document.fullscreenEnabled
    delete document.exitFullscreen
    delete document.fullscreenElement
    wrapper.unmount()
  })

  it('turns level labels off and remembers the choice', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: { ...chartData, trade: { ...chartData.trade, stop_loss: 98, take_profit: 107 } },
      },
    })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    chartMock.createOverlay.mockClear()

    const toggle = wrapper.get('button[title="Toggle entry, exit, stop and target labels"]')
    expect(toggle.attributes('aria-pressed')).toBe('true')
    await toggle.trigger('click')

    expect(toggle.attributes('aria-pressed')).toBe('false')
    expect(localStorage.getItem('trade_chart_levels_visible')).toBe('false')
    expect(chartMock.removeOverlay).toHaveBeenCalledWith({ groupId: 'trade-price-levels' })
    const overlays = chartMock.createOverlay.mock.calls.map(([overlay]) => overlay)
    expect(overlays.some((overlay) => overlay.groupId === 'trade-price-levels')).toBe(false)
    expect(overlays.find((overlay) => overlay.groupId === 'trade-planned-position').extendData.show_labels).toBe(false)
    wrapper.unmount()
  })

  it('skips price-level labels on an option chart that shows the underlying', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: { ...chartData, trade: { ...chartData.trade, instrumentType: 'option', stop_loss: 1 } },
      },
    })
    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())
    expect(chartMock.createOverlay.mock.calls.some(([overlay]) => overlay.groupId === 'trade-price-levels')).toBe(false)
    wrapper.unmount()
  })

  it('draws a thin dotted line across the pane, a tag and an axis price for each visible level', () => {
    const template = registeredOverlays.get('tradePriceLevels')
    const extendData = {
      price_precision: 2,
      levels: [
        { id: 'entry', price: 101, color: '#6b7280', label: 'Entry' },
        { id: 'stop', price: 100.9, color: '#dc2626', label: 'Stop -0.10%' },
        { id: 'target', price: 400, color: '#15803d', label: 'Target +296.04%' },
      ],
    }
    const yAxis = { convertToPixel: (value) => 500 - value * 4, isFromZero: () => true }

    const pane = template.createPointFigures({ overlay: { extendData }, yAxis, bounding: { width: 800, height: 480 } })
    const lines = pane.filter((figure) => figure.type === 'line')
    const tags = pane.filter((figure) => figure.type === 'text')
    // The target is off the pane.
    expect(lines.map((figure) => figure.styles)).toEqual([
      { style: 'dashed', size: 1, color: '#6b7280', dashedValue: [2, 4] },
      { style: 'dashed', size: 1, color: '#dc2626', dashedValue: [2, 4] },
    ])
    expect(lines.map((figure) => figure.attrs.coordinates.map(({ x }) => x))).toEqual([[0, 800], [0, 800]])
    expect(tags.map((figure) => figure.attrs.text)).toEqual(['Entry', 'Stop -0.10%'])
    // Entry and stop are 0.4px apart; their tags are pushed a full row apart.
    expect(Math.abs(tags[1].attrs.y - tags[0].attrs.y)).toBeGreaterThanOrEqual(18)

    const axis = template.createYAxisFigures({ overlay: { extendData }, yAxis, bounding: { width: 64, height: 480 } })
    expect(axis.map((figure) => figure.attrs.text)).toEqual(['101.00', '100.90'])
    expect(axis.map((figure) => figure.attrs.y)).toEqual(tags.map((figure) => figure.attrs.y))
    expect(axis[0].attrs).toMatchObject({ x: 0, align: 'left' })
  })


  it('stacks multiple executions mapped to the same candle into separate lanes', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            executions: [
              { action: 'sell', quantity: 25, execution_time: '2023-11-15T21:58:00.000Z' },
              { action: 'sell', quantity: 50, execution_time: '2023-11-15T22:02:00.000Z' },
              { action: 'sell', quantity: 25, execution_time: '2023-11-15T22:10:00.000Z' },
            ],
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const executionMarkers = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .filter((overlay) => overlay.groupId === 'trade-executions')

    expect(executionMarkers).toHaveLength(3)
    expect(executionMarkers.map((overlay) => overlay.extendData.stack_index)).toEqual([0, 1, 2])
    expect(executionMarkers.map((overlay) => overlay.extendData.label)).toEqual([
      'SELL 25',
      'SELL 50',
      'SELL 25',
    ])

    wrapper.unmount()
  })

  it('pins an inconsistent fill to its timestamp candle and shows a warning', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            entryPrice: 39.11,
            exitPrice: 39.86,
            entryTime: '2023-11-14T22:13:20.000Z',
            exitTime: null,
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const entryMarker = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .find((overlay) => overlay.groupId === 'trade-executions')

    expect(entryMarker).toMatchObject({
      points: [{ timestamp: 1_700_000_000_000, value: 99 }],
      extendData: expect.objectContaining({ price: 39.11, price_mismatch: true }),
    })
    expect(wrapper.text()).toContain('Recorded fill is outside the provider candle range')

    wrapper.unmount()
  })
  it('marks a short entry as a sell above the candle and its cover as a buy below', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: {
            ...chartData.trade,
            side: 'short',
            entryPrice: 104,
            exitPrice: 104,
            executions: [
              { action: 'sell', quantity: 50, price: 104, execution_time: '2023-11-14T22:13:20.000Z' },
              { action: 'buy', quantity: 50, price: 104, execution_time: '2023-11-15T22:13:20.000Z' },
            ],
          },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const markers = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .filter((overlay) => overlay.groupId === 'trade-executions')

    expect(markers).toHaveLength(2)
    expect(markers[0]).toMatchObject({
      points: [{ timestamp: 1_700_000_000_000, value: 105 }],
      extendData: expect.objectContaining({ kind: 'entry', action: 'sell', label: 'SHORT 50 @ 104.00' }),
    })
    expect(markers[1]).toMatchObject({
      points: [{ timestamp: 1_700_086_400_000, value: 103 }],
      extendData: expect.objectContaining({ kind: 'exit', action: 'buy', label: 'COVER 50 @ 104.00' }),
    })

    wrapper.unmount()
  })

  it('places a short trade without executions by side too', async () => {
    const wrapper = mount(KLineTradeChart, {
      props: {
        chartData: {
          ...chartData,
          trade: { ...chartData.trade, side: 'short', entryPrice: 104, exitPrice: 104 },
        },
      },
    })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const markers = chartMock.createOverlay.mock.calls
      .map(([overlay]) => overlay)
      .filter((overlay) => overlay.groupId === 'trade-executions')

    expect(markers.map((overlay) => [overlay.extendData.action, overlay.points[0].value])).toEqual([
      ['sell', 105],
      ['buy', 103],
    ])

    wrapper.unmount()
  })

  it('draws buys green below the candle and sells red above it', () => {
    const template = registeredOverlays.get('tradeExecutionMarker')
    const render = (extendData) => template.createPointFigures({
      coordinates: [{ x: 100, y: 200 }],
      overlay: { extendData },
    })

    const sell = render({ kind: 'entry', action: 'sell', label: 'SHORT 50' })
    expect(sell[0].styles.color).toBe('#dc2626')
    expect(sell[0].attrs.coordinates[0].y).toBeLessThan(200)
    expect(sell[2].attrs).toMatchObject({ baseline: 'bottom', text: 'SHORT 50' })
    expect(sell[2].attrs.y).toBeLessThan(200)

    const buy = render({ kind: 'exit', action: 'buy', label: 'COVER 50' })
    expect(buy[0].styles.color).toBe('#15803d')
    expect(buy[0].attrs.coordinates[0].y).toBeGreaterThan(200)
    expect(buy[2].attrs).toMatchObject({ baseline: 'top', text: 'COVER 50' })
    expect(buy[2].attrs.y).toBeGreaterThan(200)
  })

  it('hides the last-price line, which only reflects the last loaded candle', async () => {
    const { init } = await import('klinecharts')
    const wrapper = mount(KLineTradeChart, { props: { chartData } })

    await vi.waitFor(() => expect(chartMock.setDataLoader).toHaveBeenCalledOnce())

    const options = init.mock.calls.at(-1)[1]
    expect(options.styles.candle.priceMark.last).toMatchObject({ show: false })

    wrapper.unmount()
  })
})
