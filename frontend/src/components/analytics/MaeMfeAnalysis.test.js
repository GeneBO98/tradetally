import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import MaeMfeAnalysis from './MaeMfeAnalysis.vue'

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { get: apiGet } }))
vi.mock('vue-router', async importOriginal => ({ ...(await importOriginal()), useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/chartSetup', () => ({ Chart: class { destroy() {} } }))

describe('MaeMfeAnalysis averages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({}))
  })

  it('leaves trades without an excursion out of the averages', async () => {
    const winner = { is_winner: true, outcome: 'winner', pnl: 100, captured_move: 100, mfe: 150 }
    const trades = [
      { id: 'a', ...winner, mae: 40 },
      { id: 'b', ...winner, mae: null },
      { id: 'c', ...winner, mae: 0 }
    ]
    apiGet.mockResolvedValue({ data: { trades, stats: { trades_with_data: 3 } } })
    const wrapper = mount(MaeMfeAnalysis, { global: { stubs: { RouterLink: true } } })
    await flushPromises()
    // A real zero counts, a missing value does not: (40 + 0) / 2.
    expect(wrapper.vm.displayStats.winners_avg_mae).toBe(20)
  })
})
