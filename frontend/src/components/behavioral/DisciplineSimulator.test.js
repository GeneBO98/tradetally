import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import { parseStrategy } from './strategyImport'
import DisciplineSimulator from './DisciplineSimulator.vue'
import { findFeatureTour } from '@/constants/featureTours'
import { selectHandle } from '@/test/baseSelect'

const track = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))
// The strategy draft and AI summary have their own tests.
vi.mock('@/composables/useBackgroundTask', async () => {
  const { ref } = await import('vue')
  return { useBackgroundTask: () => ({ running: ref(false), input: ref(null), start: vi.fn(), resume: vi.fn(), clear: vi.fn() }) }
})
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
    tilt_spiral: {
      fresh_day: bucket, after_win: { ...bucket, win_rate: 60 }, after_one_loss: bucket, after_two_plus_losses: bucket,
      comparison: { reference: 'after_win', evidence: 'strong' }
    },
    post_loss_reentry: {
      same_symbol: { ...bucket, total_pnl: -90 },
      different_symbol: { trades: 3, win_rate: 33.3, avg_pnl: 5.25, total_pnl: 15.75 },
      evidence: 'strong'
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
    journaling_balance: {
      noted_trades: 42, unnoted_trades: 38, noted_win_rate: 28.6, unnoted_win_rate: 73.7,
      winning_trades: 40, winners_noted: 12, winners_noted_pct: 30,
      losing_trades: 40, losers_noted: 30, losers_noted_pct: 75, note_gap_evidence: 'strong'
    }
  }
}
const response = data => ({ data: { data, display_currency: 'EUR' } })
const upgraded = {
  ...result,
  summary: { ...result.summary, exit_gains_added: 110, exit_upside_capped: 35, exit_trades_modified: 3 },
  best_plan: {
    available: true, mae_verified: true, flipped_profitable: true, delta_pnl: 250, simulated_pnl: 100, plans_tested: 48,
    rules: {
      lockout_losses: 3, stop_cap_mode: 'percent', stop_cap_percent: 5, stop_cap_multiplier: 0,
      include_mae_stopouts: true, exclude_one_off_tickers: true, max_trades_per_day: 8,
      skip_same_symbol_after_loss: true, lock_in_big_win_multiplier: 3
    }
  },
  exit_comparison: {
    available: true, mfe_covered_trades: 9, total_trades: 12, unit_r_amount: 90,
    models: [
      ['fixed_target', [1, 1.5, 2, 2.5, 3, 4], 2, n => `Fixed Target (${n}R)`],
      ['breakeven_stop', [0.5, 1, 1.5, 2], 1, n => `Breakeven Stop (+${n}R → breakeven)`, true],
      ['partial_scale', [1, 1.5, 2, 3], 1.5, n => `Partial Scale-Out (50% at ${n}R)`],
      ['trailing_stop', [25, 35, 50], 35, n => `Trailing Floor (${n}% max giveback)`, true]
    ].flatMap(([strategy, values, initial, label, path_caveat = false]) => values.map(param => ({
      strategy, param, label: label(param), default: param === initial, path_caveat, trades_modified: 3,
      gains_added: 110, upside_capped: 35, exit_delta_pnl: param === initial ? -25 : -10 * param, delta_pnl: 75
    })))
  }
}
const current = () => api.get.mock.calls.at(-1)[1].params
const exitTable = wrapper => wrapper.get('table[aria-labelledby="exit-comparison-heading"]')
const exitRow = (wrapper, label) => exitTable(wrapper).findAll('tbody tr').find(row => row.get('th').text().startsWith(label))
const applyExit = (wrapper, label) => exitRow(wrapper, label).get('td button').trigger('click')
const maeLabel = 'Count intraday stop-outs'
const maeCheckbox = wrapper => wrapper.get(`[aria-label="${maeLabel}"]`)
const verdict = wrapper => wrapper.get('[data-testid="simulator-verdict"]')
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
const tiltCard = wrapper => wrapper.findAll('article').find(item => item.text().includes('After wins and losses'))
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
    expect(plan.get('h3').text()).toBe('Best of 48 rule combinations tested')
    expect(plan.text()).toContain('Picked with hindsight on these same trades, so new trades will likely gain less.')
    expect(plan.element.compareDocumentPosition(presets.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(plan.text()).toContain('+€250.00 vs. actual')
    expect(plan.text()).not.toContain('-€150.00')
    expect(plan.text()).toContain('(stops checked on 3/3 winners)')
    expect(presets.classes()).toContain('segmented')
    expect(presets.get('.segment-active[aria-pressed="true"]').text()).toBe('Loss limits')
    expect(plan.text()).toContain([
      'Stop after 3 losses', 'Max 5% loss/trade', 'Skip one-off tickers', 'Max 8 trades/day',
      'Skip same ticker after loss', 'Stop after a 3× median win'
    ].join(' · '))
    await maeCheckbox(wrapper).setValue(false)
    await applyExit(wrapper, 'Partial scale-out')
    await flushPromises()
    track.mockClear()
    api.get.mockClear()
    expect(plan.text()).toContain('Applying this plan restores your recorded exits.')
    expect(plan.get('button').text()).toBe('Apply plan')
    await plan.get('button').trigger('click')
    await flushPromises()
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(current()).toMatchObject({
      lockoutLosses: 3, stopCapMode: 'percent', stopCapPercent: 5, stopCapMultiplier: 0,
      includeMaeStopouts: true, excludeOneOffTickers: true, maxTradesPerDay: 8, skipSameSymbolAfterLoss: true,
      lockInBigWinMultiplier: 3, exitStrategy: 'none'
    })
    expect(wrapper.find('#plan-title').exists()).toBe(false)
    expect(presets.find('[aria-pressed="true"]').exists()).toBe(false)
    expect(track.mock.calls).toEqual([['discipline_simulator_best_plan_applied', {
      active_rules_count: 6, mae_verified: true, flipped_profitable: true
    }]])
    await wrapper.get('[aria-label="Stop After a Big Win"]').setValue(false)
    expect(wrapper.get('[aria-labelledby="plan-title"] button').text()).toBe('Apply plan')
  })

  it.each([
    [5, 1, 5, true],
    [0, 1, 5, false],
    [5, 0, 0, false]
  ])('labels a %i%% plan with %i/%i winners covered honestly', async (percent, covered, winners, showCoverage) => {
    api.get.mockResolvedValue(response({
      ...upgraded,
      summary: { ...upgraded.summary, mae_covered_winners: covered, total_winners: winners },
      best_plan: { ...upgraded.best_plan, rules: { ...upgraded.best_plan.rules, stop_cap_percent: percent } }
    }))
    const plan = (await render()).get('[aria-labelledby="plan-title"]')
    expect(plan.text().includes('stops checked on')).toBe(showCoverage)
    if (showCoverage) expect(plan.text()).toContain('1/5 winners')
  })

  it('explains excluded stops and disables exits when coverage is missing', async () => {
    api.get.mockResolvedValue(response({
      ...result, best_plan: { available: false, stop_excluded_for_low_mae: true },
      exit_comparison: { available: false, mfe_covered_trades: 0, total_trades: 12 }
    }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('No tested plan beat your actual P&L.')
    expect(wrapper.text()).toContain('fewer than 20% of your winners')
    expect(wrapper.text()).not.toContain('Apply plan')
    expect(wrapper.find('[aria-label$="threshold"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('No recorded peak profits for stocks or futures.')
    expect(wrapper.find('table[aria-labelledby="exit-comparison-heading"]').exists()).toBe(false)
  })

  it.each(['Breakeven stop', 'Trailing profit floor'])('flags %s alongside the stop limitation in one warning', async label => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    await maeCheckbox(wrapper).setValue(false)
    await applyExit(wrapper, label)
    await flushPromises()
    expect(verdict(wrapper).text().match(/Best case\./g)).toHaveLength(1)
    expect(verdict(wrapper).text()).toContain('Intraday stop-outs are off.')
    expect(verdict(wrapper).text()).toContain('We can’t verify whether the exit triggered')
    await applyExit(wrapper, 'Fixed target')
    await flushPromises()
    expect(verdict(wrapper).text()).not.toContain('whether the exit triggered')
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    expect(wrapper.text()).toContain('1R = your €30.00 median loss (yardstick only — no stop-loss is simulated)')
  })

  it('keeps the exit table as the control when no tested exit changed a trade', async () => {
    const models = upgraded.exit_comparison.models.map(model => ({ ...model, trades_modified: 0 }))
    api.get.mockResolvedValue(response({
      ...upgraded, exit_comparison: { ...upgraded.exit_comparison, models }
    }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('None of the tested exits changed a trade.')
    await applyExit(wrapper, 'Fixed target')
    expect(current()).toMatchObject({ exitStrategy: 'fixed_target', exitParam: 2 })
  })

  it('flags thin peak-profit coverage and offers recorded exits when no rows can be shown', async () => {
    api.get.mockResolvedValue(response({ ...upgraded, exit_comparison: { ...upgraded.exit_comparison, available: false, mfe_covered_trades: 3 } }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('3/12 trades have peak profit data, too few for a reliable comparison.')
    await applyExit(wrapper, 'Fixed target')
    await flushPromises()
    api.get.mockResolvedValue(response({ ...upgraded, exit_comparison: { ...upgraded.exit_comparison, models: [] } }))
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    await flushPromises()
    expect(wrapper.find('table[aria-labelledby="exit-comparison-heading"]').exists()).toBe(false)
    await wrapper.findAll('button').find(b => b.text() === 'Use recorded exits').trigger('click')
    expect(current().exitStrategy).toBe('none')
  })

  it('keeps an active exit visible and removable when the new range has no peak-profit data', async () => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    await applyExit(wrapper, 'Fixed target')
    await flushPromises()
    api.get.mockResolvedValue(response({ ...upgraded, exit_comparison: { available: false, mfe_covered_trades: 0, total_trades: 12, models: [] } }))
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    await flushPromises()
    expect(wrapper.text()).toContain('Fixed target at 2R')
    expect(wrapper.text()).not.toContain('No recorded peak profits')
    await wrapper.findAll('button').find(b => b.text() === 'Use recorded exits').trigger('click')
    await flushPromises()
    expect(current().exitStrategy).toBe('none')
    expect(wrapper.text()).toContain('No recorded peak profits for stocks or futures.')
    expect(wrapper.findAll('button').some(b => b.text() === 'Use recorded exits')).toBe(false)
  })

  it('previews thresholds per row, applies once per action and keeps the comparison mounted during replays', async () => {
    api.get.mockResolvedValue(response(upgraded))
    const wrapper = await render()
    expect(wrapper.find('[aria-label="Profit-taking exit strategy"]').exists()).toBe(false)
    const table = exitTable(wrapper)
    const rows = table.findAll('tbody tr')
    const strategyLabel = row => row.get('th').text().replace(row.find('th button').exists() ? row.get('th button').text() : '', '').trim()
    expect(rows.map(strategyLabel)).toEqual([
      'Your recorded exits', 'Fixed target', 'Breakeven stop*', 'Partial scale-out (50%)', 'Trailing profit floor*'
    ])
    expect(table.findAll('thead th').slice(4, 6).map(cell => cell.text())).toEqual(['Exit Impact', 'Apply exit'])
    expect(rows[0].get('td button').text()).toBe('Active')
    expect(rows[1].findAll('td').slice(3, 5).map(cell => cell.text())).toEqual(['-€25.00', 'Apply'])
    expect(wrapper.text()).toContain('*Best case.')
    expect(wrapper.text()).toContain('1R = your €90.00 stop cap')
    const fixed = selectHandle(rows[1])
    expect(fixed.labels()).toEqual(['at 1R', 'at 1.5R', 'at 2R', 'at 2.5R', 'at 3R', 'at 4R'])
    expect(fixed.value).toBe(2)
    track.mockClear()
    api.get.mockClear()
    await fixed.setValue(3)
    expect(rows[1].findAll('td')[3].text()).toBe('-€30.00')
    expect(api.get).not.toHaveBeenCalled()
    await rows[1].get('td button').trigger('click')
    await flushPromises()
    expect(current()).toMatchObject({ exitStrategy: 'fixed_target', exitParam: 3 })
    expect(rows[1].get('td button').text()).toBe('Active')
    expect(rows[1].get('td button').element.disabled).toBe(true)
    expect(rows[0].get('td button').text()).toBe('Apply')
    expect(wrapper.text()).toContain('Fixed target at 3R')
    expect(wrapper.text()).not.toContain('upside given up')
    await fixed.setValue(2.5)
    await fixed.setValue(2.5)
    expect(current()).toMatchObject({ exitStrategy: 'fixed_target', exitParam: 2.5 })
    await rows[2].get('td button').trigger('click')
    expect(wrapper.text()).toContain('Winners that returned to breakeven stay unchanged')
    expect(fixed.value).toBe(2.5)
    await rows[3].get('td button').trigger('click')
    expect(wrapper.text()).toContain('Exit half at +1.5R')
    let finish
    api.get.mockImplementationOnce(() => new Promise(done => { finish = done }))
    await rows[4].get('td button').trigger('click')
    expect(current()).toMatchObject({ exitStrategy: 'trailing_stop', exitParam: 35, lockoutLosses: 2, stopCapMultiplier: 3 })
    expect(wrapper.text()).toContain('keeping at least 65%')
    expect(wrapper.text()).toContain('Updating…')
    expect(exitTable(wrapper).element).toBe(table.element)
    expect(wrapper.find('canvas').exists()).toBe(true)
    finish(response(upgraded))
    await flushPromises()
    expect(rows[4].get('td button').text()).toBe('Active')
    await rows[0].get('td button').trigger('click')
    expect(current().exitStrategy).toBe('none')
    expect(track.mock.calls).toEqual([
      ['discipline_simulator_exit_changed', { strategy: 'fixed_target', param: 3 }],
      ['discipline_simulator_exit_changed', { strategy: 'fixed_target', param: 2.5 }],
      ['discipline_simulator_exit_changed', { strategy: 'breakeven_stop', param: 1 }],
      ['discipline_simulator_exit_changed', { strategy: 'partial_scale', param: 1.5 }],
      ['discipline_simulator_exit_changed', { strategy: 'trailing_stop', param: 35 }],
      ['discipline_simulator_exit_changed', { strategy: 'none', param: null }]
    ])
    await rows[1].get('td button').trigger('click')
    await wrapper.findAll('button').find(b => b.text() === 'All off').trigger('click')
    expect(current().exitStrategy).toBe('none')
  })

  it('puts a single replay result before controls and keeps comparisons closed by default', async () => {
    const wrapper = await render()
    expect(verdict(wrapper).element.compareDocumentPosition(wrapper.get('[role="switch"]').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(wrapper.findAll('details').every(detail => !detail.element.open)).toBe(true)
    expect(wrapper.get('[aria-label="Max Trades Per Day limit"]').isVisible()).toBe(false)
    expect(wrapper.get('[aria-label="Daily Loss Lockout limit"]').isVisible()).toBe(true)
    for (const text of [
      'Actual P&L', '-€150.00', 'With rules', '€50.00', 'Flips Profitable!', '+€200.00',
      '3 skipped · 1 loss capped · 1 winner stopped', 'Profit Factor 0.7 → 1.1',
      '3× (€90.00)',
      'Each amount is that rule on its own, not added to the others. Select an amount to test only that rule.', 'Compare stop sizes',
      '3/3 winners checked', '+€220.00', '-€65.00',
      'Best stop alone · 5× (€150.00) · +€180.00', 'Apply 5× (€150.00)',
      'After wins and losses', 'After 2+ losses in a row',
      'Core vs. one-off tickers', 'Largest loss vs. largest win', '2.45×',
      'Reversals and journal notes', '5 losing stock trades checked against intraday prices',
      'Up by at least half the eventual loss first', '3 (60%)', 'Up by at least the full eventual loss (+1R) first', '1 (20%)',
      '42 of 80 trades have a note', 'Winning trades with a note', '12 of 40', 'Losing trades with a note', '30 of 40',
      'Your losing trades get a note more often than your winning ones (75% vs. 30%). Notes on winners show what to repeat.',
      '33.3% win rate after 2+ losses (3 trades) vs. 60% after a win.'
    ]) {
      expect(wrapper.text()).toContain(text)
    }
    const chart = wrapper.getComponent({ name: 'Line' })
    expect(chart.props('data').datasets.map(d => d.data)).toEqual([[-150], [50]])
    expect([25000, 0.5].map(chart.props('options').scales.y.ticks.callback)).toEqual(['€25,000', '€0.50'])
  })

  it('compares post-loss targets below the streaks and states a strong gap with its counts in display currency', async () => {
    const wrapper = await render()
    const section = tiltCard(wrapper).get('section')
    expect(section.get('h4').text()).toBe('After a loss: same ticker vs. switching')
    expect(section.get('p').text()).toBe(
      'Same-ticker re-entries after a loss averaged -€30.00 across 3 trades, below +€5.25 when you switched tickers (3 trades).'
    )
    expect(reentryTable(wrapper)).toEqual([
      ['Post-Loss Target', 'Trades', 'Win Rate', 'Avg P&L', 'Total P&L'],
      ['Same ticker as the loss', '3', '33.3%', '-€30.00', '-€90.00'],
      ['Switched to a different ticker', '3', '33.3%', '+€5.25', '+€15.75']
    ])
  })

  it('states the opposite gap without praise and hedges a weak one', async () => {
    const { same_symbol, different_symbol } = result.diagnostics.post_loss_reentry
    const better = await renderReentry({ same_symbol: different_symbol, different_symbol: same_symbol, evidence: 'strong' })
    expect(tiltCard(better).get('section p').text()).toBe(
      'Same-ticker re-entries after a loss averaged +€5.25 across 3 trades, above -€30.00 when you switched tickers (3 trades).'
    )
    const weak = await renderReentry({ same_symbol, different_symbol, evidence: 'weak' })
    expect(tiltCard(weak).get('section p').text()).toMatch(/below \+€5\.25 when you switched tickers \(3 trades\)\. The evidence for this is limited, so it could be chance\.$/)
    for (const wrapper of [better, weak]) expect(wrapper.text()).not.toMatch(/revenge|composed/i)
  })

  it.each([['none'], [undefined]])('draws no conclusion from the re-entry table when its evidence is %s', async evidence => {
    const { same_symbol, different_symbol } = result.diagnostics.post_loss_reentry
    const wrapper = await renderReentry({ same_symbol, different_symbol, evidence })
    expect(tiltCard(wrapper).get('section p').text()).toBe('No clear difference between the two groups so far.')
    expect(wrapper.text()).not.toMatch(/revenge|composed|Not enough trades to compare/i)
    expect(reentryTable(wrapper)).toHaveLength(3)
  })

  it('leaves the re-entry sentence out when one group has no trades', async () => {
    const { same_symbol } = result.diagnostics.post_loss_reentry
    const wrapper = await renderReentry({ same_symbol, different_symbol: { trades: 0, win_rate: 0, avg_pnl: 0, total_pnl: 0 }, evidence: 'none' })
    expect(tiltCard(wrapper).get('section').find('p').exists()).toBe(false)
  })

  it.each([
    ['weak', '33.3% win rate after 2+ losses (3 trades) vs. 60% after a win. The evidence for this is limited, so it could be chance.'],
    ['none', '3 trades entered after 2+ losses: no clear difference in win rate from trades after a win.'],
    [undefined, '3 trades entered after 2+ losses: no clear difference in win rate from your first trades of the day.']
  ])('words the losing-streak header by its %s evidence', async (evidence, text) => {
    const tilt = result.diagnostics.tilt_spiral
    api.get.mockResolvedValueOnce(response({
      ...result, diagnostics: { ...result.diagnostics, tilt_spiral: { ...tilt, comparison: evidence && { reference: 'after_win', evidence } } }
    }))
    expect((await render()).text()).toContain(text)
  })

  it.each([
    // 494 of 499 trades have a note: nothing to say about balance.
    [{ noted_trades: 494, unnoted_trades: 5, winning_trades: 290, winners_noted: 290, winners_noted_pct: 100,
      losing_trades: 209, losers_noted: 204, losers_noted_pct: 97.6, note_gap_evidence: 'none' }, null],
    [{ noted_trades: 18, unnoted_trades: 12, winning_trades: 15, winners_noted: 6, winners_noted_pct: 40,
      losing_trades: 15, losers_noted: 12, losers_noted_pct: 80, note_gap_evidence: 'weak' },
    'Your losing trades get a note more often than your winning ones (80% vs. 40%). Notes on winners show what to repeat. The evidence for this is limited, so it could be chance.'],
    [{ noted_trades: 110, unnoted_trades: 90, winning_trades: 100, winners_noted: 80, winners_noted_pct: 80,
      losing_trades: 100, losers_noted: 30, losers_noted_pct: 30, note_gap_evidence: 'strong' },
    'Your winning trades get a note more often than your losing ones (80% vs. 30%). Notes on losers show what to change.']
  ])('states a journal gap only as far as its evidence goes', async (journaling_balance, finding) => {
    api.get.mockResolvedValueOnce(response({ ...result, diagnostics: { ...result.diagnostics, journaling_balance } }))
    const wrapper = await render()
    const card = wrapper.findAll('article').find(item => item.text().includes('Journal note balance'))
    expect(card.text()).toContain(`${journaling_balance.noted_trades} of ${journaling_balance.noted_trades + journaling_balance.unnoted_trades} trades have a note`)
    expect(card.text()).toContain(`${journaling_balance.losers_noted} of ${journaling_balance.losing_trades}`)
    expect(card.find('.callout-info').exists()).toBe(Boolean(finding))
    if (finding) expect(card.get('.callout-info').text()).toBe(finding)
    expect(wrapper.text()).not.toContain('You mostly write notes after losses')
  })

  it('hides the re-entry table when neither group has trades', async () => {
    const empty = { trades: 0, win_rate: 0, avg_pnl: 0, total_pnl: 0 }
    const wrapper = await renderReentry({ same_symbol: empty, different_symbol: empty })
    expect(tiltCard(wrapper).find('section').exists()).toBe(false)
  })

  it('keeps the original streak table for legacy diagnostics without re-entry data', async () => {
    const wrapper = await renderReentry(undefined)
    expect(wrapper.text()).toContain('After 2+ losses in a row')
    expect(wrapper.text()).not.toContain('After a loss: same ticker vs. switching')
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
    await wrapper.findAll('button').find(b => b.text().includes('Apply 5× (€150.00)')).trigger('click')
    expect(current().stopCapMultiplier).toBe(5)

    await wrapper.get('[aria-label="Daily Loss Lockout"]').setValue(false)
    expect(current().lockoutLosses).toBe(0)
    await selectHandle(wrapper, '[aria-label="Max Loss Per Trade limit"]').setValue(1.5)
    expect(current().stopCapMultiplier).toBe(1.5)
    await wrapper.get('[aria-label="Max Trades Per Day"]').setValue(true)
    expect(current().maxTradesPerDay).toBe(5)

    await wrapper.findAll('button').find(b => b.text().trim() === 'Skip one-offs').trigger('click')
    expect(current()).toMatchObject({ lockoutLosses: 0, stopCapMultiplier: 0, excludeOneOffTickers: true, maxTradesPerDay: 0 })

    // Clicking the best standalone result (Max Loss Per Trade) isolates only that rule
    await wrapper.findAll('button').find(b => b.find('.badge-success').exists()).trigger('click')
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
    expect(checkbox.element.labels[0].textContent).toContain(maeLabel)
    expect(verdict(wrapper).text()).toContain('Stops saved €310.00 on losses and cost €155.00 on recovering winners.')
    expect(verdict(wrapper).text()).not.toContain('Best case.')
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
    expect(verdict(wrapper).text()).toContain('Intraday stop-outs are off.')
    expect(verdict(wrapper).text()).toContain('€115.00')
    expect(verdict(wrapper).text()).toContain('Some winners may have hit the stop before recovering.')
    await checkbox.setValue(true)
    await flushPromises()
    expect(verdict(wrapper).text()).not.toContain('Best case.')
    expect(verdict(wrapper).text()).toContain('cost €65.00 on recovering winners')
  })

  it('distinguishes tracked winners that never hit the cap from missing MAE data', async () => {
    api.get.mockResolvedValueOnce(response({
      ...result, summary: { ...result.summary, winners_stopped_out: 0, winner_stopout_cost: 0 }
    }))
    const wrapper = await render()
    expect(wrapper.text()).toContain('3/3 winners checked')
    expect(verdict(wrapper).text()).not.toContain('on recovering winners')
    expect(verdict(wrapper).text()).not.toContain('Best case.')
  })

  it.each([
    [0, -65, '-€65.00', '€0.00'],
    [1, 0, '€0.00', '€65.00']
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
    expect(banner.text()).toContain(`Stops saved ${savings} on losses and cost €65.00 on recovering winners.`)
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
    const select = selectHandle(wrapper, '[aria-label="Max Loss Per Trade limit"]')
    const click = async label => {
      await wrapper.findAll('button').find(b => b.text() === label).trigger('click')
      await flushPromises()
    }
    expect(current()).toMatchObject({ stopCapMode: 'fixed', stopCapMultiplier: 3, stopCapPercent: 0 })
    await select.setValue(1.5)
    track.mockClear()
    await click('% Position')
    expect(wrapper.get('[aria-label="Stop cap mode"] [aria-pressed="true"]').text()).toBe('% Position')
    expect(current()).toMatchObject({ stopCapMode: 'percent', stopCapPercent: 3, stopCapMultiplier: 0 })
    expect(select.labels()).toEqual([1, 2, 3, 4, 5, 6, 8, 10].map(n => `${n}% of position`))
    expect(wrapper.text()).toContain('Limit losses to 3% of the position’s value at entry.')
    expect(wrapper.text()).not.toContain('No losing trades')
    const reality = wrapper.get('[data-testid="stop-reality-check"]')
    expect(reality.text()).toContain('3% of position')
    expect(reality.text()).toContain('Best stop alone · 5% of position')
    expect(reality.text()).not.toContain('×')
    expect(reality.findAll('tbody .badge-success')).toHaveLength(1)
    expect(reality.findAll('tbody tr')[0].text()).toContain('Active')
    await select.setValue(4)
    expect(current().stopCapPercent).toBe(4)
    await click('Apply 5% of position')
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
    await wrapper.findAll('button').find(b => b.find('.badge-success').exists()).trigger('click')
    expect(current()).toMatchObject({ stopCapMode: 'percent', stopCapPercent: 3, lockoutLosses: 0 })
    await click('Median loss')
    expect(current()).toMatchObject({ stopCapMode: 'fixed', stopCapMultiplier: 1.5, stopCapPercent: 0 })
    expect(select.value).toBe(1.5)
    expect(reality.text()).toContain('3× (€90.00)')
  })

  it('advises focusing on the top non-stop lever when MAE stop-outs make all stops net negative', async () => {
    const noSweetSpot = {
      ...result,
      stop_sweep: { ...result.stop_sweep, optimal_stop: null }
    }
    api.get.mockResolvedValue(response(noSweetSpot))
    const wrapper = await render()
    expect(wrapper.text()).toContain('None of the tested stops improved P&L.')
    expect(wrapper.text()).toContain('Test Skip One-Off Tickers alone')
  })

  it('keeps results mounted without layout shift while refreshing after a rule change', async () => {
    const wrapper = await render()
    let finishRefresh
    api.get.mockImplementationOnce(() => new Promise(done => { finishRefresh = done }))
    await wrapper.get('[aria-label="Skip One-Off Tickers"]').setValue(true)
    // While the refresh is still in flight, the verdict, KPIs, and chart stay mounted
    expect(wrapper.find('[data-testid="simulator-verdict"]').exists()).toBe(true)
    expect(wrapper.find('canvas').exists()).toBe(true)
    expect(wrapper.text()).toContain('After a loss: same ticker vs. switching')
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
    expect(wrapper.find(`[aria-label="${maeLabel}"]`).exists()).toBe(false)
    expect(verdict(wrapper).text()).toContain('Intraday data is missing for winners.')
    expect(verdict(wrapper).text()).toContain('Some winners may have hit the stop before recovering.')
    await wrapper.get('[aria-label="Max Loss Per Trade"]').setValue(false)
    await flushPromises()
    expect(verdict(wrapper).text()).not.toContain('Best case.')
    expect(verdict(wrapper).text()).not.toContain('Intraday data is missing')
  })

  it('ignores an older response after a rapid toggle', async () => {
    const wrapper = await render()
    let resolve
    api.get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const toggle = wrapper.get('[aria-label="Skip One-Off Tickers"]')
    await toggle.setValue(true)
    await toggle.setValue(false)
    await flushPromises()
    resolve(response({ ready: false, trade_count: 2 }))
    await flushPromises()
    expect(wrapper.text()).toContain('Flips Profitable!')
    expect(track.mock.calls.map(([name]) => name)).toEqual([
      'discipline_simulator_viewed', 'discipline_simulator_rule_changed', 'discipline_simulator_rule_changed'
    ])
  })

  it('offers the rules ported from the Analytics card only when the history supports them and flags hindsight picks', async () => {
    const plain = await render()
    for (const label of ['Entry Cutoff', 'Skip Tagged Trades', 'Skip Broken-Playbook Trades', 'Skip Worst Symbol', 'Skip Worst Hour']) {
      expect(plain.find(`[aria-label="${label}"]`).exists()).toBe(false)
    }
    plain.unmount()

    api.get.mockResolvedValue(response({
      ...result,
      diagnostics: { ...result.diagnostics, session_windows: { timezone: 'America/New_York', windows: [] } },
      individual_rules: {
        ...result.individual_rules,
        entry_cutoff: { enabled_value: 660, values: [600, 630, 660, 690], delta_pnl: 30, trades_removed: 4 },
        skip_tag: {
          enabled_value: 'fomo', delta_pnl: 190, trades_removed: 2,
          options: [{ tag: 'fomo', trade_count: 2, delta_pnl: 190 }, { tag: 'setup', trade_count: 2, delta_pnl: -400 }]
        },
        skip_broken_playbook: { reviewed_trades: 2, broken_trades: 1, score_threshold: 70, delta_pnl: 150, trades_removed: 1 },
        skip_worst_symbol: { symbol: 'TSLA', trade_count: 2, total_pnl: -600, delta_pnl: 600, trades_removed: 2 },
        skip_worst_hour: { hour: 15, trade_count: 2, total_pnl: -600, delta_pnl: 600, trades_removed: 2 }
      }
    }))
    track.mockClear()
    const wrapper = await render()
    expect(wrapper.get('[data-tour="what-if-simulator"]').attributes('data-tour-empty')).toBe('false')
    expect(wrapper.text()).toContain('Skip entries from 15:00–16:00 (America/New York), your weakest entry hour (2 trades, -€600.00).')
    expect(wrapper.findAll('.badge-warning').map(badge => badge.text())).toEqual(['Hindsight', 'Hindsight'])
    // The hindsight picks gain the most by construction, so the top rule is the best real rule.
    const top = wrapper.findAll('button').find(b => b.find('.badge-success').exists())
    expect(top.attributes('aria-label')).toContain('Skip Tagged Trades')
    expect(selectHandle(wrapper, '[aria-label="Entry Cutoff limit"]').labels()).toEqual(['10:00', '10:30', '11:00', '11:30'])
    expect(selectHandle(wrapper, '[aria-label="Skip Tagged Trades limit"]').labels())
      .toEqual(['#fomo · 2 trades · +€190.00', '#setup · 2 trades · -€400.00'])

    expect(wrapper.find('[data-testid="hindsight-note"]').exists()).toBe(false)
    await wrapper.get('[aria-label="Skip Worst Symbol"]').setValue(true)
    await wrapper.get('[aria-label="Skip Worst Hour"]').setValue(true)
    expect(verdict(wrapper).get('[data-testid="hindsight-note"]').text())
      .toBe('Hindsight. Skip Worst Symbol and Skip Worst Hour are picked with hindsight on these same trades, so new trades will likely gain less.')
    await wrapper.get('[aria-label="Entry Cutoff"]').setValue(true)
    await wrapper.get('[aria-label="Skip Tagged Trades"]').setValue(true)
    await selectHandle(wrapper, '[aria-label="Skip Tagged Trades limit"]').setValue('setup')
    await wrapper.get('[aria-label="Skip Broken-Playbook Trades"]').setValue(true)
    expect(current()).toMatchObject({
      entryCutoffMinute: 660, skipTag: 'setup', skipBrokenPlaybook: true, skipWorstSymbol: true, skipWorstHour: true
    })
    const changes = track.mock.calls.filter(([name]) => name === 'discipline_simulator_rule_changed').map(([, payload]) => payload)
    expect(changes.map(change => [change.rule, change.limit])).toEqual([
      ['skipWorstSymbol', null], ['skipWorstHour', null], ['entryCutoffMinute', 660], ['skipTag', null], ['skipTag', null], ['skipBrokenPlaybook', null]
    ])
    expect(JSON.stringify(track.mock.calls)).not.toMatch(/TSLA|setup|fomo/)

    await wrapper.findAll('button').find(b => b.text().trim() === 'All off').trigger('click')
    expect(current()).toMatchObject({
      entryCutoffMinute: 0, skipTag: null, skipBrokenPlaybook: false, skipWorstSymbol: false, skipWorstHour: false
    })
  })

  it('supports retry and a short history without rendering a chart', async () => {
    api.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response({ ready: false, trade_count: 4 }))
    const wrapper = await render()
    // The tour falls back to its text while there is nothing to spotlight.
    expect(wrapper.get('[data-tour="what-if-simulator"]').attributes('data-tour-empty')).toBe('true')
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
const open = { ...up, key: 'h09_11', label: '09:00–11:00', evidence: 'strong', vs_rest: 'higher' }
const midday = { ...down, key: 'h11_1330', label: '11:00–13:30', evidence: 'strong', vs_rest: 'lower' }
const cliff = { ...down, key: 'trades_6_10', label: 'Trades 6–10', evidence: 'strong', vs_rest: 'lower' }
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
    big_win_giveback: {
      big_win_threshold: 120, after_normal_win: up, after_big_win: down, after_green_start: up, after_red_start: down,
      big_win_evidence: 'strong', start_evidence: 'none'
    },
    post_loss_sizing: { sized_up: down, same_size: up, sized_down: down, sized_up_evidence: 'strong', sized_up_vs_same: 'lower' },
    hold_asymmetry: {
      available: true, median_win_minutes: 12, median_loss_minutes: 204, loss_to_win_ratio: 17, is_option_seller: false,
      mfe_capture_winners: 4, median_mfe_capture_pct: 40, post_exit_winners: 4, ran_2x_after_exit_count: 2, ran_2x_after_exit_pct: 50,
      hold_evidence: 'strong', capture_evidence: 'strong', runner_evidence: 'none'
    },
    options_breakdown: { available: false }
  }
}
const optionData = {
  available: true, by_direction: { long: down, short: up }, by_hold: { intraday: up, overnight: down },
  by_dte: ['0DTE', '1–7 DTE', '8–30 DTE', '31+ DTE'].map(label => ({ ...down, label, evidence: 'strong', vs_rest: 'lower' })),
  overnight_evidence: 'none'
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
    await selectHandle(wrapper, '[aria-label="Max Loss Per Trade limit"]').setValue(1.5)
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
    await click('Skip one-offs')
    await click('All off')
    await click('Loss limits')
    await wrapper.get('button[aria-label^="Test only Stop After a Big Win"]').trigger('click')
    await click('Apply 5× (€150.00)')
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
    const select = selectHandle(wrapper, '[aria-label="Stop After a Big Win limit"]')
    expect(select.labels()).toEqual([
      '2× typical win (€120.00)', '3× typical win (€180.00)', '5× typical win (€300.00)'
    ])
    await wrapper.get('[aria-label="Skip Same Ticker After Loss"]').setValue(true)
    await wrapper.get('[aria-label="Stop After a Big Win"]').setValue(true)
    await select.setValue(5)
    expect(wrapper.text()).toContain('after a win of 5× your typical win or more')
    expect(wrapper.text()).toContain('After a big win (≥2×)')
    expect(wrapper.text()).toContain('Entries after wins of €120.00 or more averaged -€30.00 across 3 trades, against +€30.00 after a normal win.')
    expect(current()).toMatchObject({ ...recommended, skipSameSymbolAfterLoss: true, lockInBigWinMultiplier: 5 })
    const buttons = wrapper.findAll('button[aria-label^="Test only"]')
    const ranked = [
      ['Stop After a Big Win', { lockInBigWinMultiplier: 2 }], ['Max Loss Per Trade', { stopCapMultiplier: 3 }],
      ['Skip One-Off Tickers', { excludeOneOffTickers: true }], ['Skip Same Ticker After Loss', { skipSameSymbolAfterLoss: true }],
      ['Daily Loss Lockout', { lockoutLosses: 2 }], ['Max Trades Per Day', { maxTradesPerDay: 5 }]
    ]
    expect(buttons).toHaveLength(6)
    expect(buttons.find(b => b.find('.badge-success').exists()).attributes('aria-label')).toContain(ranked[0][0])
    for (const [label, settings] of ranked) {
      await buttons.find(b => b.attributes('aria-label').includes(label)).trigger('click')
      expect(current()).toMatchObject({ ...reset, ...settings })
    }
    for (const [label, expected] of [['All off', reset], ['Loss limits', recommended]]) {
      await wrapper.get('[aria-label="Skip Same Ticker After Loss"]').setValue(true)
      await wrapper.get('[aria-label="Stop After a Big Win"]').setValue(true)
      await wrapper.findAll('button').find(b => b.text() === label).trigger('click')
      expect(current()).toMatchObject(expected)
    }
  })

  it('shows the profile, highlighted session and fatigue results, giveback, sizing and exit coaching', async () => {
    const wrapper = await render()
    for (const text of [
      'Stock · Intraday (18m med)', 'Session edge and trade fatigue', 'Times shown in America/Chicago', '09:00–11:00',
      '11:00–13:30 was your weakest window: -€90.00 across 3 trades, below the rest of your day.',
      'Trades 6–10 averaged -€30.00 each across 3 trades, below your earlier trades of the day.',
      'Wins and position sizing', 'After a big win (≥2×)', 'After a normal win',
      'Rest of day after green start', 'Rest of day after red start', 'Entries after wins of €120.00',
      'Sized up ≥1.5×', 'Same size', 'Sized down ≤0.67×',
      '3 entries sized up 1.5× or more after a loss averaged -€30.00 each, against +€30.00 for 4 same-size entries: a lower return on position size. Check those entries against your sizing plan.',
      'Stop After a Big Win at 2× shows how ending the session there would have changed your result.',
      'Holding time and exits', '12m', '3.4h', 'Your median losing hold was 17× your median winning hold.',
      'Median share of peak profit kept', '40%', 'Ran another +100% after exit', '50%',
      'Most of your 4 measured winners gave back over half of their peak open profit before the exit.'
    ]) expect(wrapper.text()).toContain(text)
    expect(wrapper.text()).not.toMatch(/could be chance|stayed past your planned exit|to recover a loss/)
    expect(wrapper.findAll('article th span').map(span => span.text())).toEqual(['Best', 'Worst', 'Cliff'])
    expect(wrapper.text()).not.toContain('Options breakdown')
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
    const select = selectHandle(wrapper, '[aria-label="Stop After a Big Win limit"]')
    expect(select.labels()).toEqual(['2× typical win', '3× typical win', '5× typical win'])
    expect(wrapper.text()).not.toContain('Big-win giveback and first-trade start')
    expect(wrapper.text()).toContain('Your median losing hold was 17×')
    expect(wrapper.text()).not.toMatch(/NaN|undefined|Stock · Intraday|single-symbol account/)
  })

  it.each([null, { findings: 1, available: true }])('anchors the tour to the visible Patterns toggle with summary %j', async pattern_summary => {
    api.get.mockResolvedValueOnce(response({ ...result, pattern_summary }))
    const wrapper = await render()
    const [step] = findFeatureTour('2026-12-simulator-ai-summary').steps
    const targets = wrapper.findAll(`[data-tour="${step.target}"]`)
    expect(targets).toHaveLength(1)
    const toggle = targets[0]
    expect(toggle.element.tagName).toBe('SUMMARY')
    expect(toggle.element.parentElement.open).toBe(false)
    expect(toggle.text()).toContain('Patterns in your actual trades')
    expect(step.targetRequiresInteraction).toBeFalsy()
  })

  it('keeps the AI summary on the displayed trades while the full filter selection refreshes', async () => {
    const wrapper = await render()
    expect(wrapper.find('[data-summary-write]').exists()).toBe(false)

    api.get.mockResolvedValueOnce(response({
      ...result, pattern_summary: { key: 'k1', findings: 1, available: true, reason: null, cost: 0, items: null }
    }))
    const offered = await render()
    const block = offered.getComponent({ name: 'PatternSummary' })
    expect(block.element.closest('details').textContent).toContain('Patterns in your actual trades')
    expect(block.text()).toContain('AI can explain the 1 pattern below that passed the evidence check and suggest what to test.')
    const previous = { startDate: '2026-01-01', accounts: 'A,B' }
    expect(block.props('filters')).toEqual(previous)
    let finish
    api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await offered.setProps({ filters: {
      accounts: ['C', 'D'], symbol: 'SPY', symbolExact: true, side: 'long', tags: ['plan', 'trend'],
      strategies: 'Momentum', setups: ['Gap'], sectors: [], brokers: 'IBKR', instrumentTypes: ['stock'],
      daysOfWeek: [1, 3], market_sessions: ['regular'], minPnl: 0, maxPnl: null, hasNews: 'false',
      playbook_review: 'reviewed', endDate: ''
    } })
    const expected = {
      accounts: 'C,D', symbol: 'SPY', symbolExact: 'true', side: 'long', tags: 'plan,trend',
      strategies: 'Momentum', setups: 'Gap', brokers: 'IBKR', instrumentTypes: 'stock',
      daysOfWeek: '1,3', market_sessions: 'regular', minPnl: '0', hasNews: 'false', playbook_review: 'reviewed'
    }
    expect(current()).toMatchObject({ ...expected, lockoutLosses: 2 })
    expect(block.props('filters')).toEqual(previous)
    finish(response({ ...result, pattern_summary: { key: 'k2', findings: 1, available: true } }))
    await flushPromises()
    expect(block.props('filters')).toEqual(expected)
    await offered.setProps({ filters: {} })
    await flushPromises()
    expect(current()).not.toHaveProperty('symbol')
    expect(current()).not.toHaveProperty('minPnl')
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
    [33.3, 'strong', 'none', true, false],
    [40, 'none', 'none', false, false],
    // Half kept is not "gave back over half", whatever the grade.
    [50, 'strong', 'strong', false, true],
    [40, 'weak', 'weak', true, true]
  ])('separates giveback and runner findings at %s%% capture with %s and %s evidence',
    async (capture, capture_evidence, runner_evidence, giveback, runner) => {
      api.get.mockResolvedValueOnce(response({
        ...adaptive, diagnostics: {
          ...adaptive.diagnostics,
          hold_asymmetry: {
            ...adaptive.diagnostics.hold_asymmetry, median_mfe_capture_pct: capture, capture_evidence, runner_evidence,
            hold_evidence: 'none', post_exit_winners: 5, ran_2x_after_exit_count: 3, ran_2x_after_exit_pct: 60
          }
        }
      }))
      const text = (await render()).text()
      expect(text.includes('gave back over half of their peak open profit before the exit.')).toBe(giveback)
      expect(text.includes('60% of 5 winners kept running well past your exit.')).toBe(runner)
      expect(text.includes('The evidence for this is limited, so it could be chance.')).toBe(capture_evidence === 'weak')
      expect(text).not.toMatch(/exiting winners early|Your median losing hold was|Consider scaling out/)
      if (!giveback && !runner) expect(text).toContain('Compare holds within the same setup')
    }
  )

  it('draws no conclusions from the adaptive cards when nothing is graded', async () => {
    const plain = ({ evidence, vs_rest, ...row }) => ({ ...row, evidence: 'none', vs_rest: 'same' })
    const d = adaptive.diagnostics
    api.get.mockResolvedValueOnce(response({
      ...adaptive, diagnostics: {
        ...d,
        session_windows: { ...d.session_windows, windows: d.session_windows.windows.map(plain), best_window: null, worst_window: null },
        trade_fatigue: { buckets: d.trade_fatigue.buckets.map(plain), cliff_bucket: null },
        big_win_giveback: { ...d.big_win_giveback, big_win_evidence: 'none', start_evidence: 'none' },
        post_loss_sizing: { ...d.post_loss_sizing, sized_up_evidence: 'none' },
        hold_asymmetry: { ...d.hold_asymmetry, hold_evidence: 'none', capture_evidence: 'none', runner_evidence: 'none' }
      }
    }))
    const wrapper = await render()
    for (const text of [
      'No time window or later trade group stands apart from the rest by more than chance.',
      '3 entries after wins of €120.00 or more: no clear difference from entries after a normal win.',
      '3 entries sized up 1.5× or more after a loss: no clear difference in return on position size from same-size entries.',
      'Compare holds within the same setup'
    ]) expect(wrapper.text()).toContain(text)
    expect(wrapper.findAll('article th span')).toHaveLength(0)
    expect(wrapper.text()).not.toMatch(/weakest window|strongest window|below your earlier trades|Stop After a Big Win at 2× shows|Check those entries|median losing hold was|gave back over half|could be chance/)
  })

  it('keeps stock hold and exit coaching when short options are a minority of all trades', async () => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, profile: { ...adaptive.profile, options_trade_count: 10, is_option_seller: true },
      diagnostics: {
        ...adaptive.diagnostics, hold_asymmetry: { ...adaptive.diagnostics.hold_asymmetry, is_option_seller: true }
      }
    }))
    const text = (await render()).text()
    expect(text).toContain('Your median losing hold was 17× your median winning hold.')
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
      'Options breakdown: direction, DTE and overnight', 'Long Options', 'Short Options', '0DTE',
      '1–7 DTE', '8–30 DTE', '31+ DTE', 'Intraday', 'Overnight',
      'Your 0DTE contracts totaled -€90.00 across 3 trades, below your other options trades.']) {
      expect(wrapper.text()).toContain(text)
    }
    expect(wrapper.text()).not.toContain('stayed past your planned exit')
    expect(wrapper.text()).not.toContain('exiting winners early')
  })

  it.each([[2, false], [3, true]])('keeps options visible alongside optional hold data for %i MFE observations', async (count, visible) => {
    api.get.mockResolvedValueOnce(response({
      ...adaptive, diagnostics: {
        ...adaptive.diagnostics, options_breakdown: optionData,
        hold_asymmetry: { available: false, mfe_capture_winners: count, median_mfe_capture_pct: count >= 3 ? 35 : null }
      }
    }))
    const wrapper = await render()
    expect(wrapper.text().includes('Holding time and exits')).toBe(visible)
    expect(wrapper.text()).toContain('Options breakdown')
    expect(wrapper.text()).not.toContain('Ran another +100% after exit')
  })
})

it('applies imports atomically, preserves scope and clears entry filters on reset', async () => {
  api.get.mockResolvedValue(response(result))
  const wrapper = await render()
  const input = wrapper.get('textarea[aria-label="Strategy JSON"]')
  const form = wrapper.get('form')
  const previous = current()
  const spec = { version: 1, name: 'Morning', entry_side: 'short', entry_start: '08:00', entry_end: '10:00', stop_cap_percent: 2 }
  await input.setValue(JSON.stringify({ ...spec, script: 'unsupported' }))
  await form.trigger('submit')
  expect(wrapper.text()).toContain('Unsupported field')
  expect(current()).toBe(previous)
  await input.setValue(JSON.stringify(spec))
  await form.trigger('submit')
  await flushPromises()
  expect(current()).toMatchObject({
    entry_side: 'short', entry_start: '08:00', entry_end: '10:00', accounts: 'A,B',
    startDate: '2026-01-01', stopCapMode: 'percent', stopCapPercent: 2, stopCapMultiplier: 0, lockoutLosses: 0
  })
  await wrapper.findAll('button').find(button => button.text() === 'All off').trigger('click')
  expect(current().entry_side).toBeUndefined()
  expect(current().stopCapPercent).toBe(0)
})

it('reads an example file locally and applies it only on submit', async () => {
  api.get.mockResolvedValue(response(result))
  const wrapper = await render()
  const file = wrapper.get('input[type="file"]')
  const previous = current()
  const example = await import('./morning-longs.json?raw')
  Object.defineProperty(file.element, 'files', { value: [{ size: 200, text: async () => example.default }] })
  await file.trigger('change')
  await flushPromises()
  expect(current()).toBe(previous)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(current()).toMatchObject({ entry_side: 'long', stopCapPercent: 2, maxTradesPerDay: 3, lockoutLosses: 2 })
})

it('compares exit order scenarios and preserves paired exits when clearing entry filters', async () => {
  api.get.mockResolvedValue(response(result))
  const wrapper = await render()
  const counts = { evaluated: 6, unscored: 2, both: 1, stops: 2, targets: 1, changed: 3 }
  api.get.mockResolvedValue(response({ ...result, exit_scenarios: {
    stop_first: { ...counts, simulated_pnl: 50 }, target_first: { ...counts, simulated_pnl: 100 },
    target_first_curve: [{ date: '2026-01-05', cumulative_pnl: 100 }]
  } }))
  const click = label => wrapper.findAll('button').find(button => button.text() === label).trigger('click')
  await click('Try 1% stop and 2% target')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(current()).toMatchObject({ stop_loss_percent: 1, take_profit_percent: 2, stopCapMultiplier: 0, stopCapPercent: 0 })
  expect(wrapper.text()).toContain('Target first')
  expect(wrapper.text()).toContain('Unevaluated trades')
  expect(wrapper.find('[aria-label="Max Loss Per Trade"]').exists()).toBe(false)
  const href = wrapper.get('a[download]').attributes('href')
  const exported = parseStrategy(decodeURIComponent(href.split(',')[1]))
  expect(exported).toEqual((await import('./paired-exits.json')).default)
  await click('Remove entry filters')
  expect(current().entry_side).toBeUndefined()
  expect(current().take_profit_percent).toBe(2)
  await click('All off')
  expect(current().take_profit_percent).toBeUndefined()
})
