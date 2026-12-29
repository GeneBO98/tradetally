import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'

const { api_get, chartConfigs } = vi.hoisted(() => ({
  api_get: vi.fn(),
  chartConfigs: []
}))

vi.mock('@/services/api', () => ({ default: { get: api_get } }))
vi.mock('@/lib/chartSetup', () => ({
  Chart: vi.fn().mockImplementation(function (_ctx, config) {
    chartConfigs.push(config)
    return { destroy: vi.fn() }
  })
}))
vi.mock('@/composables/useDarkMode', () => ({ useDarkMode: () => ({ isDark: ref(false) }) }))

import RPerformanceChart from './RPerformanceChart.vue'

function payload({ withTargets }) {
  return {
    chart_data: [
      { trade_number: 1, symbol: 'AAPL', actual_r: 1, cumulative_actual_r: 1, cumulative_potential_r: withTargets ? 2 : 0, management_r: 0, cumulative_management_r: 0 },
      { trade_number: 2, symbol: 'MSFT', actual_r: -1, cumulative_actual_r: 0, cumulative_potential_r: withTargets ? 3 : 0, management_r: 0, cumulative_management_r: 0 }
    ],
    summary: {
      total_trades: 2, trades_with_target: withTargets ? 2 : 0, trades_with_management_r: 0,
      total_actual_r: 0, total_potential_r: withTargets ? 3 : 0, total_management_r: 0, r_left_on_table: 0,
      win_rate: 50, win_rate_excluding_breakeven: 50, winning_trades: 1, losing_trades: 1,
      break_even_trades: 0, avg_win_r: 1, avg_loss_r: -1
    }
  }
}

describe('RPerformanceChart legend and basis', () => {
  beforeEach(() => {
    chartConfigs.length = 0
    api_get.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({})
  })

  it('hides target and management lines with no data and explains how to get them', async () => {
    api_get.mockResolvedValue({ data: payload({ withTargets: false }) })
    const wrapper = mount(RPerformanceChart)
    await flushPromises()

    expect(wrapper.find('[data-testid="r-perf-legend-target"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="r-perf-legend-management"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="r-perf-target-note"]').text()).toBe('Add take-profit targets to compare against plan')
    expect(chartConfigs.at(-1).data.datasets.map(d => d.key)).toEqual(['actual'])
    expect(wrapper.get('[data-testid="r-perf-basis"]').text()).toBe('2 trades')
  })

  it('shows the target line and labels tooltips by dataset when targets exist', async () => {
    api_get.mockResolvedValue({ data: payload({ withTargets: true }) })
    const wrapper = mount(RPerformanceChart)
    await flushPromises()

    expect(wrapper.find('[data-testid="r-perf-legend-target"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="r-perf-target-note"]').exists()).toBe(false)
    const config = chartConfigs.at(-1)
    expect(config.data.datasets.map(d => d.key)).toEqual(['actual', 'target'])
    const label = config.options.plugins.tooltip.callbacks.label
    expect(label({ dataIndex: 1, dataset: config.data.datasets[1] })).toBe('Target R (Net): 3R')
  })

  it('keeps target figures to the trades that have a target', async () => {
    api_get.mockResolvedValue({
      data: {
        chart_data: [
          { trade_number: 1, symbol: 'AAPL', actual_r: 5, target_r: null, cumulative_actual_r: 5, cumulative_potential_r: 0, management_r: 0, cumulative_management_r: 0 },
          { trade_number: 2, symbol: 'MSFT', actual_r: 1.2, target_r: 1, cumulative_actual_r: 6.2, cumulative_potential_r: 1, management_r: 0.2, cumulative_management_r: 0.2 },
          { trade_number: 3, symbol: 'NVDA', actual_r: -3, target_r: null, cumulative_actual_r: 3.2, cumulative_potential_r: 1, management_r: 0, cumulative_management_r: 0.2 }
        ],
        summary: {
          total_trades: 3, trades_with_target: 1, trades_with_management_r: 1,
          total_actual_r: 3.2, total_potential_r: 1, total_management_r: 0.2, r_left_on_table: -0.2,
          win_rate: 67, win_rate_excluding_breakeven: 67, winning_trades: 2, losing_trades: 1,
          break_even_trades: 0, avg_win_r: 3.1, avg_loss_r: -3
        }
      }
    })
    const wrapper = mount(RPerformanceChart)
    await flushPromises()

    expect(wrapper.get('[data-testid="r-perf-all"]').text()).toContain('+3.2R')
    const compared = wrapper.get('[data-testid="r-perf-target"]')
    expect(compared.text()).toContain('only the 1 trade with a target')
    expect(compared.text()).toContain('+1.2R')
    expect(compared.text()).not.toContain('+3.2R')
    // Beating the plan reads as a plus, not as minus R "left on the table".
    expect(wrapper.get('[data-testid="r-perf-versus"]').text()).toBe('+0.2R')

    expect(chartConfigs.at(-1).data.datasets.map(d => d.key)).toEqual(['actual'])
    const subset = wrapper.findAll('.segment').find(b => b.text().startsWith('With a target'))
    await subset.trigger('click')
    const { labels, datasets } = chartConfigs.at(-1).data
    expect(labels).toEqual([2])
    expect(datasets.map(d => [d.key, d.data])).toEqual([['actual', [1.2]], ['target', [1]], ['management', [0.2]]])
  })
})
