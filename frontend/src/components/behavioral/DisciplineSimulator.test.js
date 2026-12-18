import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import DisciplineSimulator from './DisciplineSimulator.vue'

const track = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { settings: { display_currency: 'USD' } } }) }))
vi.mock('vue-chartjs', () => ({ Line: { name: 'Line', props: ['data', 'options'], template: '<canvas />' } }))

const bucket = { trades: 3, win_rate: 33.3, avg_pnl: -30 }
const result = {
  ready: true, trade_count: 12, trading_days: 1, rules: { stop_cap_amount: 90, include_mae_stopouts: true },
  summary: {
    actual_pnl: -150, simulated_pnl: 50, delta_pnl: 200, actual_win_rate: 25, simulated_win_rate: 50,
    actual_profit_factor: 0.7, simulated_profit_factor: 1.1, median_loss: 30, flipped_profitable: true,
    trades_affected: 5, losses_capped: 1, loss_cap_savings: 220, winners_stopped_out: 1, winner_stopout_cost: 65,
    mae_covered_winners: 3, total_winners: 3, trades_removed: 3
  },
  actual_equity_curve: [{ date: '2026-01-05', cumulative_pnl: -150 }],
  simulated_equity_curve: [{ date: '2026-01-05', cumulative_pnl: 50 }],
  individual_rules: {
    daily_loss_lockout: { enabled_value: 2, delta_pnl: 45, trades_removed: 2 },
    hard_stop_cap: {
      enabled_value: 3, cap_amount: 90, delta_pnl: 155,
      losses_capped: 1, loss_cap_savings: 220, winners_stopped_out: 1, winner_stopout_cost: 65
    },
    daily_trade_cap: { enabled_value: 5, delta_pnl: -20, trades_removed: 4 },
    exclude_one_off_tickers: { unique_one_off_symbols: 2, delta_pnl: 100, trades_removed: 3 }
  },
  stop_sweep: {
    mae_adjusted: true,
    mae_covered_winners: 3,
    total_winners: 3,
    mae_coverage_pct: 100,
    optimal_stop: {
      multiplier: 5, cap_amount: 150, simulated_pnl: 30, delta_pnl: 180,
      losses_capped: 1, loss_cap_savings: 180, winners_stopped_out: 0, winner_stopout_cost: 0, flipped_profitable: true
    },
    points: [
      { multiplier: 3, cap_amount: 90, simulated_pnl: 5, delta_pnl: 155, losses_capped: 1, loss_cap_savings: 220, winners_stopped_out: 1, winner_stopout_cost: 65 },
      { multiplier: 5, cap_amount: 150, simulated_pnl: 30, delta_pnl: 180, losses_capped: 1, loss_cap_savings: 180, winners_stopped_out: 0, winner_stopout_cost: 0 }
    ]
  },
  diagnostics: {
    tilt_spiral: { fresh_day: bucket, after_win: bucket, after_one_loss: bucket, after_two_plus_losses: bucket },
    post_loss_reentry: {
      same_symbol: { ...bucket, total_pnl: -90 },
      different_symbol: { trades: 3, win_rate: 33.3, avg_pnl: 5.25, total_pnl: 15.75 }
    },
    tail_risk: { worst_loss: 245, biggest_win: 100, worst_loss_to_best_win_ratio: 2.45, outlier_loss_count: 1, outlier_loss_share_pct: 60 },
    ticker_focus: {
      unique_symbols: 3, top_three_share_pct: 100, core_symbols_count: 1, core_trades: 9, core_win_rate: 33.3, core_pnl: -50,
      one_off_symbols_count: 2, one_off_trades: 3, one_off_win_rate: 0, one_off_pnl: -100
    },
    green_to_red: {
      available: true, losing_trades_analyzed: 5, went_green_count: 4, went_green_pct: 80,
      reached_half_loss_count: 3, reached_half_loss_pct: 60, reached_full_r_count: 1, reached_full_r_pct: 20
    },
    journaling_balance: { noted_trades: 6, unnoted_trades: 6, noted_win_rate: 0, unnoted_win_rate: 50, loss_note_bias: true }
  }
}
const response = data => ({ data: { data, display_currency: 'EUR' } })
const upgraded = {
  ...result,
  summary: { ...result.summary, exit_gains_added: 110, exit_upside_capped: 35, exit_trades_modified: 3 },
  best_plan: {
    available: true, mae_verified: true, flipped_profitable: true, delta_pnl: 250, simulated_pnl: 100,
    rules: {
      lockout_losses: 3, stop_cap_mode: 'percent', stop_cap_percent: 5, stop_cap_multiplier: 0,
      include_mae_stopouts: true, exclude_one_off_tickers: true, max_trades_per_day: 8,
      skip_same_symbol_after_loss: true, lock_in_big_win_multiplier: 3
    }
  },
  exit_comparison: {
    available: true, mfe_covered_trades: 9, total_trades: 12, unit_r_amount: 90,
    models: [
      ['fixed_target', 1.5, 'Fixed Target (1.5R)'], ['fixed_target', 2, 'Fixed Target (2R)'],
      ['breakeven_stop', 1, 'Breakeven Stop (+1R → breakeven)', true],
      ['partial_scale', 1.5, 'Partial Scale-Out (50% at 1.5R)'],
      ['trailing_stop', 35, 'Trailing Floor (35% max giveback)', true]
    ].map(([strategy, param, label, path_caveat = false]) => ({
      strategy, param, label, path_caveat, trades_modified: 3, gains_added: 110, upside_capped: 35, exit_delta_pnl: -25, delta_pnl: 75
    }))
  }
}
const current = () => api.get.mock.calls.at(-1)[1].params
const maeLabel = 'Simulate realistic intraday stop-outs (recommended)'
const maeCheckbox = wrapper => wrapper.get(`[aria-label="${maeLabel}"]`)
const verdict = wrapper => wrapper.get('[data-testid="simulator-verdict"]')
const activeRulesCard = wrapper => wrapper.findAll('.card').find(card => card.findAll('h3').some(h => h.text() === 'With Active Rules'))
const expectHindsightBadges = wrapper => {
  expect(verdict(wrapper).get('.badge-warning').text()).toBe('Hindsight Only')
  expect(activeRulesCard(wrapper).get('.badge-warning').text()).toBe('Hindsight Only')
}
const render = async () => {
  const wrapper = mount(DisciplineSimulator, { props: { filters: { startDate: '2026-01-01', accounts: ['A', 'B'] } } })
  await flushPromises()
  return wrapper
}
const renderReentry = post_loss_reentry => {
  api.get.mockResolvedValueOnce(response({
    ...result, diagnostics: { ...result.diagnostics, post_loss_reentry }
  }))
  return render()
}
const tiltCard = wrapper => wrapper.findAll('article').find(item => item.text().includes('1. Do You Tilt After Losing?'))
const reentryTable = wrapper => tiltCard(wrapper).get('section').findAll('tr').map(row =>
  row.findAll('th, td').map(cell => cell.text())
)

describe('DisciplineSimulator', () => {
  beforeEach(() => { api.get.mockReset().mockResolvedValue(response(result)) })

  it('puts the personalized plan before presets and applies all settings in one request without trade data in telemetry', async () => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    const plan = wrapper.get('[aria-labelledby="plan-title"]')
    const presets = wrapper.get('[aria-label="Rule presets"]')
    expect(plan.get('h3').text()).toBe('Best historical plan')
    expect(plan.element.compareDocumentPosition(presets.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(plan.findAll('dt').map(el => el.text())).toEqual(['Actual P&L', 'Plan P&L', 'Improvement'])
    expect(plan.findAll('dd').map(el => el.text())).toEqual(['-€150.00', '€100.00', '+€250.00'])
    expect(plan.get('.badge-neutral').text()).toBe('MAE-verified')
    expect(presets.classes()).toContain('segmented')
    expect(presets.get('.segment-active[aria-pressed="true"]').text()).toBe('Stop Tilt + Blowups')
    expect(plan.findAll('li').map(li => li.text())).toEqual([
      'Stop after 3 losses', 'Max 5% loss/trade', 'Skip one-off tickers', 'Max 8 trades/day',
      'Skip same ticker after loss', 'Stop after a 3× median win'
    ])
    await maeCheckbox(wrapper).setValue(false)
    await wrapper.get('[aria-label="Profit-taking exit strategy"]').setValue('partial_scale')
    await flushPromises()
    track.mockClear()
    api.get.mockClear()
    expect(plan.text()).toContain('Applying this plan turns off simulated exits.')
    expect(plan.get('button').text()).toBe('Apply Best Plan')
    await plan.get('button').trigger('click')
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(current()).toMatchObject({
      lockoutLosses: 3, stopCapMode: 'percent', stopCapPercent: 5, stopCapMultiplier: 0,
      includeMaeStopouts: true, excludeOneOffTickers: true, maxTradesPerDay: 8, skipSameSymbolAfterLoss: true,
      lockInBigWinMultiplier: 3, exitStrategy: 'none'
    })
    expect(plan.get('button').text()).toBe('Applied ✓')
    expect(presets.find('[aria-pressed="true"]').exists()).toBe(false)
    expect(plan.get('button').element.disabled).toBe(true)
    expect(track.mock.calls).toEqual([['discipline_simulator_best_plan_applied', {
      active_rules_count: 6, mae_verified: true, flipped_profitable: true
    }]])
    await wrapper.get('[aria-label="Lock In Big Wins"]').setValue(false)
    expect(plan.get('button').element.disabled).toBe(false)
  })

  it.each([
    [5, 1, 5, 'MAE checked (1/5 winners)'],
    [0, 1, 5, 'Exact trade-skip replay'],
    [5, 0, 0, null]
  ])('labels a %i%% plan with %i/%i winners covered honestly', async (percent, covered, winners, badge) => {
    api.get.mockResolvedValue(response({
      ...upgraded,
      summary: { ...upgraded.summary, mae_covered_winners: covered, total_winners: winners },
      best_plan: { ...upgraded.best_plan, rules: { ...upgraded.best_plan.rules, stop_cap_percent: percent } }
    }))
    const plan = (await render()).get('[aria-labelledby="plan-title"]')
    const badges = plan.findAll('.badge-neutral, .badge-warning').map(item => item.text())
    expect(badges).toEqual(badge ? [badge] : [])
  })

  it('explains excluded stops and disables exits when coverage is missing', async () => {
    api.get.mockResolvedValue(response({
      ...result, best_plan: { available: false, stop_excluded_for_low_mae: true },
      exit_comparison: { available: false, mfe_covered_trades: 0, total_trades: 12 }
    }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('No tested rule combination beat your actual results on this history.')
    expect(wrapper.text()).toContain('fewer than 20% of your winners')
    expect(wrapper.text()).not.toContain('Apply Best Plan')
    expect(wrapper.get('[aria-label="Profit-taking exit strategy"]').element.disabled).toBe(true)
    expect(wrapper.text()).toContain('No verified positive stock or futures MFE')
    expect(wrapper.text()).not.toContain('Profit-Taking Exit Comparison')
  })

  it.each(['breakeven_stop', 'trailing_stop'])('flags %s on the verdict and simulated KPI alongside hindsight', async strategy => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    await maeCheckbox(wrapper).setValue(false)
    const select = wrapper.get('[aria-label="Profit-taking exit strategy"]')
    await select.setValue(strategy)
    await flushPromises()
    for (const section of [verdict(wrapper), activeRulesCard(wrapper)]) {
      expect(section.findAll('.badge-warning').map(b => b.text())).toEqual(['Hindsight Only', 'Upper Bound'])
    }
    expect(verdict(wrapper).text()).toContain('Summary MFE can’t verify the tick-by-tick order')
    await select.setValue('fixed_target')
    expect(wrapper.text()).not.toContain('Upper Bound')
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    expect(wrapper.text()).toContain('1R = your €30.00 median loss (yardstick only — no stop-loss is simulated)')
  })

  it('switches models and parameters once per action and keeps the comparison mounted during replays', async () => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    const table = wrapper.get('table[aria-labelledby="exit-comparison-heading"]')
    const rows = table.findAll('tbody tr')
    expect(rows).toHaveLength(5)
    expect(table.findAll('thead th').slice(4, 6).map(cell => cell.text())).toEqual(['Exit Impact', 'Net Impact'])
    expect(rows[0].findAll('td').slice(3, 5).map(cell => cell.text())).toEqual(['-€25.00', '+€75.00'])
    expect(rows.map(row => row.get('th').text().endsWith('*'))).toEqual([false, false, true, false, true])
    expect(wrapper.text()).toContain('*Summary MFE upper bound')
    expect(wrapper.text()).toContain('1R = your €90.00 stop cap')
    const select = wrapper.get('[aria-label="Profit-taking exit strategy"]')
    track.mockClear()
    await select.setValue('fixed_target')
    await flushPromises()
    expect(current()).toMatchObject({ exitStrategy: 'fixed_target', exitParam: 2 })
    expect(wrapper.text()).toContain('+€110.00 locked in')
    expect(wrapper.text()).toContain('-€35.00 runner upside capped')
    expect(rows[1].get('button').text()).toBe('Active')
    expect(rows[1].get('button').element.disabled).toBe(true)
    const parameter = wrapper.get('[aria-label="Exit parameter"]')
    expect(parameter.findAll('option').map(o => o.text())).toEqual(['1R', '1.5R', '2R', '2.5R', '3R', '4R'])
    await parameter.setValue('2.5')
    await parameter.setValue('2.5')
    await select.setValue('breakeven_stop')
    expect(wrapper.text()).toContain('winners that returned to breakeven stay unchanged')
    await select.setValue('partial_scale')
    expect(wrapper.text()).toContain('Exit half at +1.5R')
    let finish
    api.get.mockImplementationOnce(() => new Promise(done => { finish = done }))
    await rows[4].get('button').trigger('click')
    expect(current()).toMatchObject({ exitStrategy: 'trailing_stop', exitParam: 35, lockoutLosses: 2, stopCapMultiplier: 3 })
    expect(wrapper.text()).toContain('keeping at least 65%')
    expect(wrapper.text()).toContain('Updating exit impact')
    expect(wrapper.get('table[aria-labelledby="exit-comparison-heading"]').element).toBe(table.element)
    expect(wrapper.find('canvas').exists()).toBe(true)
    finish(response(upgraded))
    await flushPromises()
    expect(rows[4].get('button').text()).toBe('Active')
    expect(track.mock.calls).toEqual([
      ['discipline_simulator_exit_changed', { strategy: 'fixed_target', param: 2 }],
      ['discipline_simulator_exit_changed', { strategy: 'fixed_target', param: 2.5 }],
      ['discipline_simulator_exit_changed', { strategy: 'breakeven_stop', param: 1 }],
      ['discipline_simulator_exit_changed', { strategy: 'partial_scale', param: 1.5 }],
      ['discipline_simulator_exit_changed', { strategy: 'trailing_stop', param: 35 }]
    ])
    await wrapper.findAll('button').find(b => b.text() === 'All Rules Off').trigger('click')
    expect(current().exitStrategy).toBe('none')
    expect(wrapper.find('[aria-label="Exit parameter"]').exists()).toBe(false)
  })

  it('renders plain-English verdict, MAE Stop-Loss Reality Check, sweet-spot recommendation, and diagnostics', async () => {
    const wrapper = await render()
    for (const text of [
      'These rules would have flipped you profitable (-€150.00 → €50.00)',
      'Your Actual P&L', '-€150.00', 'With Active Rules', '€50.00', 'Flips Profitable!', '+€200.00',
      '3 skipped · 1 loss capped · 1 winner stopped', 'Profit Factor 0.7 → 1.1',
      '3× typical (€90.00 max/trade)',
      'Which Single Rule Helps You Most?', '#1 Lever',
      'Stop-Loss Reality Check: Does a Hard Cap Actually Help Your Style?',
      'MAE-adjusted (3/3 winners)', '+€220.00', '-€65.00',
      'Your sweet-spot cap: €150.00/trade (5× typical)', 'Apply €150.00 Sweet Spot', 'Sweet Spot',
      '1. Do You Tilt After Losing?', 'After 2+ losses in a row',
      '2. Core Tickers vs. One-Off Chasing', '3. Are Blowup Losses Erasing Your Wins?', '2.45×',
      '4. Green-to-Red Losers & Note Habits', '4 of 5 losing stock trades (80%) were profitable first',
      'try journaling your top winning setups too'
    ]) {
      expect(wrapper.text()).toContain(text)
    }
    const chart = wrapper.getComponent({ name: 'Line' })
    expect(chart.props('data').datasets.map(d => d.data)).toEqual([[-150], [50]])
    expect(chart.props('options').scales.y.ticks.callback(100)).toBe('€100.00')
  })

  it('compares post-loss targets below the streaks and flags weaker same-ticker results in display currency', async () => {
    const wrapper = await render()
    const section = tiltCard(wrapper).get('section')
    expect(section.get('h4').text()).toBe('After a Loss: Same Ticker vs. Switching')
    expect(section.get('p').text()).toBe(
      'Watch for revenge trading — same-ticker re-entries averaged -€30.00 per trade (33.3% win rate, -€90.00 total) vs. +€5.25 per trade (33.3% win rate) when switching.'
    )
    expect(reentryTable(wrapper)).toEqual([
      ['Post-Loss Target', 'Trades', 'Win Rate', 'Avg P&L', 'Total P&L'],
      ['Same ticker as the loss', '3', '33.3%', '-€30.00', '-€90.00'],
      ['Switched to a different ticker', '3', '33.3%', '+€5.25', '+€15.75']
    ])
  })

  it('recognizes composure when same-ticker re-entries are profitable and outperform switching', async () => {
    const { same_symbol, different_symbol } = result.diagnostics.post_loss_reentry
    const wrapper = await renderReentry({ same_symbol: different_symbol, different_symbol: same_symbol })
    expect(wrapper.text()).toContain(
      'You stayed composed on same-ticker re-entries, averaging +€5.25 per trade (33.3% win rate, +€15.75 total) vs. -€30.00 per trade (33.3% win rate) when switching.'
    )
  })

  it.each([
    [8.2, 'Watch for revenge trading — same-ticker re-entries averaged'],
    [8.1, 'Same-ticker re-entries averaged']
  ])('applies the five-point threshold when both averages are positive and switching wins %s%%', async (win_rate, lead) => {
    const wrapper = await renderReentry({
      same_symbol: { trades: 31, win_rate: 3.2, avg_pnl: 1, total_pnl: 31 },
      different_symbol: { trades: 1000, win_rate, avg_pnl: 2, total_pnl: 2000 }
    })
    expect(wrapper.text()).toContain(`${lead} +€1.00 per trade (3.2% win rate, +€31.00 total) vs. +€2.00 per trade (${win_rate}% win rate) when switching.`)
  })

  it.each([[2, 3], [3, 2]])('withholds a verdict with only %i same-ticker trades and %i switches', async (same, switched) => {
    const { same_symbol, different_symbol } = result.diagnostics.post_loss_reentry
    const wrapper = await renderReentry({
      same_symbol: { ...same_symbol, trades: same },
      different_symbol: { ...different_symbol, trades: switched }
    })
    expect(wrapper.text()).toContain('Not enough trades to compare yet — each group needs at least 3 post-loss trades.')
  })

  it('keeps both rows with dashes for empty samples', async () => {
    const empty = { trades: 0, win_rate: 0, avg_pnl: 0, total_pnl: 0 }
    const wrapper = await renderReentry({ same_symbol: empty, different_symbol: empty })
    expect(wrapper.text()).toContain('No trades entered after a closed loss in this period.')
    expect(reentryTable(wrapper).slice(1)).toEqual([
      ['Same ticker as the loss', '0', '—', '—', '—'],
      ['Switched to a different ticker', '0', '—', '—', '—']
    ])
  })

  it('keeps the original streak table for legacy diagnostics without re-entry data', async () => {
    const wrapper = await renderReentry(undefined)
    expect(wrapper.text()).toContain('After 2+ losses in a row')
    expect(wrapper.text()).not.toContain('After a Loss: Same Ticker vs. Switching')
  })

  it('sends current limits including MAE toggle, applies sweet spot, and isolates a single rule', async () => {
    const wrapper = await render()
    expect(api.get).toHaveBeenCalledWith('/behavioral-analytics/discipline-simulator', {
      params: expect.objectContaining({
        accounts: 'A,B', startDate: '2026-01-01', lockoutLosses: 2, stopCapMultiplier: 3,
        includeMaeStopouts: true, excludeOneOffTickers: false, maxTradesPerDay: 0
      })
    })

    // Toggle MAE winner stopouts off
    await maeCheckbox(wrapper).setValue(false)
    expect(current().includeMaeStopouts).toBe(false)

    // Click Apply Sweet Spot button -> sets multiplier to 5
    await wrapper.findAll('button').find(b => b.text().includes('Apply €150.00 Sweet Spot')).trigger('click')
    expect(current().stopCapMultiplier).toBe(5)

    await wrapper.get('[aria-label="Daily Loss Lockout"]').setValue(false)
    expect(current().lockoutLosses).toBe(0)
    await wrapper.get('[aria-label="Max Loss Per Trade limit"]').setValue('1.5')
    expect(current().stopCapMultiplier).toBe(1.5)
    await wrapper.get('[aria-label="Max Trades Per Day"]').setValue(true)
    expect(current().maxTradesPerDay).toBe(5)

    await wrapper.findAll('button').find(b => b.text().trim() === 'Core Tickers Only').trigger('click')
    expect(current()).toMatchObject({ lockoutLosses: 0, stopCapMultiplier: 0, excludeOneOffTickers: true, maxTradesPerDay: 0 })

    // Clicking the #1 Lever card (Max Loss Per Trade) isolates only that rule
    await wrapper.findAll('button').find(b => b.text().includes('#1 Lever')).trigger('click')
    expect(current()).toMatchObject({ lockoutLosses: 0, stopCapMultiplier: 3, excludeOneOffTickers: false, maxTradesPerDay: 0 })

    await wrapper.setProps({ filters: { endDate: '2026-01-31', accounts: 'C' } })
    expect(current()).toMatchObject({ endDate: '2026-01-31', accounts: 'C' })
  })

  it('shows the active rules’ stop-out cost beside the checkbox and both sides in the verdict', async () => {
    api.get.mockResolvedValueOnce(response({
      ...result,
      summary: { ...result.summary, losses_capped: 2, loss_cap_savings: 310, winners_stopped_out: 2, winner_stopout_cost: 155 }
    }))
    const wrapper = await render()
    const checkbox = maeCheckbox(wrapper)
    expect(checkbox.element.checked).toBe(true)
    expect(checkbox.element.labels[0].textContent.trim()).toBe(maeLabel)
    const help = wrapper.get('#' + checkbox.attributes('aria-describedby'))
    expect(help.text()).toBe('Realistic stop: cuts 2 recovering winners (-€155.00) that dipped past your cap intraday.')
    expect(verdict(wrapper).text()).toContain('Max-loss cap: +€310.00 saved on 2 oversized losers, minus €155.00 from 2 winners stopped out intraday.')
    expect(wrapper.text()).not.toContain('Hindsight Only')
  })

  it('marks the verdict and simulated P&L as hindsight only until realistic stop-outs resume', async () => {
    const wrapper = await render()
    const checkbox = maeCheckbox(wrapper)
    api.get.mockResolvedValueOnce(response({
      ...result,
      summary: { ...result.summary, winners_stopped_out: 0, winner_stopout_cost: 0, simulated_pnl: 115, delta_pnl: 265 },
      stop_sweep: { ...result.stop_sweep, mae_adjusted: false }
    }))
    await checkbox.setValue(false)
    await flushPromises()
    expect(current().includeMaeStopouts).toBe(false)
    expect(wrapper.get('#mae-stop-help').text()).toBe('Hindsight only: caps closed losers without stopping out recovering winners (not achievable in live trading).')
    expectHindsightBadges(wrapper)
    expect(activeRulesCard(wrapper).text()).toContain('€115.00')
    expect(verdict(wrapper).text()).toContain('Max-loss cap: +€220.00 saved on 1 oversized loser (hindsight ceiling — assumes 0 winners were stopped out intraday).')
    expect(verdict(wrapper).text()).toContain('Hindsight ceiling only — unchecking intraday stop-outs clips closed losers while leaving recovering winners untouched, which can’t be traded live.')
    await checkbox.setValue(true)
    await flushPromises()
    expect(wrapper.text()).not.toContain('Hindsight Only')
    expect(wrapper.get('#mae-stop-help').text()).toBe('Realistic stop: cuts 1 recovering winner (-€65.00) that dipped past your cap intraday.')
    expect(verdict(wrapper).text()).toContain('minus €65.00 from 1 winner stopped out intraday')
  })

  it('distinguishes tracked winners that never hit the cap from missing MAE data', async () => {
    api.get.mockResolvedValueOnce(response({
      ...result, summary: { ...result.summary, winners_stopped_out: 0, winner_stopout_cost: 0 }
    }))
    const wrapper = await render()
    expect(wrapper.get('#mae-stop-help').text()).toBe('Realistic stop: 0 of your 3 MAE-tracked winners dipped past this cap intraday.')
    expect(verdict(wrapper).text()).toContain('minus €0.00 from 0 winners stopped out intraday')
    expect(wrapper.text()).not.toContain('Hindsight Only')
  })

  it.each([
    [0, -65, 'reduced your P&L by -€65.00', '+€0.00 saved on 0 oversized losers'],
    [1, 0, 'left your P&L unchanged', '+€65.00 saved on 1 oversized loser']
  ])('shows winner costs even with %i capped losses and a net change of %i', async (capped, delta, headline, savings) => {
    api.get.mockResolvedValueOnce(response({
      ...result,
      summary: {
        ...result.summary, trades_removed: 0, losses_capped: capped, loss_cap_savings: capped * 65,
        trades_affected: capped + 1, flipped_profitable: false, simulated_pnl: result.summary.actual_pnl + delta, delta_pnl: delta
      }
    }))
    const banner = verdict(await render())
    expect(banner.text()).toContain(headline)
    expect(banner.text()).toContain(`${savings}, minus €65.00 from 1 winner stopped out intraday.`)
  })

  it('switches stop units, applies percentage sweep points and sends only rule settings to analytics', async () => {
    const points = result.stop_sweep.points.map(pt => ({
      ...pt, percent: pt.multiplier, multiplier: null, cap_amount: null
    }))
    api.get.mockImplementation((url, { params }) => Promise.resolve(response(params.stopCapMode === 'percent' ? {
      ...result,
      notes: 'private trade text',
      rules: { ...result.rules, stop_cap_mode: 'percent', stop_cap_percent: params.stopCapPercent, stop_cap_amount: null },
      individual_rules: {
        ...result.individual_rules,
        hard_stop_cap: { ...result.individual_rules.hard_stop_cap, mode: 'percent', enabled_value: params.stopCapPercent || 3, cap_amount: null }
      },
      stop_sweep: { ...result.stop_sweep, mode: 'percent', points, optimal_stop: { ...points[1] } }
    } : result)))
    const wrapper = await render()
    const select = wrapper.get('[aria-label="Max Loss Per Trade limit"]')
    const click = async label => {
      await wrapper.findAll('button').find(b => b.text() === label).trigger('click')
      await flushPromises()
    }
    expect(current()).toMatchObject({ stopCapMode: 'fixed', stopCapMultiplier: 3, stopCapPercent: 0 })
    await select.setValue('1.5')
    track.mockClear()
    await click('% Position')
    expect(wrapper.get('[aria-label="Stop cap mode"] [aria-pressed="true"]').text()).toBe('% Position')
    expect(current()).toMatchObject({ stopCapMode: 'percent', stopCapPercent: 3, stopCapMultiplier: 0 })
    expect(select.findAll('option').map(o => o.text())).toEqual([1, 2, 3, 4, 5, 6, 8, 10].map(n => `${n}% of position`))
    expect(wrapper.text()).toContain('Limit losses to 3% of the position’s value at entry.')
    expect(wrapper.text()).not.toContain('No losing trades')
    const reality = wrapper.get('[data-testid="stop-reality-check"]')
    expect(reality.text()).toContain('Trade-Off at 3% of position')
    expect(reality.text()).toContain('Your sweet-spot cap: 5% of position')
    expect(reality.text()).not.toContain('×')
    expect(reality.findAll('tbody .badge-success')).toHaveLength(1)
    expect(reality.findAll('tbody tr')[0].text()).toContain('Active')
    await select.setValue('4')
    expect(current().stopCapPercent).toBe(4)
    await click('Apply 5% Sweet Spot')
    expect(current().stopCapPercent).toBe(5)
    expect(reality.findAll('tbody tr')[1].text()).toContain('Active')
    await click('Apply')
    expect(current().stopCapPercent).toBe(3)
    expect(track.mock.calls).toEqual([
      ['discipline_simulator_rule_changed', {
        rule: 'stopCapMode', mode: 'percent', enabled: true, limit: 3, include_mae_stopouts: true, active_rules_count: 2
      }],
      ['discipline_simulator_rule_changed', {
        rule: 'stopCapPercent', mode: 'percent', enabled: true, limit: 4, include_mae_stopouts: true, active_rules_count: 2
      }],
      ['discipline_simulator_stop_applied', { mode: 'percent', percent: 5, source: 'sweet_spot' }],
      ['discipline_simulator_stop_applied', { mode: 'percent', percent: 3, source: 'sweep_table' }]
    ])
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    expect(current()).toMatchObject({ stopCapMode: 'percent', stopCapPercent: 0, stopCapMultiplier: 0 })
    await flushPromises()
    await wrapper.findAll('button').find(b => b.text().includes('#1 Lever')).trigger('click')
    expect(current()).toMatchObject({ stopCapMode: 'percent', stopCapPercent: 3, lockoutLosses: 0 })
    await click('$ Fixed')
    expect(current()).toMatchObject({ stopCapMode: 'fixed', stopCapMultiplier: 1.5, stopCapPercent: 0 })
    expect(select.element.value).toBe('1.5')
    expect(reality.text()).toContain('3× (€90.00)')
  })

  it('advises focusing on the top non-stop lever when MAE stop-outs make all stops net negative', async () => {
    const noSweetSpot = {
      ...result,
      stop_sweep: { ...result.stop_sweep, optimal_stop: null }
    }
    api.get.mockResolvedValue(response(noSweetSpot))
    const wrapper = await render()
    expect(wrapper.text()).toContain('Tight hard stops choke too many of your winning trades')
    expect(wrapper.text()).toContain('Isolate Skip One-Off Tickers')
  })

  it('keeps results mounted without layout shift while refreshing after a rule change', async () => {
    const wrapper = await render()
    let finishRefresh
    api.get.mockImplementationOnce(() => new Promise(done => { finishRefresh = done }))
    await wrapper.get('[aria-label="Skip One-Off Tickers"]').setValue(true)
    // While the refresh is still in flight, the verdict, KPIs, and chart stay mounted
    expect(wrapper.find('[data-testid="simulator-verdict"]').exists()).toBe(true)
    expect(wrapper.find('canvas').exists()).toBe(true)
    expect(wrapper.text()).toContain('After a Loss: Same Ticker vs. Switching')
    expect(wrapper.get('[role="status"]').classes()).toContain('opacity-100')
    finishRefresh(response(result))
    await flushPromises()
    expect(wrapper.get('[role="status"]').classes()).toContain('opacity-0')
  })

  it('explains unavailable MAE coverage and clears hindsight warnings when the cap is off', async () => {
    const noMae = {
      ...result,
      summary: { ...result.summary, winners_stopped_out: 0, winner_stopout_cost: 0, mae_covered_winners: 0 },
      stop_sweep: { ...result.stop_sweep, mae_adjusted: false, mae_covered_winners: 0, mae_coverage_pct: 0 }
    }
    api.get.mockResolvedValue(response(noMae))
    const wrapper = await render()
    const label = 'Intraday MAE stop-outs unavailable (no stock or futures MAE data yet)'
    const checkbox = wrapper.get(`[aria-label="${label}"]`)
    expect(checkbox.element.disabled).toBe(true)
    expect(checkbox.element.labels[0].textContent.trim()).toBe(label)
    expect(wrapper.get('#mae-stop-help').text()).toBe('Hindsight only: no intraday stock or futures MAE data yet, so recovering winners are not deducted.')
    expectHindsightBadges(wrapper)
    expect(verdict(wrapper).text()).toContain('Closed-loss ceiling — intraday stock or futures MAE data isn’t available in this filter, so stopped-out winners aren’t deducted.')
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    await flushPromises()
    expect(wrapper.text()).not.toContain('Hindsight Only')
    expect(verdict(wrapper).text()).not.toMatch(/Max-loss cap:|Closed-loss ceiling/)
    expect(wrapper.find('#mae-stop-help').exists()).toBe(false)
    expect(checkbox.attributes('aria-describedby')).toBeUndefined()
  })

  it('ignores an older response after a rapid toggle', async () => {
    let resolve
    api.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const wrapper = await render()
    expect(track).not.toHaveBeenCalled()
    await wrapper.get('[aria-label="Skip One-Off Tickers"]').setValue(true)
    await flushPromises()
    resolve(response({ ready: false, trade_count: 2 }))
    await flushPromises()
    expect(wrapper.text()).toContain('Flips Profitable!')
    expect(track.mock.calls.map(([name]) => name)).toEqual([
      'discipline_simulator_rule_changed', 'discipline_simulator_viewed'
    ])
  })

  it('supports retry and a short history without rendering a chart', async () => {
    api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response({ ready: false, trade_count: 4 }))
    const wrapper = await render()
    expect(track).not.toHaveBeenCalled()
    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()
    expect(track.mock.calls).toEqual([['discipline_simulator_viewed', {
      ready: false, primary_instrument: null, hold_style: null, has_mae_coverage: false, flipped_profitable: false
    }]])
    expect(wrapper.text()).toContain('at least 5 closed trades')
    expect(wrapper.text()).toContain('We found 4')
    expect(wrapper.find('canvas').exists()).toBe(false)
  })
})

const up = { trades: 4, win_rate: 75, avg_pnl: 30, total_pnl: 120 }
const down = { ...bucket, total_pnl: -90 }
const open = { ...up, key: 'h09_11', label: '09:00–11:00' }
const midday = { ...down, key: 'h11_1330', label: '11:00–13:30' }
const cliff = { ...down, key: 'trades_6_10', label: 'Trades 6–10' }
const adaptive = {
  ...result,
  profile: { primary_instrument: 'stock', hold_style: 'intraday', median_hold_minutes: 18, is_option_seller: false },
  individual_rules: {
    ...result.individual_rules,
    skip_same_symbol_after_loss: { enabled_value: true, delta_pnl: 80, trades_removed: 3 },
    lock_in_big_wins: { enabled_value: 2, threshold_amount: 120, delta_pnl: 220, trades_removed: 5 }
  },
  diagnostics: {
    ...result.diagnostics,
    session_windows: { timezone: 'America/Chicago', windows: [open, midday], best_window: open, worst_window: midday },
    trade_fatigue: { buckets: [{ ...up, key: 'trades_1_2', label: 'Trades 1–2' }, cliff], cliff_bucket: cliff },
    big_win_giveback: { big_win_threshold: 120, after_normal_win: up, after_big_win: down, after_green_start: up, after_red_start: down },
    post_loss_sizing: { sized_up: down, same_size: up, sized_down: down },
    hold_asymmetry: {
      available: true, median_win_minutes: 12, median_loss_minutes: 204, loss_to_win_ratio: 17, is_option_seller: false,
      mfe_capture_winners: 4, median_mfe_capture_pct: 40, post_exit_winners: 4, ran_2x_after_exit_count: 2, ran_2x_after_exit_pct: 50
    },
    options_breakdown: { available: false }
  }
}
const optionData = {
  available: true, by_direction: { long: down, short: up }, by_hold: { intraday: up, overnight: down },
  by_dte: ['0DTE', '1–7 DTE', '8–30 DTE', '31+ DTE'].map(label => ({ ...down, label }))
}

describe('adaptive discipline simulator', () => {
  beforeEach(() => api.get.mockReset().mockResolvedValue(response(adaptive)))

  it('tracks only the allowed view fields once per mount and the updated state of each direct edit', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive,
      profile: { ...adaptive.profile, symbol: 'PRIVATE', email: 'private@example.com' },
      notes: 'private trade text'
    }))
    const wrapper = await render()
    expect(wrapper.classes()).toEqual(expect.arrayContaining(['ph-no-capture', 'ph-mask']))
    const view = ['discipline_simulator_viewed', {
      ready: true, primary_instrument: 'stock', hold_style: 'intraday', has_mae_coverage: true, flipped_profitable: true
    }]
    expect(track.mock.calls).toEqual([view])
    await wrapper.get('[aria-label="Daily Loss Lockout"]').setValue(false)
    await wrapper.get('[aria-label="Max Loss Per Trade limit"]').setValue('1.5')
    await maeCheckbox(wrapper).setValue(false)
    await wrapper.get('[aria-label="Skip One-Off Tickers"]').setValue(true)
    await wrapper.setProps({ filters: { accounts: 'private account' } })
    await flushPromises()
    expect(track.mock.calls).toEqual([
      view,
      ['discipline_simulator_rule_changed', {
        rule: 'lockoutLosses', enabled: false, limit: 2, include_mae_stopouts: true, active_rules_count: 1
      }],
      ['discipline_simulator_rule_changed', {
        rule: 'stopCapMultiplier', enabled: true, limit: 1.5, include_mae_stopouts: true, active_rules_count: 1
      }],
      ['discipline_simulator_rule_changed', {
        rule: 'includeMaeStopouts', enabled: false, limit: null, include_mae_stopouts: false, active_rules_count: 1
      }],
      ['discipline_simulator_rule_changed', {
        rule: 'excludeOneOffTickers', enabled: true, limit: null, include_mae_stopouts: false, active_rules_count: 2
      }]
    ])
    wrapper.unmount()
    await render()
    expect(track.mock.calls.filter(([name]) => name === 'discipline_simulator_viewed')).toEqual([view, view])
  })

  it('tracks one event per preset, lever or stop action without individual rule events', async () => {
    const wrapper = await render()
    track.mockClear()
    const click = label => wrapper.findAll('button').find(b => b.text().includes(label)).trigger('click')
    await click('Core Tickers Only')
    await click('All Rules Off')
    await click('Stop Tilt + Blowups')
    await click('#1 Lever')
    await click('Apply €150.00 Sweet Spot')
    expect(wrapper.findAll('tbody button').find(b => b.text() === 'Active').element.disabled).toBe(true)
    await wrapper.findAll('tbody button').find(b => b.text() === 'Apply').trigger('click')
    await flushPromises()
    expect(track.mock.calls).toEqual([
      ['discipline_simulator_preset_applied', { preset: 'fomo' }],
      ['discipline_simulator_preset_applied', { preset: 'reset' }],
      ['discipline_simulator_preset_applied', { preset: 'recommended' }],
      ['discipline_simulator_lever_isolated', { rule: 'lockInBigWinMultiplier' }],
      ['discipline_simulator_stop_applied', { mode: 'fixed', multiplier: 5, source: 'sweet_spot' }],
      ['discipline_simulator_stop_applied', { mode: 'fixed', multiplier: 3, source: 'sweep_table' }]
    ])
  })

  it('ranks all six rules, isolates each, and clears the new toggles in presets', async () => {
    const wrapper = await render()
    expect(wrapper.findAll('[role="switch"]')).toHaveLength(6)
    const reset = { lockoutLosses: 0, stopCapMultiplier: 0, excludeOneOffTickers: false, maxTradesPerDay: 0,
      skipSameSymbolAfterLoss: false, lockInBigWinMultiplier: 0 }
    const recommended = { ...reset, lockoutLosses: 2, stopCapMultiplier: 3 }
    expect(current()).toMatchObject(recommended)
    const select = wrapper.get('[aria-label="Lock In Big Wins limit"]')
    expect(select.findAll('option').map(item => item.text())).toEqual([
      '2× typical win (€120.00)', '3× typical win (€180.00)', '5× typical win (€300.00)'
    ])
    await wrapper.get('[aria-label="Skip Same Ticker After Loss"]').setValue(true)
    await wrapper.get('[aria-label="Lock In Big Wins"]').setValue(true)
    await select.setValue('5')
    expect(wrapper.text()).toContain('after a win of 5× your typical win or more')
    expect(wrapper.text()).toContain('After a big win (≥2×)')
    expect(wrapper.text()).toContain('Entries after wins of €120.00 or more')
    expect(current()).toMatchObject({ ...recommended, skipSameSymbolAfterLoss: true, lockInBigWinMultiplier: 5 })
    const buttons = wrapper.findAll('button').filter(b => b.find('.stat-value').exists())
    const ranked = [
      ['Lock In Big Wins', { lockInBigWinMultiplier: 2 }], ['Max Loss Per Trade', { stopCapMultiplier: 3 }],
      ['Skip One-Off Tickers', { excludeOneOffTickers: true }], ['Skip Same Ticker After Loss', { skipSameSymbolAfterLoss: true }],
      ['Daily Loss Lockout', { lockoutLosses: 2 }], ['Max Trades Per Day', { maxTradesPerDay: 5 }]
    ]
    expect(buttons).toHaveLength(6)
    for (const [index, [label, settings]] of ranked.entries()) {
      expect(buttons[index].text()).toContain(label)
      await buttons[index].trigger('click')
      expect(current()).toMatchObject({ ...reset, ...settings })
    }
    for (const [label, expected] of [['All Rules Off', reset], ['Stop Tilt + Blowups', recommended]]) {
      await wrapper.get('[aria-label="Skip Same Ticker After Loss"]').setValue(true)
      await wrapper.get('[aria-label="Lock In Big Wins"]').setValue(true)
      await wrapper.findAll('button').find(b => b.text() === label).trigger('click')
      expect(current()).toMatchObject(expected)
    }
  })

  it('shows the profile, highlighted session and fatigue results, giveback, sizing and exit coaching', async () => {
    const wrapper = await render()
    for (const text of [
      'Stock · Intraday (18m med)', '5. Session Edge & Trade Fatigue', 'Times shown in America/Chicago', '09:00–11:00',
      '11:00–13:30 was your weakest window at -€90.00', 'Trades 6–10 averaged -€30.00',
      '6. Euphoria, First-Trade Anchor & Post-Loss Sizing', 'After a big win (≥2×)', 'After a normal win',
      'Rest of day after green start', 'Rest of day after red start', 'Entries after wins of €120.00',
      'Sized up ≥1.5×', 'Same size', 'Sized down ≤0.67×', 'Sized-up entries after losses lost €90.00 in total',
      '7. Hold-Time Asymmetry & Exit Timing', '12m', '3.4h', '17× as long', 'Median MFE Capture', '40%',
      'Ran another +100% after exit', '50%', 'gave back over half of your open profit before exiting'
    ]) expect(wrapper.text()).toContain(text)
    expect(wrapper.findAll('article th span').map(span => span.text())).toEqual(['Best', 'Worst', 'Cliff'])
    expect(wrapper.text()).not.toContain('Options Breakdown')
    expect(wrapper.text()).not.toContain('exiting winners early')
    expect(wrapper.text()).not.toContain('kept running well past your exit')
  })

  it.each([[100, true], [85, true], [84.9, false]])('explains the single-symbol effect at %s%% concentration', async (share, visible) => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, profile: { ...adaptive.profile, dominant_symbol_share_pct: share }
    }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('Stay off a ticker after a loss until another trade closes flat or green.')
    expect(wrapper.text().includes('stopping after your first loss of the day')).toBe(visible)
  })

  it('shows multiplier choices without amounts when there are no wins or profile', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, ready: true, profile: null,
      individual_rules: {
        ...adaptive.individual_rules, lock_in_big_wins: { enabled_value: 2, threshold_amount: null, delta_pnl: 0, trades_removed: 0 }
      },
      diagnostics: {
        ...adaptive.diagnostics, big_win_giveback: { big_win_threshold: null, after_big_win: { trades: 0 } }
      }
    }))
    const wrapper = await render()
    const select = wrapper.get('[aria-label="Lock In Big Wins limit"]')
    expect(select.findAll('option').map(item => item.text())).toEqual(['2× typical win', '3× typical win', '5× typical win'])
    expect(wrapper.text()).toContain('No entries followed a big win')
    expect(wrapper.text()).toContain('You held losers')
    expect(wrapper.text()).not.toMatch(/NaN|undefined|Stock · Intraday|single-symbol account/)
  })

  it('warns about unreliable trade order for entries with identical timestamps', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, diagnostics: {
        ...adaptive.diagnostics, session_windows: { ...adaptive.diagnostics.session_windows, has_tied_entries: true }
      }
    }))
    expect((await render()).text()).toContain('Some entries share a timestamp.')
  })

  it.each([
    [3, 0, 0, 33.3, true, false],
    [4, 4, 100, 50, false, false],
    [10, 5, 50, 50, false, false],
    [5, 3, 60, 50, false, true],
    [5, 3, 60, 40, true, true]
  ])('separates giveback and runner coaching with %i winners and %i runners at %s%% and %s%% capture',
    async (sample, count, rate, capture, giveback, runner) => {
      api.get.mockResolvedValueOnce(response({
        ...adaptive, diagnostics: {
          ...adaptive.diagnostics,
          hold_asymmetry: {
            ...adaptive.diagnostics.hold_asymmetry, median_mfe_capture_pct: capture,
            post_exit_winners: sample, ran_2x_after_exit_count: count, ran_2x_after_exit_pct: rate
          }
        }
      }))
      const text = (await render()).text()
      expect(text.includes('gave back over half of your open profit before exiting')).toBe(giveback)
      expect(text.includes('kept running well past your exit')).toBe(runner)
      expect(text.includes('scaling out or using a trailing stop')).toBe(runner)
      expect(text).not.toContain('exiting winners early')
    }
  )

  it('keeps stock hold and exit coaching when short options are a minority of all trades', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, profile: { ...adaptive.profile, options_trade_count: 10, is_option_seller: true },
      diagnostics: {
        ...adaptive.diagnostics, hold_asymmetry: { ...adaptive.diagnostics.hold_asymmetry, is_option_seller: true }
      }
    }))
    const text = (await render()).text()
    expect(text).toContain('You held losers 17× as long as winners')
    expect(text).toContain('gave back over half')
    expect(text).not.toContain('credit selling and rolling')
  })

  it('recognizes credit selling, rolling and the options breakdown', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, profile: { primary_instrument: 'option', is_option_seller: true, hold_style: 'multi_day_swing', median_hold_minutes: 3024 },
      diagnostics: {
        ...adaptive.diagnostics, options_breakdown: optionData,
        hold_asymmetry: { ...adaptive.diagnostics.hold_asymmetry, is_option_seller: true }
      }
    }))
    const wrapper = await render()
    for (const text of ['Options (Seller) · Multi-day Swing (2.1d med)', 'credit selling and rolling',
      '8. Options Breakdown: Direction, DTE & Overnight', 'Long Options', 'Short Options', '0DTE',
      '1–7 DTE', '8–30 DTE', '31+ DTE', 'Intraday', 'Overnight', '0DTE contracts totaled -€90.00']) {
      expect(wrapper.text()).toContain(text)
    }
    expect(wrapper.text()).not.toContain('stayed past your planned exit')
    expect(wrapper.text()).not.toContain('exiting winners early')
  })

  it.each([[2, false, 7], [3, true, 8]])('numbers cards without gaps for %i MFE observations', async (count, visible, number) => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, diagnostics: {
        ...adaptive.diagnostics, options_breakdown: optionData,
        hold_asymmetry: { available: false, mfe_capture_winners: count, median_mfe_capture_pct: count >= 3 ? 35 : null }
      }
    }))
    const wrapper = await render()
    expect(wrapper.text().includes('Hold-Time Asymmetry')).toBe(visible)
    expect(wrapper.text()).toContain(`${number}. Options Breakdown`)
    expect(wrapper.text()).not.toContain('Ran another +100% after exit')
  })
})
