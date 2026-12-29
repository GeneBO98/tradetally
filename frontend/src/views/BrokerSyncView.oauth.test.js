import { shallowMount, flushPromises } from '@vue/test-utils'
import { reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ store: null, route: null, replace: vi.fn() }))

vi.mock('@/stores/brokerSync', () => ({ useBrokerSyncStore: () => mocks.store }))
vi.mock('@/stores/trades', () => ({
  useTradesStore: () => ({ fetchTrades: vi.fn(), fetchAnalytics: vi.fn() })
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(async () => ({ data: { exclusions: [] } })) } }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showConfirmation: vi.fn(), showDangerConfirmation: vi.fn() })
}))
vi.mock('@/composables/useUserTimezone', () => ({
  useUserTimezone: () => ({ formatDateTime: vi.fn() })
}))
vi.mock('vue-router', async import_original => ({
  ...(await import_original()),
  useRoute: () => mocks.route,
  useRouter: () => ({ replace: mocks.replace })
}))

import BrokerSyncView from '@/views/BrokerSyncView.vue'
import BrokerConnectionCard from '@/components/broker-sync/BrokerConnectionCard.vue'

describe('BrokerSyncView OAuth cancellation', () => {
  let wrapper
  let original_url

  beforeEach(() => {
    window.sessionStorage.clear()
    original_url = window.location.href
    mocks.replace.mockReset()
    mocks.route = reactive({ query: {} })
    mocks.store = reactive({
      connections: [], syncLogs: [], loading: false, error: null,
      access: { billingEnabled: false, isPro: true, canCreate: true, canSync: true },
      hasConnections: false, ibkrConnections: [], schwabConnection: null,
      trading212Connections: [], providers: {},
      fetchConnections: vi.fn(), fetchSyncLogs: vi.fn(), fetchProviders: vi.fn(),
      clearError: vi.fn(),
      initBrokerOAuth: vi.fn(async () => `${original_url.split('#')[0]}#webull-login`),
      initSchwabOAuth: vi.fn()
    })
  })

  afterEach(() => {
    wrapper?.unmount()
    window.sessionStorage.clear()
    window.history.replaceState(null, '', original_url)
    vi.restoreAllMocks()
  })

  const ModalStub = {
    name: 'BaseModal',
    props: ['modelValue', 'title'],
    template: '<div v-if="modelValue" data-testid="modal"><h2 data-testid="modal-title">{{ title }}</h2><slot /><slot name="footer" /></div>'
  }

  async function mount_page() {
    wrapper = shallowMount(BrokerSyncView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, BaseModal: ModalStub } }
    })
    await flushPromises()
  }

  function card_titled(title) {
    return wrapper.findAll('[data-testid="broker-option"]').find(card => card.find('h4').exists() && card.find('h4').text() === title)
  }

  function webull_card() {
    return wrapper.findAll('[data-testid="broker-option"]').find(card => card.text().includes('Webull'))
  }

  // Broker cards explain the sign-in before leaving for the broker.
  async function connect_webull() {
    await webull_card().trigger('click')
    await wrapper.get('[data-testid="oauth-confirm-continue"]').trigger('click')
  }

  // A card for a broker the server has no OAuth credentials for only leads to
  // a "not configured on this server" error, so it is not offered.
  it('hides the TradeStation and Alpaca cards when the server is not configured for them', async () => {
    await mount_page()

    const titles = wrapper.findAll('[data-testid="broker-option"] h4').map(title => title.text())
    expect(titles).not.toContain('TradeStation')
    expect(titles).not.toContain('Alpaca Live')
    expect(titles).not.toContain('Alpaca Paper')
  })

  it('offers the TradeStation and Alpaca cards when the server is configured for them', async () => {
    await mount_page()
    mocks.store.providers = { tradestation: { configured: true }, alpaca: { configured: true } }
    await flushPromises()

    const titles = wrapper.findAll('[data-testid="broker-option"] h4').map(title => title.text())
    expect(titles).toEqual(expect.arrayContaining(['TradeStation', 'Alpaca Live', 'Alpaca Paper']))
  })

  it.each(['webull', 'tradestation', 'alpacaLive', 'alpacaPaper'])(
    'allows another attempt after refreshing an abandoned %s login', async pending_key => {
      window.sessionStorage.setItem('broker_sync_pending', pending_key)
      await mount_page()

      expect(wrapper.text()).not.toContain('Connecting...')
      expect(window.sessionStorage.getItem('broker_sync_pending')).toBeNull()
      await connect_webull()
      await flushPromises()
      expect(mocks.store.initBrokerOAuth).toHaveBeenCalledWith('webull', {})
    }
  )

  it('clears an abandoned Schwab login on refresh', async () => {
    window.sessionStorage.setItem('broker_sync_schwab_pending', 'true')
    await mount_page()
    expect(wrapper.text()).not.toContain('Connecting...')
    expect(window.sessionStorage.getItem('broker_sync_schwab_pending')).toBeNull()
  })

  it('clears Connecting when Back restores the page from the browser cache', async () => {
    await mount_page()
    await connect_webull()
    await flushPromises()
    expect(webull_card().text()).toContain('Connecting...')

    const page_show = new Event('pageshow')
    Object.defineProperty(page_show, 'persisted', { value: true })
    window.dispatchEvent(page_show)
    await flushPromises()

    expect(webull_card().text()).toContain('Sign in with Webull to connect')
    expect(webull_card().classes()).not.toContain('cursor-not-allowed')
    await connect_webull()
    await flushPromises()
    expect(mocks.store.initBrokerOAuth).toHaveBeenCalledTimes(2)
  })

  it('clears Connecting when the OAuth initialization request fails', async () => {
    let reject_request
    mocks.store.initBrokerOAuth.mockImplementation(() => new Promise((_, reject) => { reject_request = reject }))
    await mount_page()
    await connect_webull()
    expect(webull_card().text()).toContain('Connecting...')
    reject_request(new Error('Request failed'))
    await flushPromises()
    expect(webull_card().text()).toContain('Sign in with Webull to connect')
  })

  it.each([
    [{ success: 'webull' }, 'Webull account connected successfully'],
    [{ error: 'access_denied' }, 'Connection failed: access_denied']
  ])('clears Connecting and processes the callback %j', async (query, expected_message) => {
    await mount_page()
    await connect_webull()
    await flushPromises()
    mocks.route.query = query
    await flushPromises()
    expect(webull_card().text()).not.toContain('Connecting...')
    expect(wrapper.text()).toContain(expected_message)
    expect(mocks.replace).toHaveBeenCalledWith({ query: {} })
  })

  it.each([
    [{ brokerType: 'tradovate' }, 'tradovate', {}],
    [{ brokerType: 'tradestation' }, 'tradestation', {}],
    [{ brokerType: 'webull' }, 'webull', {}],
    [{ brokerType: 'alpaca', brokerEnvironment: 'paper' }, 'alpaca', { environment: 'paper' }],
    [{ brokerType: 'alpaca', brokerEnvironment: null }, 'alpaca', { environment: 'live' }]
  ])('Reconnect on an expired %j connection restarts its OAuth flow', async (fields, broker, options) => {
    const connection = { id: 'conn-1', connectionStatus: 'expired', ...fields }
    mocks.store.connections = [connection]
    mocks.store.hasConnections = true
    await mount_page()

    wrapper.findComponent(BrokerConnectionCard).vm.$emit('reconnect', connection)
    await flushPromises()

    // Alpaca shows its required disclosure before every authorization.
    if (broker === 'alpaca') {
      expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
      await wrapper.get('[data-testid="alpaca-disclosure-continue"]').trigger('click')
      await flushPromises()
    }

    expect(mocks.store.initBrokerOAuth).toHaveBeenCalledWith(broker, options)
    expect(mocks.store.initSchwabOAuth).not.toHaveBeenCalled()
  })

  // Alpaca Connect requires its disclosure wording to be on screen before the
  // user is sent to Alpaca.
  it.each([
    ['Alpaca Live', { environment: 'live' }],
    ['Alpaca Paper', { environment: 'paper' }]
  ])('shows the Alpaca disclosure before sending the user to Alpaca from the %s card', async (title, options) => {
    mocks.store.providers = { alpaca: { configured: true } }
    await mount_page()

    await card_titled(title).trigger('click')
    await flushPromises()

    expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
    expect(wrapper.get('[data-testid="modal-title"]').text()).toBe('Authorize TradeTally')
    const disclosure = wrapper.get('[data-testid="alpaca-disclosure"]').text().replace(/\s+/g, ' ')
    // Alpaca's required wording, whole and with nothing added.
    expect(disclosure).toBe(
      'By allowing TradeTally to access your Alpaca account, you are granting TradeTally access to your account information and authorization to place transactions at your direction. ' +
      'Alpaca does not warrant or guarantee that TradeTally will work as advertised or expected. Before authorizing, learn more about TradeTally.'
    )
    // Access is granted on Alpaca's page; these only cancel or continue.
    expect(wrapper.get('[data-testid="alpaca-disclosure-cancel"]').text()).toBe('Cancel')
    expect(wrapper.get('[data-testid="alpaca-disclosure-continue"]').text()).toBe('Continue to Alpaca')

    await wrapper.get('[data-testid="alpaca-disclosure-continue"]').trigger('click')
    await flushPromises()

    expect(mocks.store.initBrokerOAuth).toHaveBeenCalledWith('alpaca', options)
    expect(wrapper.find('[data-testid="modal"]').exists()).toBe(false)
  })

  it.each([
    ['Webull', 'Webull'],
    ['Charles Schwab', 'Schwab'],
    ['Tradovate', 'Tradovate'],
    ['TradeStation', 'TradeStation']
  ])('explains the %s sign-in before leaving for the broker', async (title, label) => {
    mocks.store.providers = { tradestation: { configured: true }, tradovate: { configured: true } }
    await mount_page()

    expect(card_titled(title).text()).toContain(`Sign in with ${label} to connect`)
    await card_titled(title).trigger('click')
    await flushPromises()

    expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
    expect(mocks.store.initSchwabOAuth).not.toHaveBeenCalled()
    expect(wrapper.get('[data-testid="modal-title"]').text()).toBe(`Connect ${label}`)
    const text = wrapper.get('[data-testid="oauth-confirm-text"]').text().replace(/\s+/g, ' ')
    expect(text).toContain(`You'll sign in on ${label}'s site`)
    expect(text).toContain('never sees your password')
    expect(wrapper.get('[data-testid="oauth-confirm-continue"]').text()).toBe(`Continue to ${label}`)
  })

  it('does not contact the broker or show Connecting when the sign-in explainer is cancelled', async () => {
    await mount_page()

    await webull_card().trigger('click')
    await wrapper.get('[data-testid="oauth-confirm-cancel"]').trigger('click')
    await flushPromises()

    expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="modal"]').exists()).toBe(false)
    expect(webull_card().text()).toContain('Sign in with Webull to connect')
    expect(webull_card().text()).not.toContain('Connecting...')
  })

  it('starts the Schwab sign-in only after Continue', async () => {
    mocks.store.initSchwabOAuth.mockResolvedValue(`${original_url.split('#')[0]}#schwab-login`)
    await mount_page()

    await card_titled('Charles Schwab').trigger('click')
    expect(mocks.store.initSchwabOAuth).not.toHaveBeenCalled()
    await wrapper.get('[data-testid="oauth-confirm-continue"]').trigger('click')
    await flushPromises()

    expect(mocks.store.initSchwabOAuth).toHaveBeenCalledTimes(1)
    expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
  })

  it('does not contact Alpaca when the disclosure is cancelled', async () => {
    mocks.store.providers = { alpaca: { configured: true } }
    await mount_page()

    await card_titled('Alpaca Live').trigger('click')
    await wrapper.get('[data-testid="alpaca-disclosure-cancel"]').trigger('click')
    await flushPromises()

    expect(mocks.store.initBrokerOAuth).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="modal"]').exists()).toBe(false)
    expect(card_titled('Alpaca Live').text()).toContain('Sign in with Alpaca to connect')
  })
})
