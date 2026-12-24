import { shallowMount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  notify: {
    notification: { value: null },
    showSuccess: vi.fn(),
    showError: vi.fn(),
    showImportantWarning: vi.fn(),
    showSuccessModal: vi.fn(),
    clearModalAlert: vi.fn(),
    clearNotification: vi.fn()
  },
  authStore: {
    user: { tier: 'pro', role: 'user' },
    onboardingStep: 0,
    fetchUser: vi.fn()
  },
  tradesStore: {
    importTrades: vi.fn(),
    fetchTrades: vi.fn(),
    fetchAnalytics: vi.fn()
  },
  api: {
    get: vi.fn(),
    post: vi.fn(() => Promise.resolve({ data: {} })),
    put: vi.fn(() => Promise.resolve({ data: {} })),
    delete: vi.fn(() => Promise.resolve({ data: {} }))
  }
}))

vi.mock('@/services/api', () => ({ default: mocks.api }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => mocks.authStore }))
vi.mock('@/stores/trades', () => ({ useTradesStore: () => mocks.tradesStore }))

vi.mock('@/composables/useNotification', () => ({
  useNotification: () => mocks.notify
}))

vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ formatDateTime: vi.fn(() => 'today') })
}))

vi.mock('@/composables/useAnalytics', () => ({
  useAnalytics: () => ({ track: vi.fn(), trackImport: vi.fn() })
}))

vi.mock('@/composables/useGrowthBook', () => ({
  useGrowthBook: () => ({ getFeatureValue: vi.fn(() => false) })
}))

vi.mock('@/composables/useNotificationCenter', () => ({
  useNotificationCenter: () => ({ addUnreadNotifications: vi.fn() })
}))

vi.mock('@/composables/usePriceAlertNotifications', () => ({
  usePriceAlertNotifications: () => ({ suppressCelebrations: vi.fn() })
}))

vi.mock('@/composables/useStrategyOrder', () => ({
  useStrategyOrder: () => ({ orderNames: (names) => names || [], refresh: vi.fn() })
}))

vi.mock('@/composables/useVisibilityPolling', () => ({
  useVisibilityPolling: () => ({ start: vi.fn(), stop: vi.fn(), isActive: { value: false } })
}))

vi.mock('@/utils/csvImportParse', () => ({
  isSierraChartBinaryFile: () => false,
  parseCSVHeaders: vi.fn(() => Promise.resolve(['Date', 'Time', 'Type', 'Ref #', 'Description'])),
  parseCSVSampleRows: vi.fn(() => Promise.resolve([]))
}))

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ path: '/import', query: {}, params: {} })
}))

import ImportView from '@/views/ImportView.vue'
import { parseCSVHeaders, parseCSVSampleRows } from '@/utils/csvImportParse'

const BaseSelectStub = {
  name: 'BaseSelect',
  props: ['modelValue', 'options', 'noun'],
  emits: ['update:modelValue'],
  template: `
    <select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
    </select>
  `
}

function mountView() {
  return shallowMount(ImportView, {
    global: {
      stubs: {
        RouterLink: { template: '<a><slot /></a>' },
        BaseSelect: BaseSelectStub
      }
    }
  })
}

function notesCheckbox(wrapper) {
  const label = wrapper.findAll('label').find(node => node.text().includes('Import notes and descriptions'))
  return label.find('input[type="checkbox"]')
}

async function attachCsv(wrapper, content = 'Date,Time,Type,Ref #,Description\n1,2,3,4,5') {
  const input = wrapper.get('#file-upload')
  const file = new File([content], 'trades.csv', { type: 'text/csv' })
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change')
  await flushPromises()
}

describe('ImportView remembered import preferences', () => {
  function apiGet(url) {
    if (url === '/settings') {
      return Promise.resolve({ data: { settings: { uiPreferences: {} } } })
    }
    if (url === '/trades/import/requirements') {
      return Promise.resolve({ data: { requiresAccountSelection: false, accounts: [] } })
    }
    if (url === '/trades/import/history') {
      return Promise.resolve({ data: { imports: [], pagination: { page: 1, limit: 5, total: 0, totalPages: 0, hasMore: false } } })
    }
    if (url === '/trades/strategies') {
      return Promise.resolve({ data: { strategies: [] } })
    }
    if (url === '/csv-mappings') {
      return Promise.resolve({ data: { success: false, data: [] } })
    }
    if (typeof url === 'string' && url.startsWith('/trades/import/status/')) {
      return Promise.resolve({ data: { importLog: { status: 'completed', trades_imported: 1, error_details: {} } } })
    }
    if (url === '/notifications') {
      return Promise.resolve({ data: { notifications: [] } })
    }
    if (url === '/billing/subscription') {
      return Promise.resolve({ data: { data: {} } })
    }
    return Promise.resolve({ data: {} })
  }

  afterEach(() => {
    // Cancel the debounced settings write before this test's storage goes away.
    useUiPreferencesStore().reset()
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    mocks.tradesStore.importTrades.mockReset()
    mocks.tradesStore.fetchTrades.mockReset()
    mocks.tradesStore.fetchAnalytics.mockReset()
    mocks.api.get.mockImplementation(apiGet)
    parseCSVHeaders.mockResolvedValue(['Date', 'Time', 'Type', 'Ref #', 'Description'])
    parseCSVSampleRows.mockResolvedValue({})
    mocks.api.post.mockReset()
    mocks.api.post.mockImplementation(() => Promise.resolve({ data: {} }))
    Object.values(mocks.notify).forEach(spy => spy.mockReset?.())
    mocks.notify.notification.value = null
    // Behave like the real single-slot toast so tests can see what is showing.
    mocks.notify.showSuccess.mockImplementation((title, message) => {
      mocks.notify.notification.value = { type: 'success', title, message }
    })
    mocks.notify.clearNotification.mockImplementation(() => {
      mocks.notify.notification.value = null
    })
    mocks.authStore.user = { tier: 'pro', role: 'user' }
  })

  it('loads older summaries once and keeps them visible on refresh', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), file_name: 'file-' + i, status: 'completed', created_at: '2026-01-01'
    }))
    const requests = []
    mocks.api.get.mockImplementation((url, options) => {
      if (url !== '/trades/import/history') return apiGet(url)
      const params = options.params
      requests.push(params)
      const start = params.before ? Number(params.before) + 1 : 0
      return Promise.resolve({ data: {
        imports: rows.slice(start, start + params.limit),
        pagination: { hasMore: start + params.limit < rows.length, total: rows.length }
      } })
    })
    const wrapper = mountView()
    await flushPromises()
    const view = wrapper.vm.$.setupState
    await view.fetchImportHistory()
    view.loadMoreHistory()
    view.loadMoreHistory()
    await flushPromises()
    expect(requests.filter(params => params.before)).toEqual([{ before: '4', summary: true, limit: 5 }])
    expect(wrapper.text()).toContain('file-7')
    await view.fetchImportHistory()
    expect(requests.at(-1).limit).toBe(8)
    expect(wrapper.text()).toContain('file-7')
    expect(view.importHistory).toHaveLength(8)
    wrapper.unmount()
  })

  // Header row of Tradovate's paired trades ("Position History") export.
  const TRADOVATE_PAIRED_HEADERS = [
    'Position ID', 'Timestamp', 'Trade Date', 'Net Pos', 'Net Price', 'Bought', 'Avg. Buy', 'Sold',
    'Avg. Sell', 'Account', 'Contract', 'Product', 'Product Description', '_priceFormat',
    '_priceFormatType', '_tickSize', 'Pair ID', 'Buy Fill ID', 'Sell Fill ID', 'Paired Qty',
    'Buy Price', 'Sell Price', 'P/L', 'Currency', 'Bought Timestamp', 'Sold Timestamp'
  ]

  function formatCheckCard(wrapper) {
    return wrapper.findAll('.card').find(card => card.text().startsWith('Format check'))
  }

  it('auto-detects a Tradovate paired trades export and imports without the column mapper', async () => {
    parseCSVHeaders.mockResolvedValue(TRADOVATE_PAIRED_HEADERS)
    mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-tradovate' })

    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper, TRADOVATE_PAIRED_HEADERS.join(',') + '\n1,2,3')

    await vi.waitFor(() => expect(formatCheckCard(wrapper)?.text()).toContain('Recognized'))
    expect(formatCheckCard(wrapper).text()).toContain('Tradovate')

    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    expect(mocks.tradesStore.importTrades.mock.calls.at(-1)[1]).toBe('auto')
    expect(mocks.notify.showError).not.toHaveBeenCalledWith('Format Not Recognized', expect.anything())
    wrapper.unmount()
  })

  it('says a file is recognized when the server parser knows headers the page does not', async () => {
    parseCSVHeaders.mockResolvedValue(['Run Date', 'Action', 'Security', 'Units', 'Amount ($)'])
    mocks.api.post.mockImplementation((url) => Promise.resolve({
      data: url === '/trades/import/validate' ? { detectedBroker: 'fidelity', mismatch: false } : {}
    }))
    mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-fidelity' })

    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper, 'Run Date,Action,Security,Units,Amount ($)\n1,2,3,4,5')

    await vi.waitFor(() => expect(formatCheckCard(wrapper)?.text()).toContain('Recognized'))
    expect(mocks.api.post).toHaveBeenCalledWith('/trades/import/validate', expect.any(FormData), expect.anything())
    expect(formatCheckCard(wrapper).text()).toContain('Fidelity')

    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    // The analysis already asked the server; the import does not upload twice to ask again.
    expect(mocks.api.post.mock.calls.filter(([url]) => url === '/trades/import/validate')).toHaveLength(1)
    expect(mocks.notify.showError).not.toHaveBeenCalledWith('Format Not Recognized', expect.anything())
    wrapper.unmount()
  })

  it('opens the column mapper when neither the page nor the server recognizes the file', async () => {
    parseCSVHeaders.mockResolvedValue(['Foo', 'Bar'])

    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper, 'Foo,Bar\n1,2')
    await vi.waitFor(() => expect(formatCheckCard(wrapper)?.text()).toContain('Needs review'))

    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(mocks.notify.showError).toHaveBeenCalledWith('Format Not Recognized', expect.any(String)))
    expect(mocks.tradesStore.importTrades).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('does not show a queued toast or the import ID when the results are already on screen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mocks.tradesStore.importTrades.mockResolvedValue({ importId: '3f1c9a52-7f0e-4c58-9a1e-2b8d1c0e4f11' })

      const wrapper = mountView()
      await flushPromises()
      await attachCsv(wrapper)
      await wrapper.get('form').trigger('submit')
      await vi.waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/trades/import/status/3f1c9a52-7f0e-4c58-9a1e-2b8d1c0e4f11'))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(5000)

      const toastTitles = mocks.notify.showSuccess.mock.calls.map(([title]) => title)
      expect(toastTitles.some(title => /import started/i.test(title))).toBe(false)
      const everything = JSON.stringify(mocks.notify.showSuccess.mock.calls)
      expect(everything).not.toContain('3f1c9a52')
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses the started toast when a slow import finishes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-slow' })
      let polls = 0
      mocks.api.get.mockImplementation((url) => {
        if (url === '/trades/import/status/imp-slow') {
          polls += 1
          // Still processing for the first two polls (~2s), done on the third.
          return Promise.resolve({
            data: {
              importLog: polls < 3
                ? { status: 'processing' }
                : { status: 'completed', trades_imported: 5, error_details: {} }
            }
          })
        }
        return apiGet(url)
      })

      const wrapper = mountView()
      await flushPromises()
      await attachCsv(wrapper)
      await wrapper.get('form').trigger('submit')
      await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(8000)

      expect(polls).toBeGreaterThanOrEqual(3)
      // It was shown while the import ran, and is gone now the results are up.
      expect(mocks.notify.showSuccess).toHaveBeenCalledWith('Import started', expect.any(String))
      expect(mocks.notify.clearNotification).toHaveBeenCalled()
      expect(mocks.notify.notification.value?.title).not.toBe('Import started')
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the user a slow import is running, without the import ID', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mocks.tradesStore.importTrades.mockResolvedValue({ importId: '3f1c9a52-7f0e-4c58-9a1e-2b8d1c0e4f11' })
      mocks.api.get.mockImplementation((url) => {
        if (typeof url === 'string' && url.startsWith('/trades/import/status/')) {
          return Promise.resolve({ data: { importLog: { status: 'processing' } } })
        }
        return apiGet(url)
      })

      const wrapper = mountView()
      await flushPromises()
      await attachCsv(wrapper)
      await wrapper.get('form').trigger('submit')
      await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(3500)

      const call = mocks.notify.showSuccess.mock.calls.find(([title]) => /import started/i.test(title))
      expect(call).toBeTruthy()
      expect(JSON.stringify(call)).not.toContain('3f1c9a52')
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['pending', 'in flight', 'not found', 'rate limited'])('bounds status requests when %s', async mode => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let wrapper
    try {
      mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'pending-import' })
      let polls = 0
      let finish
      const pending = { data: { importLog: { status: 'processing' } } }
      mocks.api.get.mockImplementation(url => {
        if (url !== '/trades/import/status/pending-import') return apiGet(url)
        polls++
        if (mode === 'in flight') return new Promise(resolve => { finish = resolve })
        if (mode === 'not found') return Promise.reject({ response: { status: 404 } })
        if (mode === 'rate limited') return Promise.reject({ response: { status: 429 }, retryAfter: 30 })
        return Promise.resolve(pending)
      })
      wrapper = mountView()
      await flushPromises()
      await attachCsv(wrapper)
      await wrapper.get('form').trigger('submit')
      await vi.waitFor(() => expect(polls).toBe(1))
      if (mode === 'not found' || mode === 'rate limited') await vi.advanceTimersByTimeAsync(10000)
      wrapper.unmount()
      wrapper = null
      finish?.(pending)
      await vi.advanceTimersByTimeAsync(60000)
      expect(polls).toBe(1)
    } finally {
      wrapper?.unmount()
      vi.useRealTimers()
    }
  })

  it('tells free users about the per-file import limit', async () => {
    mocks.authStore.user = { tier: 'free', role: 'user', billingEnabled: true }

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.get('[data-testid="free-tier-import-limit"]').text()).toContain('Free plan: up to 100 trades per file.')
    wrapper.unmount()
  })

  it('mentions the unlimited first file only when the server grants it', async () => {
    mocks.authStore.user = { tier: 'free', role: 'user', billingEnabled: true }
    mocks.api.get.mockImplementation((url) => {
      if (url === '/trades/import/requirements') {
        return Promise.resolve({ data: { requiresAccountSelection: false, accounts: [], importAllowance: { firstImportUnlimited: true } } })
      }
      return apiGet(url)
    })

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.get('[data-testid="free-tier-import-limit"]').text())
      .toContain('your first file can be any size, then up to 100 trades per file')
    wrapper.unmount()
  })

  it.each([
    ['a Pro user', { tier: 'pro', role: 'user', billingEnabled: true }],
    ['a self-hosted instance without billing', { tier: 'free', role: 'user', billingEnabled: false }]
  ])('does not show the import limit to %s', async (_label, user) => {
    mocks.authStore.user = user

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.find('[data-testid="free-tier-import-limit"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('labels transaction file rows without promising a round-trip count', async () => {
    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper, 'Date,Time,Type,Ref #,Description' + '\n1,2,3,4,5'.repeat(60))
    await vi.waitFor(() => expect(wrapper.get('button[type="submit"]').text()).toBe('Import 60 Rows'))
    wrapper.unmount()
  })

  it('defaults to automatic classification with notes off', async () => {
    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.get('#import-strategy').element.value).toBe('__auto__')
    expect(notesCheckbox(wrapper).element.checked).toBe(false)
    wrapper.unmount()
  })

  it('restores remembered choices on mount', async () => {
    localStorage.setItem('import_strategy_handling', '__blank__')
    localStorage.setItem('import_notes_and_descriptions', 'true')

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.get('#import-strategy').element.value).toBe('__blank__')
    expect(notesCheckbox(wrapper).element.checked).toBe(true)
    wrapper.unmount()
  })

  it('persists choices after an import is successfully queued', async () => {
    mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-1' })

    const wrapper = mountView()
    await flushPromises()

    await wrapper.get('#import-strategy').setValue('__blank__')
    await notesCheckbox(wrapper).setValue(true)
    await attachCsv(wrapper)
    await wrapper.get('form').trigger('submit')

    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    expect(localStorage.getItem('import_strategy_handling')).toBe('__blank__')
    expect(localStorage.getItem('import_notes_and_descriptions')).toBe('true')
    wrapper.unmount()
  })

  it('does not persist choices when the import fails', async () => {
    mocks.tradesStore.importTrades.mockRejectedValue(new Error('boom'))

    const wrapper = mountView()
    await flushPromises()

    await wrapper.get('#import-strategy').setValue('__blank__')
    await notesCheckbox(wrapper).setValue(true)
    await attachCsv(wrapper)
    await wrapper.get('form').trigger('submit')

    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    expect(localStorage.getItem('import_strategy_handling')).toBeNull()
    expect(localStorage.getItem('import_notes_and_descriptions')).toBeNull()
    wrapper.unmount()
  })

  it('defaults the account to auto-detect and surfaces the detected account', async () => {
    parseCSVHeaders.mockResolvedValue(['Date', 'Symbol', 'TradeAccount', 'Price'])
    parseCSVSampleRows.mockResolvedValue({ TradeAccount: ['RTSL00000000000', 'RTSL00000000000'] })
    mocks.api.get.mockImplementation((url) => {
      if (url === '/trades/import/requirements') {
        return Promise.resolve({
          data: {
            requiresAccountSelection: true,
            accounts: [{
              id: 'acct-1',
              name: 'Tradeify (Rithmic)',
              identifier: 'RTSL00000000000',
              broker: 'sierrachart',
              isPrimary: true
            }]
          }
        })
      }
      return apiGet(url)
    })

    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper)
    await flushPromises()

    expect(wrapper.get('#account').element.value).toBe('auto')
    expect(wrapper.text()).toContain('Tradeify (Rithmic)')
    wrapper.unmount()
  })

  it('never auto-selects the primary account', async () => {
    mocks.api.get.mockImplementation((url) => {
      if (url === '/trades/import/requirements') {
        return Promise.resolve({
          data: {
            requiresAccountSelection: true,
            accounts: [{ id: 'acct-primary', name: 'Primary', identifier: 'PRIMARY1', broker: 'schwab', isPrimary: true }]
          }
        })
      }
      return apiGet(url)
    })

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.get('#account').element.value).toBe('auto')
    wrapper.unmount()
  })

  it('sends account_mode auto by default', async () => {
    mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-auto' })

    const wrapper = mountView()
    await flushPromises()
    await attachCsv(wrapper)
    await wrapper.get('form').trigger('submit')

    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    const call = mocks.tradesStore.importTrades.mock.calls.at(-1)
    expect(call[3]).toBeNull()
    expect(call[5]).toEqual(expect.objectContaining({ account_mode: 'auto' }))
    wrapper.unmount()
  })

  it('sends account_mode none when the user chooses None', async () => {
    mocks.tradesStore.importTrades.mockResolvedValue({ importId: 'imp-none' })
    mocks.api.get.mockImplementation((url) => {
      if (url === '/trades/import/requirements') {
        return Promise.resolve({
          data: {
            requiresAccountSelection: true,
            accounts: [{ id: 'acct-1', name: 'Primary', identifier: 'PRIMARY1', broker: 'schwab', isPrimary: true }]
          }
        })
      }
      return apiGet(url)
    })

    const wrapper = mountView()
    await flushPromises()
    await wrapper.get('#account').setValue('none')
    await attachCsv(wrapper)
    await wrapper.get('form').trigger('submit')

    await vi.waitFor(() => expect(mocks.tradesStore.importTrades).toHaveBeenCalled())
    const call = mocks.tradesStore.importTrades.mock.calls.at(-1)
    expect(call[3]).toBeNull()
    expect(call[5]).toEqual(expect.objectContaining({ account_mode: 'none' }))
    wrapper.unmount()
  })
})
