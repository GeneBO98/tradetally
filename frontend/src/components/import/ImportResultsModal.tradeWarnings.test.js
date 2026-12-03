import { mount, RouterLinkStub } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import ImportResultsModal from './ImportResultsModal.vue'

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user: { id: 'user-1', tier: 'pro' } }),
}))

function mountModal(diagnostics) {
  setActivePinia(createPinia())
  return mount(ImportResultsModal, {
    props: {
      isOpen: true,
      tradesImported: 23,
      duplicatesSkipped: 0,
      diagnostics,
      failedTrades: [],
      manualReviewItems: [],
      achievements: [],
      selectedBroker: 'thinkorswim',
      fileName: 'statement.csv',
      userEmail: 'trader@example.com',
    },
    global: {
      stubs: { RouterLink: RouterLinkStub, teleport: true },
    },
  })
}

describe('ImportResultsModal trade warnings', () => {
  const summary = 'Repaired inconsistent trade for MRVL into 3 trades (reversal, side mismatch)'
  const diagnostics = {
    totalRows: 101,
    parsedRows: 23,
    skippedRows: 0,
    invalidRows: 0,
    skippedReasons: [],
    warnings: [summary, 'High skip rate: 60% of rows were skipped or invalid'],
    trade_warnings: [
      { tradeId: 'trade-9', symbol: 'MRVL', side: 'long', quantity: 45, code: 'position_repaired', message: 'Split from a fill that reversed the MRVL position', verdict: 'safe_to_ignore', summary },
    ],
  }

  it('links each flagged trade to its detail page with a verdict', () => {
    const wrapper = mountModal(diagnostics)
    const block = wrapper.find('[data-testid="trade-warnings"]')
    expect(block.exists()).toBe(true)
    const link = block.findComponent(RouterLinkStub)
    expect(link.props('to')).toBe('/trades/trade-9')
    expect(link.text()).toContain('MRVL')
    expect(block.text()).toContain('Split from a fill that reversed the MRVL position')
    expect(block.text()).toContain('Safe to ignore')
  })

  it('hides the file-level copy of a warning that is shown as a linked trade warning', () => {
    const wrapper = mountModal(diagnostics)
    const text = wrapper.text()
    expect(text).not.toContain(summary)
    expect(text).toContain('High skip rate')
  })

  it('closes the modal when a flagged trade link is clicked', async () => {
    const wrapper = mountModal(diagnostics)
    await wrapper.find('[data-testid="trade-warnings"]').findComponent(RouterLinkStub).trigger('click')
    expect(wrapper.emitted('close')).toBeTruthy()
  })
})
