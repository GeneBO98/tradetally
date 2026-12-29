import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import RMultipleAnalysis from './RMultipleAnalysis.vue'

function render(actual_r, actual_pl_amount) {
  return mount(RMultipleAnalysis, {
    props: {
      analysis: { actual_r, actual_pl_amount, target_r: null, r_lost: null, management_r: null, management_score: { color: 'gray', label: 'Stopped Out' } },
      trade: { entry_price: 1.62, stop_loss: 1.46, quantity: 100, side: 'long' }
    }
  }).find('.r-multiple-card')
}

describe('RMultipleAnalysis actual result', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('calls a loss a loss when R rounds to zero', () => {
    const card = render(0, -1452.95)
    expect(card.text()).toContain('Loss of $1,452.95')
    expect(card.classes()).toContain('bg-red-50')
  })

  it('describes profits and break-even trades plainly', () => {
    const win = render(1.2, 470.33)
    expect(win.text()).toContain('Profit of $470.33')
    expect(win.classes()).toContain('bg-green-50')
    expect(render(0, 0).text()).toContain('Break-even')
  })
})

describe('RMultipleAnalysis assessment of small results', () => {
  beforeEach(() => setActivePinia(createPinia()))

  function assess(score, actual_r) {
    return mount(RMultipleAnalysis, {
      props: {
        analysis: {
          actual_r, actual_pl_amount: -10, target_r: null, r_lost: null, management_r: null,
          management_score: { score, label: 'Label', color: 'red' }
        },
        trade: { entry_price: 1.62, stop_loss: 1.46, quantity: 100, side: 'long' }
      }
    }).text()
  }

  it('describes a loss smaller than the planned risk', () => {
    expect(assess('reduced_loss', -0.4)).toContain('exiting at -0.4R instead of -1R')
    expect(assess('reduced_loss', 0)).toContain('well under the 1R you planned to risk')
  })

  it('does not say a loss that rounds to 0R exceeded the planned risk', () => {
    expect(assess('loss', 0)).toContain('well under the 1R you planned to risk')
    expect(assess('loss', -1.5)).toContain('Loss exceeded planned risk')
  })

  it('describes a profit smaller than the risk taken', () => {
    expect(assess('small_profit', 0.9)).toContain('You made +0.9R, less than the 1R you risked')
    expect(assess('small_profit', 0)).toContain('small profit, well under the 1R you risked')
  })

  it('keeps the stop loss wording for a loss of 1R', () => {
    expect(assess('stopped_out', -1)).toContain('You hit your stop loss exactly at -1R')
  })
})
