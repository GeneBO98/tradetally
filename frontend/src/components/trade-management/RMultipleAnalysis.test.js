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
