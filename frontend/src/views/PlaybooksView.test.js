import { shallowMount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import PlaybooksView from './PlaybooksView.vue'

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn().mockResolvedValue({}) }))
vi.mock('@/services/api', () => ({ default: { get, put } }))
vi.mock('@/composables/useGlobalAccountFilter', () => ({ useGlobalAccountFilter: () => ({ selectedAccount: ref(null) }) }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showSuccess: vi.fn(), showError: vi.fn(), showConfirmation: vi.fn() })
}))

describe('playbook checklist editing', () => {
  it('sends stable IDs for existing items and leaves new item IDs to the server', async () => {
    const playbook = { id: 'plan-1', name: 'Plan', reviewMode: 'checklist',
      checklistItems: [{ id: 'item-1', label: 'Original', isRequired: false }] };
    get.mockImplementation(async url => ({ data: url === '/playbooks'
      ? { playbooks: [playbook] } : { overview: {}, playbooks: [], recentTrades: [] } }))
    const wrapper = shallowMount(PlaybooksView)
    await flushPromises()
    wrapper.vm.selectPlaybook(playbook)
    wrapper.vm.form.checklistItems[0].label = 'Renamed'
    wrapper.vm.form.checklistItems[0].isRequired = true
    wrapper.vm.addChecklistItem()
    wrapper.vm.form.checklistItems[1].label = 'New item'
    await wrapper.vm.savePlaybook()
    expect(put).toHaveBeenCalledWith('/playbooks/plan-1', expect.objectContaining({
      checklistItems: [
        { id: 'item-1', label: 'Renamed', itemOrder: 0, weight: 1, isRequired: true },
        { label: 'New item', itemOrder: 1, weight: 1, isRequired: false }
      ]
    }))
    wrapper.unmount()
  })
})

describe('Review trades link (#435)', () => {
  const RouterLinkStub = {
    props: ['to'],
    template: '<a :data-to="JSON.stringify(to)"><slot /></a>'
  }

  function mockApi(total) {
    get.mockReset()
    get.mockImplementation(async (url, config) => {
      if (url === '/playbooks') return { data: { playbooks: [] } }
      if (url === '/trades') return { data: { trades: [], total, _params: config?.params } }
      return { data: { overview: {}, playbooks: [], recentTrades: [] } }
    })
  }

  async function mountView() {
    const wrapper = shallowMount(PlaybooksView, { global: { stubs: { 'router-link': RouterLinkStub } } })
    await flushPromises()
    return wrapper
  }

  it('opens the trade list filtered to unreviewed trades and shows how many', async () => {
    mockApi(7)
    const wrapper = await mountView()

    const tradesCall = get.mock.calls.find(([url]) => url === '/trades')
    expect(tradesCall[1].params).toEqual({ playbook_review: 'unreviewed', limit: 1 })

    const link = wrapper.find('[data-testid="review-trades-link"]')
    expect(JSON.parse(link.attributes('data-to'))).toEqual({ path: '/trades', query: { playbook_review: 'unreviewed' } })
    expect(link.text()).toBe('Review 7 unreviewed trades')
    wrapper.unmount()
  })

  it('falls back to "Review trades" when nothing is waiting or the count fails', async () => {
    mockApi(0)
    let wrapper = await mountView()
    expect(wrapper.find('[data-testid="review-trades-link"]').text()).toBe('Review trades')
    wrapper.unmount()

    get.mockImplementation(async (url) => {
      if (url === '/trades') throw new Error('offline')
      return { data: url === '/playbooks' ? { playbooks: [] } : { overview: {}, playbooks: [], recentTrades: [] } }
    })
    wrapper = await mountView()
    expect(wrapper.find('[data-testid="review-trades-link"]').text()).toBe('Review trades')
    wrapper.unmount()
  })
})

describe('playbook profit factor', () => {
  it('shows infinity for a playbook with no losing trades', async () => {
    get.mockReset()
    get.mockImplementation(async url => ({ data: url === '/playbooks'
      ? { playbooks: [] }
      : {
          overview: {},
          playbooks: [{ id: 'a', name: 'Winners', profit_factor: '999.99' }, { id: 'b', name: 'Mixed', profit_factor: '2.00' }],
          recentTrades: []
        } }))
    const wrapper = shallowMount(PlaybooksView)
    await flushPromises()
    const cells = name => wrapper.findAll('tbody tr').find(row => row.text().includes(name)).findAll('td')[3].text()
    expect(cells('Winners')).toBe('∞')
    expect(cells('Mixed')).toBe('2.00')
    wrapper.unmount()
  })
})
