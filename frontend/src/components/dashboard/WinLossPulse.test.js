import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import WinLossPulse from './WinLossPulse.vue'
import contracts from '../../../../tests/fixtures/trading-calculation-contracts.json'

describe('WinLossPulse expectancy', () => {
  beforeEach(() => setActivePinia(createPinia()))

  const expectancyText = summary => {
    const wrapper = mount(WinLossPulse, { props: { summary }, global: { stubs: { RouterLink: true } } })
    const label = wrapper.findAll('dt').find(dt => dt.text() === 'Expectancy / trade')
    return label.element.nextElementSibling.textContent.trim()
  }

  // Wins of 10, 10 and 1000, losses of 50 and 50. The medians say -14 per trade.
  const contract = contracts.mean_expectancy
  const summary = {
    totalTrades: 5, winningTrades: 3, losingTrades: 2, breakevenTrades: 0,
    avgWin: contract.median_avg_win, avgLoss: contract.median_avg_loss
  }

  it('shows the mean result per trade when averages are displayed as medians', () => {
    expect(expectancyText({ ...summary, expectancy: contract.expectancy })).toContain(String(contract.expectancy))
  })

  it('falls back to the averages when the server sends no expectancy', () => {
    expect(expectancyText(summary)).toMatch(/-.*14/)
  })
})
