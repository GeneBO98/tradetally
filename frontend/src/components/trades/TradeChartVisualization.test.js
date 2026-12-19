import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TradeChartVisualization from './TradeChartVisualization.vue'

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }))

vi.mock('@/services/api', () => ({ default: { get: apiGet } }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    user: { tier: 'pro', role: 'user', billingEnabled: false, timezone: 'America/New_York' },
  }),
}))
vi.mock('@/composables/useCurrencyFormatter', async () => {
  const { ref } = await import('vue')
  // Mirror the real composable, which also exposes currencyCode: the chart
  // summary formats in the trade's own currency and falls back to this.
  return {
    useCurrencyFormatter: () => ({
      currencyCode: ref('USD'),
      formatCurrency: (value, options = {}) =>
        `${options.currency === 'EUR' ? '\u20ac' : '$'}${Number(value).toFixed(2)}`,
    }),
  }
})
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showError: vi.fn(), showWarning: vi.fn() }),
}))
vi.mock('@/composables/useUserTimezone', async () => {
  const { ref } = await import('vue')
  return {
    useUserTimezone: () => ({
      userTimezone: ref('America/New_York'),
      timezoneLabel: ref('ET'),
    }),
  }
})

const baseChartData = {
  type: 'intraday',
  interval: '1min',
  source: 'fmp',
  candles: [{ time: 1_700_000_000, open: 100, high: 101, low: 99, close: 100.5 }],
  trade: { id: 'trade-1', symbol: 'DEVS', entryPrice: 100, exitPrice: 101, pnl: 25, pnlPercent: 1 },
}

describe('TradeChartVisualization resolutions', () => {
  beforeEach(() => {
    apiGet.mockReset()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('uses candle currency for the chart and effective trade currency for the summary', async () => {
    apiGet.mockResolvedValue({ data: {
      ...baseChartData,
      candles_currency: 'JPY',
      display_currency: 'USD',
      trade: { ...baseChartData.trade, currency: 'USD', effective_currency: 'EUR' },
    } })
    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'currency-fallback' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })
    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).exists()).toBe(true))
    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('currencyCode')).toBe('JPY')
    expect(wrapper.text()).toContain('€100.00')
    wrapper.unmount()
  })

  it('adds the position and stored R-multiple to the chart summary', async () => {
    apiGet.mockResolvedValue({ data: {
      ...baseChartData,
      trade: { ...baseChartData.trade, side: 'short', quantity: '1500.00000000', instrumentType: 'stock', r_value: '1.46' },
    } })
    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'summary-context' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })
    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).exists()).toBe(true))
    expect(wrapper.text()).toContain('Short 1,500 sh')
    expect(wrapper.text()).toContain('+1.5R')
    wrapper.unmount()
  })

  it('omits position units for crypto and hides R without a stored value', async () => {
    apiGet.mockResolvedValue({ data: {
      ...baseChartData,
      trade: { ...baseChartData.trade, side: 'long', quantity: 0.25, instrumentType: 'crypto', r_value: null },
    } })
    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'summary-crypto' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })
    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).exists()).toBe(true))
    expect(wrapper.text()).toContain('Long 0.25')
    expect(wrapper.text()).not.toContain('Long 0.25 sh')
    expect(wrapper.text()).not.toContain('R-Multiple')
    wrapper.unmount()
  })

  it('uses the user default resolution for a newly opened chart', async () => {
    localStorage.setItem('trade_chart_default_resolution', '5')
    apiGet.mockResolvedValue({
      data: { ...baseChartData, interval: '5min' },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-default-resolution' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(
      '/trades/trade-default-resolution/chart-data',
      { params: { resolution: '5' } }
    ))

    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('selectedResolution')).toBe('5')
  })

  it('falls back to one-minute candles for an invalid saved resolution', async () => {
    localStorage.setItem('trade_chart_default_resolution', '2')
    apiGet.mockResolvedValue({ data: baseChartData })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-invalid-resolution' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(
      '/trades/trade-invalid-resolution/chart-data',
      { params: { resolution: '1' } }
    ))
  })

  it('requests fresh candles when the selected resolution changes', async () => {
    apiGet.mockImplementation(async (_url, config) => {
      const resolution = config.params.resolution
      return {
        data: {
          ...baseChartData,
          interval: resolution === '15' ? '15min' : '1min',
        },
      }
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-1' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(
      '/trades/trade-1/chart-data',
      { params: { resolution: '1' } }
    ))

    wrapper.findComponent({ name: 'KLineTradeChart' }).vm.$emit('resolution-change', '15')
    await vi.waitFor(() => expect(apiGet).toHaveBeenLastCalledWith(
      '/trades/trade-1/chart-data',
      { params: { resolution: '15' } }
    ))
    await vi.waitFor(() => expect(wrapper.text()).toContain('15 minute candles'))

    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('selectedResolution')).toBe('15')
  })

  it('disables intraday resolutions when the provider returns daily-only data', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        type: 'daily',
        interval: 'daily',
        source: 'alphavantage',
        available_resolutions: ['D'],
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-2' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('selectedResolution')).toBe('D'))

    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('availableResolutions')).toEqual(['D'])
  })

  it('keeps provider intervals available after a daily fallback response', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        type: 'daily',
        interval: 'daily',
        source: 'alphavantage',
        fallback: true,
        available_resolutions: ['1', '5', '15', '60', 'D'],
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-3' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('selectedResolution')).toBe('D'))

    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('availableResolutions')).toEqual([
      '1', '5', '15', '60', 'D',
    ])
  })

  it('shows the load prompt without a spinner when no chart is restored', async () => {
    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-not-opened' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })

    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('Open interactive chart')
    expect(wrapper.find('.spinner').exists()).toBe(false)
    expect(apiGet).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows a spinner while a restored chart is loading', async () => {
    sessionStorage.setItem('trade_chart_loaded:trade-restoring', '1')
    apiGet.mockReturnValue(new Promise(() => {}))

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-restoring' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })

    await wrapper.vm.$nextTick()
    expect(wrapper.find('.spinner').exists()).toBe(true)
    wrapper.unmount()
  })

  it('restores an opened chart and its resolution after a page refresh', async () => {
    localStorage.setItem('trade_chart_default_resolution', '5')
    sessionStorage.setItem('trade_chart_loaded:trade-4', '15')
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        interval: '15min',
        available_resolutions: ['1', '5', '15', '60', 'D'],
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-4' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(
      '/trades/trade-4/chart-data',
      { params: { resolution: '15' } }
    ))
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).exists()).toBe(true))
    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('selectedResolution')).toBe('15')
  })

  it('identifies cached Databento continuous-contract futures charts', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        source: 'cache:databento',
        chart_symbol: 'MNQ.c.0',
        futures_continuous: true,
        available_resolutions: ['1', '5', '15', '60', 'D'],
        trade: {
          ...baseChartData.trade,
          symbol: 'MNQM6',
          instrumentType: 'future',
        },
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-future' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Databento'))

    expect(wrapper.text()).toContain('continuous front-month data (MNQ.c.0)')
    expect(wrapper.text()).toContain('Contract rollover can create differences')
    expect(wrapper.findComponent({ name: 'KLineTradeChart' }).props('availableResolutions')).toEqual([
      '1', '5', '15', '60', 'D',
    ])
  })

  it('labels the no-cost Yahoo futures fallback', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        source: 'yahoo',
        chart_symbol: 'ES=F',
        futures_continuous: true,
        available_resolutions: ['5', '15', '60', 'D'],
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-yahoo' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Yahoo Finance'))

    expect(wrapper.text()).toContain('continuous front-month data (ES=F)')
  })
})


describe('TradeChartVisualization currency', () => {
  it('shows USD gold prices and chart markers while keeping the P&L summary in EUR', async () => {
    apiGet.mockResolvedValue({ data: {
      ...baseChartData,
      candles_currency: 'USD', display_currency: 'EUR',
      trade: {
        ...baseChartData.trade, entryPrice: 2160, exitPrice: 2168, pnl: 8,
        price_currency: 'USD', effective_currency: 'EUR',
        native_prices: { entry_price: 2700, exit_price: 2710 }
      }
    } })
    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'gold-native-prices' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } }
    })
    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'KLineTradeChart' }).exists()).toBe(true))
    expect(wrapper.text()).toContain('$2700.00')
    expect(wrapper.text()).toContain('$2710.00')
    expect(wrapper.text()).toContain('€8.00')
    const chart = wrapper.findComponent({ name: 'KLineTradeChart' })
    expect(chart.props('currencyCode')).toBe('USD')
    expect(chart.props('chartData').trade).toMatchObject({ entryPrice: 2700, exitPrice: 2710, pnl: 8, effective_currency: 'USD' })
    wrapper.unmount()
  })

  beforeEach(() => {
    apiGet.mockReset()
    sessionStorage.clear()
    localStorage.clear()
  })

  it('formats the summary in the trade currency, not the account currency', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        interval: 'daily',
        source: 'yahoo',
        trade: { ...baseChartData.trade, entryPrice: 100, exitPrice: null, pnl: null, currency: 'EUR' },
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-eur' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalled())
    await vi.waitFor(() => expect(wrapper.text()).toContain('\u20ac100.00'))

    expect(wrapper.text()).not.toContain('$100.00')
  })

  it('labels a converted import in the currency its stored values are in', async () => {
    // A converted import stores USD while original_currency still names the
    // source, so the API must send the STORED currency. Sending the source
    // would render a stored $100 as EUR 100.
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        interval: 'daily',
        source: 'yahoo',
        trade: { ...baseChartData.trade, entryPrice: 100, exitPrice: null, pnl: null, currency: 'USD' },
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-converted' },
      global: { stubs: { KLineTradeChart: true, ProUpgradePrompt: true } },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalled())
    await vi.waitFor(() => expect(wrapper.text()).toContain('$100.00'))

    expect(wrapper.text()).not.toContain('\u20ac100.00')
  })

  it('falls back to the account currency when the trade carries none', async () => {
    apiGet.mockResolvedValue({
      data: {
        ...baseChartData,
        interval: 'daily',
        trade: { ...baseChartData.trade, entryPrice: 100, currency: null },
      },
    })

    const wrapper = mount(TradeChartVisualization, {
      props: { tradeId: 'trade-no-currency' },
      global: {
        stubs: {
          KLineTradeChart: true,
          ProUpgradePrompt: true,
        },
      },
    })

    await wrapper.get('button.btn-primary').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('$100.00'))
  })
})
