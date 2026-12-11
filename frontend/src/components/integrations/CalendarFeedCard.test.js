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

import CalendarFeedCard from './CalendarFeedCard.vue'

const FEED_URL = `https://app.example.com/api/calendar-feed/${'a'.repeat(64)}.ics`

function status(overrides = {}) {
  return {
    enabled: true,
    active: false,
    tokenCreatedAt: null,
    lastAccessedAt: null,
    earningsAvailable: true,
    timezone: 'America/New_York',
    windowDays: 60,
    settings: {
      includeEarnings: true,
      includeWatchlists: true,
      includeDcaReminders: true,
      weeklyReviewEnabled: false,
      weeklyReviewDay: 0,
      weeklyReviewTime: '17:00'
    },
    ...overrides
  }
}

async function mountCard(initial = status()) {
  mocks.api.get.mockResolvedValue({ data: initial })
  const wrapper = mount(CalendarFeedCard, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('CalendarFeedCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders nothing when the feed is not enabled or the API is missing', async () => {
    const disabled = await mountCard({ enabled: false })
    expect(disabled.find('[data-tour="integration-calendar-feed"]').exists()).toBe(false)

    mocks.api.get.mockRejectedValue({ response: { status: 404 } })
    const missing = mount(CalendarFeedCard)
    await flushPromises()
    expect(missing.html()).not.toContain('Calendar feed')
  })

  it('creates a link and shows copy, Google and Apple options once', async () => {
    const wrapper = await mountCard()
    expect(wrapper.find('[data-tour="integration-calendar-feed"]').exists()).toBe(true)

    mocks.api.post.mockResolvedValue({
      data: { ...status({ active: true, tokenCreatedAt: '2026-12-01T12:00:00Z' }), feedUrl: FEED_URL }
    })
    await wrapper.find('[data-testid="calendar-feed-create"]').trigger('click')
    await flushPromises()

    expect(mocks.api.post).toHaveBeenCalledWith('/calendar-feed/token')
    expect(wrapper.find('#calendar-feed-url').element.value).toBe(FEED_URL)
    const webcal = `webcal://app.example.com/api/calendar-feed/${'a'.repeat(64)}.ics`
    expect(wrapper.find('[data-testid="calendar-feed-apple"]').attributes('href')).toBe(webcal)
    expect(wrapper.find('[data-testid="calendar-feed-google"]').attributes('href'))
      .toBe(`https://calendar.google.com/calendar/render?cid=${webcal}`)
    expect(wrapper.find('[data-testid="calendar-feed-google"]').attributes('rel')).toContain('noopener')
    expect(wrapper.text()).toContain('From URL')

    const writeText = vi.fn().mockResolvedValue()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await wrapper.find('[data-testid="calendar-feed-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(FEED_URL)
    expect(wrapper.find('[data-testid="calendar-feed-copy"]').text()).toBe('Copied')
  })

  it('after a reload an active link shows status without the URL', async () => {
    const wrapper = await mountCard(status({ active: true, tokenCreatedAt: '2026-12-01T12:00:00Z' }))
    expect(wrapper.find('[data-testid="calendar-feed-active"]').exists()).toBe(true)
    expect(wrapper.find('#calendar-feed-url').exists()).toBe(false)
    expect(wrapper.find('[data-testid="calendar-feed-google"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Not fetched by a calendar app yet')
  })

  it('rotates and revokes after confirmation', async () => {
    const wrapper = await mountCard(status({ active: true }))

    mocks.api.post.mockResolvedValue({ data: { ...status({ active: true }), feedUrl: FEED_URL } })
    await wrapper.find('[data-testid="calendar-feed-rotate"]').trigger('click')
    await flushPromises()
    expect(mocks.showConfirmation).toHaveBeenCalledTimes(1)
    expect(wrapper.find('#calendar-feed-url').element.value).toBe(FEED_URL)

    mocks.api.delete.mockResolvedValue({ data: status({ active: false }) })
    await wrapper.find('[data-testid="calendar-feed-revoke"]').trigger('click')
    await flushPromises()
    expect(mocks.api.delete).toHaveBeenCalledWith('/calendar-feed/token')
    expect(wrapper.find('#calendar-feed-url').exists()).toBe(false)
    expect(wrapper.find('[data-testid="calendar-feed-create"]').exists()).toBe(true)
  })

  it('saves settings toggles and the review time', async () => {
    const wrapper = await mountCard()
    mocks.api.put.mockImplementation(async (_url, body) => ({
      data: status({ settings: { ...status().settings, ...body } })
    }))

    await wrapper.find('[data-testid="calendar-feed-review"]').setValue(true)
    await flushPromises()
    expect(mocks.api.put).toHaveBeenCalledWith('/calendar-feed/settings', { weeklyReviewEnabled: true })
    expect(wrapper.text()).toContain('America/New_York')

    const time = wrapper.find('[data-testid="calendar-feed-review-time"]')
    await time.setValue('08:30')
    await flushPromises()
    expect(mocks.api.put).toHaveBeenLastCalledWith('/calendar-feed/settings', { weeklyReviewTime: '08:30' })

    await wrapper.find('[data-testid="calendar-feed-earnings"]').setValue(false)
    await flushPromises()
    expect(mocks.api.put).toHaveBeenLastCalledWith('/calendar-feed/settings', { includeEarnings: false })
    expect(wrapper.find('[data-testid="calendar-feed-watchlists"]').attributes('disabled')).toBeDefined()

    await wrapper.find('[data-testid="calendar-feed-dca"]').setValue(false)
    await flushPromises()
    expect(mocks.api.put).toHaveBeenLastCalledWith('/calendar-feed/settings', { includeDcaReminders: false })
  })

  it('reverts a toggle when saving fails', async () => {
    const wrapper = await mountCard()
    mocks.api.put.mockRejectedValue({ response: { data: { error: 'Nope' } } })
    await wrapper.find('[data-testid="calendar-feed-watchlists"]').setValue(false)
    await flushPromises()
    expect(mocks.showError).toHaveBeenCalledWith('Calendar feed', 'Nope')
    expect(wrapper.find('[data-testid="calendar-feed-watchlists"]').element.checked).toBe(true)
  })

  it('notes when earnings need Pro', async () => {
    const wrapper = await mountCard(status({ earningsAvailable: false }))
    expect(wrapper.find('[data-testid="calendar-feed-earnings-pro"]').exists()).toBe(true)
  })
})
