import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  showConfirmation: vi.fn((_title, _message, onConfirm) => onConfirm()),
  showError: vi.fn(),
  showSuccess: vi.fn()
}))

vi.mock('@/services/api', () => ({ default: mocks.api }))
vi.mock('@/config/apiBaseUrl', () => ({
  getApiOrigin: () => 'https://app.example.com',
  getApiBasePath: () => '/api'
}))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({
    showConfirmation: mocks.showConfirmation,
    showError: mocks.showError,
    showSuccess: mocks.showSuccess
  })
}))

import TradeIntakeCard from './TradeIntakeCard.vue'

const TOKEN = `tti_${'a'.repeat(43)}`
const ENDPOINT = {
  id: 'ep-1',
  token_prefix: 'tti_aaaaaa',
  signing_enabled: false,
  created_at: '2026-03-01T10:00:00Z',
  rotated_at: null,
  last_used_at: null
}

function status(overrides = {}) {
  return {
    enabled: true,
    tier_allowed: true,
    endpoint: null,
    ingest_path: '/trade-intake/in/',
    limits: { max_body_bytes: 65536, max_items: 50, requests_per_minute: 60 },
    ...overrides
  }
}

async function mountCard(initial = status(), deliveries = []) {
  mocks.api.get.mockImplementation(async (url) => {
    if (url === '/trade-intake/status') return { data: initial }
    if (url === '/trade-intake/deliveries') return { data: { deliveries } }
    throw new Error(`unexpected GET ${url}`)
  })
  const wrapper = mount(TradeIntakeCard, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('TradeIntakeCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue() } })
  })

  it('renders nothing when the status request fails', async () => {
    mocks.api.get.mockRejectedValue(new Error('404'))
    const wrapper = mount(TradeIntakeCard)
    await flushPromises()
    expect(wrapper.find('[data-tour="integration-trade-intake"]').exists()).toBe(false)
  })

  it('renders nothing when the server reports it disabled', async () => {
    const wrapper = await mountCard(status({ enabled: false }))
    expect(wrapper.html()).not.toContain('Trade intake webhook')
  })

  it('tells free users the feature is part of Pro instead of offering a URL', async () => {
    const wrapper = await mountCard(status({ tier_allowed: false }))
    expect(wrapper.find('[data-testid="trade-intake-pro"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="trade-intake-create"]').exists()).toBe(false)
  })

  it('creates a URL, shows it once on the API origin and copies it', async () => {
    mocks.api.post.mockResolvedValue({ data: { token: TOKEN, path: `/trade-intake/in/${TOKEN}`, endpoint: ENDPOINT } })
    const wrapper = await mountCard()

    await wrapper.get('[data-testid="trade-intake-create"]').trigger('click')
    await flushPromises()

    expect(mocks.api.post).toHaveBeenCalledWith('/trade-intake/endpoint')
    const url = wrapper.get('#trade-intake-url').element.value
    expect(url).toBe(`https://app.example.com/api/trade-intake/in/${TOKEN}`)

    await wrapper.get('[data-testid="trade-intake-copy-url"]').trigger('click')
    await flushPromises()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(url)

    // The curl example now carries the real URL.
    await wrapper.get('[data-testid="trade-intake-example-curl"]').trigger('click')
    expect(wrapper.get('[data-testid="trade-intake-example-code"]').text()).toContain(url)
  })

  it('shows a copy-paste TradingView alert template with strategy placeholders', async () => {
    const wrapper = await mountCard()
    const code = wrapper.get('[data-testid="trade-intake-example-code"]').text()
    const template = JSON.parse(code)
    expect(template).toMatchObject({
      symbol: '{{ticker}}',
      action: '{{strategy.order.action}}',
      quantity: '{{strategy.order.contracts}}',
      price: '{{strategy.order.price}}',
      time: '{{timenow}}',
      orderId: '{{strategy.order.id}}'
    })

    await wrapper.get('[data-testid="trade-intake-copy-example"]').trigger('click')
    await flushPromises()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(code)
  })

  it('lists recent deliveries with item errors for an active URL', async () => {
    const wrapper = await mountCard(status({ endpoint: { ...ENDPOINT, last_used_at: '2026-03-02T14:30:00Z' } }), [
      {
        id: 2,
        received_at: '2026-03-02T14:30:00Z',
        status_code: 200,
        item_count: 2,
        created_count: 1,
        updated_count: 0,
        duplicate_count: 1,
        failed_count: 0,
        error_message: null,
        results: []
      },
      {
        id: 1,
        received_at: '2026-03-02T14:00:00Z',
        status_code: 422,
        item_count: 1,
        created_count: 0,
        updated_count: 0,
        duplicate_count: 0,
        failed_count: 1,
        error_message: 'No open long AAPL position',
        results: [{ index: 0, status: 'failed', symbol: 'AAPL', error: 'No open long AAPL position' }]
      }
    ])

    expect(wrapper.find('[data-testid="trade-intake-active"]').text()).toContain('Last received')
    const list = wrapper.get('[data-testid="trade-intake-deliveries"]').text()
    expect(list).toContain('1 created, 1 duplicate')
    expect(list).toContain('422')
    expect(list).toContain('Item 0 (AAPL): No open long AAPL position')
  })

  it('revokes the URL after confirmation', async () => {
    mocks.api.delete.mockResolvedValue({ data: { revoked: true } })
    const wrapper = await mountCard(status({ endpoint: ENDPOINT }))

    await wrapper.get('[data-testid="trade-intake-revoke"]').trigger('click')
    await flushPromises()

    expect(mocks.showConfirmation).toHaveBeenCalled()
    expect(mocks.api.delete).toHaveBeenCalledWith('/trade-intake/endpoint')
    expect(wrapper.find('[data-testid="trade-intake-create"]').exists()).toBe(true)
  })

  it('creates a signing secret and shows it once', async () => {
    mocks.api.post.mockResolvedValue({ data: { secret: 'ttis_secret' } })
    const wrapper = await mountCard(status({ endpoint: ENDPOINT }))

    await wrapper.get('[data-testid="trade-intake-secret-create"]').trigger('click')
    await flushPromises()

    expect(mocks.api.post).toHaveBeenCalledWith('/trade-intake/signing-secret')
    expect(wrapper.get('#trade-intake-secret').element.value).toBe('ttis_secret')
    expect(wrapper.find('[data-testid="trade-intake-secret-remove"]').exists()).toBe(true)
  })

  it('shows the server error details when creation fails', async () => {
    mocks.api.post.mockRejectedValue({ response: { data: { error: 'Pro tier required', message: 'This feature requires a Pro subscription' } } })
    const wrapper = await mountCard()
    await wrapper.get('[data-testid="trade-intake-create"]').trigger('click')
    await flushPromises()
    expect(mocks.showError).toHaveBeenCalledWith('Trade intake', 'This feature requires a Pro subscription')
  })
})
