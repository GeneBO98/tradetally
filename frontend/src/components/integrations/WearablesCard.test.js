import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@/services/api', () => ({ default: apiMock }))

import WearablesCard from './WearablesCard.vue'
import { cancelModal, confirmModal, openModal, resetModal } from '@/test/modalAlert'

const mountCard = () =>
  mount(WearablesCard, {
    global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } }
  })

const connectedStatus = {
  enabled: true,
  allowed: true,
  providers: [
    { id: 'oura', name: 'Oura', connected: false, status: null, lastSyncAt: null, lastSyncStatus: null, lastSyncError: null },
    { id: 'whoop', name: 'WHOOP', connected: true, status: 'active', lastSyncAt: '2026-11-30T11:15:00Z', lastSyncStatus: 'success', lastSyncError: null }
  ]
}

describe('WearablesCard', () => {
  const originalLocation = window.location

  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { search: '', assign: vi.fn() }
    })
  })

  afterEach(() => {
    resetModal()
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  })

  it('renders nothing when no wearable is configured', async () => {
    apiMock.get.mockResolvedValue({ data: { enabled: false } })
    const wrapper = mountCard()
    await flushPromises()
    expect(apiMock.get).toHaveBeenCalledWith('/wearables/status')
    expect(wrapper.find('[data-tour="integration-wearables"]').exists()).toBe(false)
  })

  it('renders nothing when the status request fails', async () => {
    apiMock.get.mockRejectedValue({ response: { status: 500 } })
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.html()).not.toContain('Wearables')
  })

  it('shows connection state and last sync per provider', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    const wrapper = mountCard()
    await flushPromises()

    expect(wrapper.find('[data-tour="integration-wearables"]').exists()).toBe(true)
    const oura = wrapper.get('[data-provider="oura"]')
    const whoop = wrapper.get('[data-provider="whoop"]')
    expect(oura.text()).toContain('Not connected')
    expect(oura.text()).toContain('Connect')
    expect(whoop.text()).toContain('Last synced')
    expect(whoop.text()).toContain('Sync now')
    expect(whoop.text()).toContain('Disconnect')
  })

  it('sends the browser to the provider when connecting', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    apiMock.post.mockResolvedValue({ data: { success: true, authUrl: 'https://cloud.ouraring.com/oauth/authorize?state=x' } })
    const wrapper = mountCard()
    await flushPromises()

    await wrapper.get('[data-provider="oura"] button').trigger('click')
    await flushPromises()

    expect(apiMock.post).toHaveBeenCalledWith('/wearables/oura/connect')
    expect(window.location.assign).toHaveBeenCalledWith('https://cloud.ouraring.com/oauth/authorize?state=x')
  })

  it('syncs now and refreshes the status', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    apiMock.post.mockResolvedValue({ data: { success: true, summary: { inserted: 2 } } })
    const wrapper = mountCard()
    await flushPromises()

    const syncButton = wrapper.get('[data-provider="whoop"]').findAll('button').find((b) => b.text() === 'Sync now')
    await syncButton.trigger('click')
    await flushPromises()

    expect(apiMock.post).toHaveBeenCalledWith('/wearables/whoop/sync')
    expect(apiMock.get).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('WHOOP synced.')
  })

  it('shows the server message when a sync fails', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    apiMock.post.mockRejectedValue({ response: { status: 409, data: { message: 'A sync is already running' } } })
    const wrapper = mountCard()
    await flushPromises()

    const syncButton = wrapper.get('[data-provider="whoop"]').findAll('button').find((b) => b.text() === 'Sync now')
    await syncButton.trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toBe('A sync is already running')
  })

  it('disconnects after confirmation', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    apiMock.delete.mockResolvedValue({ data: { success: true, revoked: true } })
    const wrapper = mountCard()
    await flushPromises()

    const button = wrapper.get('[data-provider="whoop"]').findAll('button').find((b) => b.text() === 'Disconnect')
    await button.trigger('click')
    await flushPromises()

    expect(openModal()).toMatchObject({ title: 'Disconnect WHOOP?', confirmText: 'Disconnect' })
    expect(apiMock.delete).not.toHaveBeenCalled()
    await confirmModal()

    expect(apiMock.delete).toHaveBeenCalledWith('/wearables/whoop')
  })

  it('keeps the connection when the disconnect prompt is cancelled', async () => {
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    const wrapper = mountCard()
    await flushPromises()

    const button = wrapper.get('[data-provider="whoop"]').findAll('button').find((b) => b.text() === 'Disconnect')
    await button.trigger('click')
    await cancelModal()

    expect(openModal()).toBeNull()
    expect(apiMock.delete).not.toHaveBeenCalled()
  })

  it('offers a reconnect when access expired', async () => {
    apiMock.get.mockResolvedValue({
      data: {
        ...connectedStatus,
        providers: [{ ...connectedStatus.providers[1], status: 'reauth_required', lastSyncStatus: 'reauth_required' }]
      }
    })
    const wrapper = mountCard()
    await flushPromises()

    const row = wrapper.get('[data-provider="whoop"]')
    expect(row.text()).toContain('Reconnect')
    expect(row.text()).not.toContain('Sync now')
  })

  it('reports the OAuth callback result from the URL', async () => {
    window.location.search = '?connected=oura'
    apiMock.get.mockResolvedValue({ data: connectedStatus })
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Oura connected')
  })

  it('tells free users wearable sync is part of Pro', async () => {
    const providers = connectedStatus.providers.map((p) => ({ ...p, connected: false, status: null }))
    apiMock.get.mockResolvedValue({ data: { enabled: true, allowed: false, providers } })
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.text()).toContain('Wearable sync is part of Pro.')
    expect(wrapper.find('[data-provider]').exists()).toBe(false)
  })

  it('lets a lapsed Pro user see and disconnect an existing connection, nothing else', async () => {
    apiMock.get.mockResolvedValue({ data: { enabled: true, allowed: false, providers: connectedStatus.providers } })
    apiMock.delete.mockResolvedValue({ data: { success: true, revoked: true } })
    const wrapper = mountCard()
    await flushPromises()

    expect(wrapper.text()).toContain('Wearable sync is part of Pro.')
    expect(wrapper.find('[data-provider="oura"]').exists()).toBe(false)
    const row = wrapper.get('[data-provider="whoop"]')
    expect(row.findAll('button').map((b) => b.text())).toEqual(['Disconnect'])

    await row.get('button').trigger('click')
    await flushPromises()
    await confirmModal()
    expect(apiMock.delete).toHaveBeenCalledWith('/wearables/whoop')
  })
})
