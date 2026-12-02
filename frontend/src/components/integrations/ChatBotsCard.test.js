import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  showConfirmation: vi.fn((_title, _message, onConfirm) => onConfirm()),
  showError: vi.fn(),
  showSuccess: vi.fn()
}))

vi.mock('@/services/api', () => ({ default: mocks.api }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({
    showConfirmation: mocks.showConfirmation,
    showError: mocks.showError,
    showSuccess: mocks.showSuccess
  })
}))

import ChatBotsCard from './ChatBotsCard.vue'

const LINK = {
  username: 'trader',
  linkedAt: '2026-12-01T00:00:00Z',
  recapEnabled: false,
  recapTime: '16:15',
  tradeAlertsEnabled: false,
  deliveryError: null
}

function status(overrides = {}) {
  return {
    enabled: true,
    tradeAlertsAvailable: true,
    timezone: 'America/New_York',
    platforms: {
      telegram: { enabled: true, botUsername: 'TradeTallyBot', link: null },
      discord: { enabled: true, installUrl: 'https://discord.com/oauth2/authorize?client_id=1&integration_type=1&scope=applications.commands', link: null }
    },
    ...overrides
  }
}

async function mountCard(initial = status()) {
  mocks.api.get.mockResolvedValue({ data: initial })
  const wrapper = mount(ChatBotsCard, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('ChatBotsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders nothing when the integration is not configured', async () => {
    const wrapper = await mountCard({ enabled: false })
    expect(wrapper.find('[data-tour="integration-chat-bots"]').exists()).toBe(false)
  })

  it('renders nothing when the status request fails', async () => {
    mocks.api.get.mockRejectedValue(new Error('404'))
    const wrapper = mount(ChatBotsCard)
    await flushPromises()
    expect(wrapper.html()).not.toContain('Telegram and Discord')
  })

  it('shows only configured platforms', async () => {
    const wrapper = await mountCard(status({ platforms: { telegram: { enabled: true, link: null } } }))
    expect(wrapper.find('[data-testid="chat-bots-telegram"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="chat-bots-discord"]').exists()).toBe(false)
  })

  it('connects Telegram with a deep link', async () => {
    mocks.api.post.mockResolvedValue({ data: { deepLink: 'https://t.me/TradeTallyBot?start=abc', expiresAt: '2026-12-01T00:10:00Z' } })
    const wrapper = await mountCard()
    await wrapper.get('[data-testid="chat-bots-telegram-connect"]').trigger('click')
    await flushPromises()
    expect(mocks.api.post).toHaveBeenCalledWith('/chat-bots/telegram/link-code')
    expect(wrapper.get('[data-testid="chat-bots-telegram-open"]').attributes('href')).toBe('https://t.me/TradeTallyBot?start=abc')
  })

  it('connects Discord with the install link and /link command', async () => {
    mocks.api.post.mockResolvedValue({ data: { code: 'abc', command: '/link code:abc', installUrl: 'https://discord.com/install', expiresAt: '2026-12-01T00:10:00Z' } })
    const wrapper = await mountCard()
    await wrapper.get('[data-testid="chat-bots-discord-connect"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="chat-bots-discord-command"]').element.value).toBe('/link code:abc')
    expect(wrapper.get('[data-testid="chat-bots-discord-install"]').attributes('href')).toBe('https://discord.com/install')
  })

  it('saves recap settings for a linked platform', async () => {
    const initial = status()
    initial.platforms.telegram.link = { ...LINK }
    mocks.api.put.mockResolvedValue({ data: { link: { ...LINK, recapEnabled: true } } })
    const wrapper = await mountCard(initial)
    await wrapper.get('[data-testid="chat-bots-telegram-recap"]').setValue(true)
    await flushPromises()
    expect(mocks.api.put).toHaveBeenCalledWith('/chat-bots/telegram/settings', { recapEnabled: true })
    expect(wrapper.find('[data-testid="chat-bots-telegram-recap-time"]').exists()).toBe(true)

    mocks.api.put.mockResolvedValue({ data: { link: { ...LINK, recapEnabled: true, recapTime: '17:30' } } })
    await wrapper.get('[data-testid="chat-bots-telegram-recap-time"]').setValue('17:30')
    await flushPromises()
    expect(mocks.api.put).toHaveBeenLastCalledWith('/chat-bots/telegram/settings', { recapTime: '17:30' })
  })

  it('marks trade alerts as Pro and disables them for free users', async () => {
    const initial = status({ tradeAlertsAvailable: false })
    initial.platforms.discord.link = { ...LINK }
    const wrapper = await mountCard(initial)
    expect(wrapper.find('[data-testid="chat-bots-discord-alerts-pro"]').exists()).toBe(true)
    expect(wrapper.get('[data-testid="chat-bots-discord-alerts"]').attributes('disabled')).toBeDefined()
  })

  it('reverts a setting the server rejects', async () => {
    const initial = status()
    initial.platforms.telegram.link = { ...LINK }
    mocks.api.put.mockRejectedValue({ response: { data: { message: 'Trade-closed alerts require a Pro subscription' } } })
    const wrapper = await mountCard(initial)
    await wrapper.get('[data-testid="chat-bots-telegram-alerts"]').setValue(true)
    await flushPromises()
    expect(mocks.showError).toHaveBeenCalledWith('Telegram', 'Trade-closed alerts require a Pro subscription')
    expect(wrapper.get('[data-testid="chat-bots-telegram-alerts"]').element.checked).toBe(false)
  })

  it('disconnects after confirmation', async () => {
    const initial = status()
    initial.platforms.telegram.link = { ...LINK }
    mocks.api.delete.mockResolvedValue({ data: { success: true } })
    const wrapper = await mountCard(initial)
    await wrapper.get('[data-testid="chat-bots-telegram-disconnect"]').trigger('click')
    await flushPromises()
    expect(mocks.api.delete).toHaveBeenCalledWith('/chat-bots/telegram')
    expect(wrapper.find('[data-testid="chat-bots-telegram-connect"]').exists()).toBe(true)
  })

  it('shows a delivery problem', async () => {
    const initial = status()
    initial.platforms.telegram.link = { ...LINK, deliveryError: 'blocked' }
    const wrapper = await mountCard(initial)
    expect(wrapper.find('[data-testid="chat-bots-telegram-delivery-error"]').exists()).toBe(true)
  })

  it('tells Discord users how the delivery notice clears (a slash command reply does not test DMs)', async () => {
    const initial = status()
    initial.platforms.telegram.link = { ...LINK, deliveryError: 'blocked' }
    initial.platforms.discord.link = { ...LINK, deliveryError: 'blocked' }
    const wrapper = await mountCard(initial)
    expect(wrapper.get('[data-testid="chat-bots-telegram-delivery-error"]').text()).toContain('send it /help')
    const discord = wrapper.get('[data-testid="chat-bots-discord-delivery-error"]').text()
    expect(discord).not.toContain('/help')
    expect(discord).toContain('direct messages')
  })
})
