import { shallowMount, flushPromises } from '@vue/test-utils'
import { reactive } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  brokerStore: null,
  tradesStore: {
    fetchTrades: vi.fn(),
    fetchAnalytics: vi.fn()
  }
}))

vi.mock('@/stores/brokerSync', () => ({
  useBrokerSyncStore: () => mocks.brokerStore
}))

vi.mock('@/stores/trades', () => ({
  useTradesStore: () => mocks.tradesStore
}))

vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({
    showConfirmation: vi.fn(),
    showDangerConfirmation: vi.fn()
  })
}))

vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({
    formatDateTime: vi.fn(() => 'Jul 31, 2026, 18:00:00')
  })
}))

vi.mock('vue-router', async importOriginal => ({
  ...(await importOriginal()),
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn() })
}))

vi.mock('@/services/api', () => ({ default: { get: vi.fn().mockResolvedValue({ data: { data: [] } }) } }))

import BrokerSyncView from '@/views/BrokerSyncView.vue'

describe('BrokerSyncView sync outcomes', () => {
  beforeEach(() => {
    mocks.brokerStore = reactive({
      connections: [],
      syncLogs: [
        {
          id: 'warning-log',
          brokerType: 'ibkr',
          syncType: 'manual',
          status: 'completed',
          startedAt: '2026-07-31T22:00:00Z',
          syncDetails: {
            outcome: 'warning',
            warnings: ['Open position quantity could not be reconciled safely.']
          }
        },
        {
          id: 'success-log',
          brokerType: 'ibkr',
          syncType: 'manual',
          status: 'completed',
          startedAt: '2026-07-31T22:00:00Z',
          syncDetails: { outcome: 'success', warnings: [] }
        }
      ],
      loading: false,
      error: null,
      access: { billingEnabled: false, isPro: true, canCreate: true, canSync: true },
      hasConnections: false,
      ibkrConnections: [],
      schwabConnection: null,
      trading212Connections: [],
      fetchConnections: vi.fn(),
      fetchSyncLogs: vi.fn(),
      fetchProviders: vi.fn(),
      clearError: vi.fn()
    })
  })

  it('renders warning completions in yellow without changing completed polling semantics', async () => {
    const wrapper = shallowMount(BrokerSyncView, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' }
        }
      }
    })
    await flushPromises()

    const warningBadge = wrapper.findAll('span').find(node => node.text() === 'Completed with warnings')
    const successBadge = wrapper.findAll('span').find(node => node.text() === 'completed')

    expect(warningBadge).toBeTruthy()
    expect(warningBadge.classes()).toContain('bg-yellow-100')
    expect(successBadge).toBeTruthy()
    expect(successBadge.classes()).toContain('bg-green-100')
    expect(wrapper.text()).toContain('Jul 31, 2026, 18:00:00')
    expect(wrapper.get('details').text()).toContain('Open position quantity could not be reconciled safely.')
    expect(mocks.brokerStore.fetchSyncLogs).toHaveBeenCalled()
  })
  it('expands daily summaries while failures remain visible and can load older grouped history', async () => {
    mocks.brokerStore.syncLogs.push({ id: 'daily', daily_summary: true, connectionId: 'connection',
      brokerType: 'ibkr', syncType: 'ibkr_confirmation', status: 'completed', local_date: '2026-11-11',
      sync_count: 96, warning_count: 1, syncDetails: { warnings: ['One delayed report'], outcome: 'warning' } })
    mocks.brokerStore.syncLogs.push({ id: 'failure', brokerType: 'ibkr', syncType: 'ibkr_confirmation', status: 'failed' })
    mocks.brokerStore.history_has_more = true
    const wrapper = shallowMount(BrokerSyncView)
    await flushPromises()
    expect(mocks.brokerStore.fetchSyncLogs).toHaveBeenCalledWith(null, 20, { group_by: 'day', offset: 0, append: false })
    expect(wrapper.text()).toContain('96 checks')
    expect(wrapper.text()).toContain('failed')
    const toggle = wrapper.findAll('button').find(button => button.text() === 'Show checks')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(wrapper.findComponent({ name: 'ConfirmationSyncDay' }).props('group').id).toBe('daily')
    await wrapper.findAll('button').find(button => button.text() === 'Load older history').trigger('click')
    expect(mocks.brokerStore.fetchSyncLogs).toHaveBeenLastCalledWith(null, 20, { group_by: 'day', offset: 4, append: true })
  })

  it('leads with the broker list and keeps the file alternative to one quiet line', async () => {
    const wrapper = shallowMount(BrokerSyncView, {
      global: {
        stubs: {
          RouterLink: { props: ['to'], template: '<a :href="typeof to === \'string\' ? to : JSON.stringify(to)"><slot /></a>' }
        }
      }
    })
    await flushPromises()

    const fallback = wrapper.get('[data-testid="broker-sync-file-fallback"]')
    expect(fallback.text().replace(/\s+/g, ' ')).toBe('Prefer a file? Import a CSV')
    expect(fallback.get('a').attributes('href')).toBe('/import')
    // Per-broker export instructions live on the Import page, and the
    // unrelated checklist link is gone.
    expect(wrapper.text()).not.toContain('Choose your platform for export instructions')
    expect(wrapper.text()).not.toContain('Build a checklist')
    expect(wrapper.text()).not.toContain('Choose a broker below')
  })

  describe('TradeZero', () => {
    beforeEach(() => {
      Object.assign(mocks.brokerStore, {
        isConnectionSyncing: () => false,
        addCredentialConnection: vi.fn(),
        credentialProviders: [{
          brokerType: 'tradezero', displayName: 'TradeZero', defaultAutoSync: false,
          environments: [{ value: 'paper', label: 'Paper' }, { value: 'live', label: 'Live' }],
          credentialFields: [
            { key: 'keyId', label: 'API Key ID (Public Key)', type: 'password', required: true },
            { key: 'secretKey', label: 'API Secret Key', type: 'password', required: true },
            { key: 'accountId', label: 'Account ID (optional)', type: 'text' }
          ]
        }]
      })
    })

    async function render() {
      const wrapper = shallowMount(BrokerSyncView, {
        global: { stubs: { CredentialBrokerConnectionModal: false, BrokerConnectionCard: false } }
      })
      await flushPromises()
      return wrapper
    }

    async function enterKeys(wrapper) {
      const inputs = wrapper.findAll('input[type="password"]')
      expect(inputs).toHaveLength(2)
      expect(inputs.map(input => input.element.value)).toEqual(['', ''])
      expect(wrapper.get('button.btn-primary').element.disabled).toBe(true)
      await inputs[0].setValue('test-public')
      await inputs[1].setValue('test-secret')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
    }

    it('opens the generic form and defaults to a manual first sync on paper', async () => {
      const wrapper = await render()
      await wrapper.get('[data-tour="broker-card-tradezero"]').trigger('click')
      expect(wrapper.get('[role="dialog"]').text()).toContain('Last 360 Days')
      expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('false')
      await wrapper.get('#credential-broker-tradezero-accountId').setValue('SIM12345')
      await enterKeys(wrapper.get('[role="dialog"]'))
      expect(mocks.brokerStore.addCredentialConnection).toHaveBeenCalledWith('tradezero', expect.objectContaining({
        credentials: { keyId: 'test-public', secretKey: 'test-secret', accountId: 'SIM12345' },
        broker_environment: 'paper', auto_sync_enabled: false, sync_frequency: 'manual', sync_start_date: null
      }))
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
      expect(wrapper.text()).toContain('Select Sync Now')
      wrapper.unmount()
    })

    it('reconnects the same account with new keys and preserves its schedule and range', async () => {
      mocks.brokerStore.hasConnections = true
      mocks.brokerStore.connections = [{
        id: 'test', brokerType: 'tradezero', connectionStatus: 'expired', externalAccountId: 'EXAMPLE12345',
        accountLabel: 'Stocks', brokerEnvironment: 'live', autoSyncEnabled: true, syncFrequency: 'hourly',
        syncTime: '15:30:00', syncStartDate: '2025-11-01'
      }]
      const wrapper = await render()
      expect(wrapper.text()).toContain('TradeZero Live')
      await wrapper.findAll('button').find(button => button.text() === 'Reconnect').trigger('click')
      const dialog = wrapper.get('[role="dialog"]')
      expect(dialog.find('#credential-broker-tradezero-accountId').exists()).toBe(false)
      await enterKeys(dialog)
      expect(mocks.brokerStore.addCredentialConnection).toHaveBeenCalledWith('tradezero', {
        credentials: { keyId: 'test-public', secretKey: 'test-secret', accountId: 'EXAMPLE12345' },
        account_label: 'Stocks', broker_environment: 'live', auto_sync_enabled: true, sync_frequency: 'hourly',
        sync_time: '15:30:00', sync_start_date: '2025-11-01'
      })
      wrapper.unmount()
    })
  })
})
