import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive } from 'vue'

const { api, uiPrefs, notify } = vi.hoisted(() => ({
  api: { put: vi.fn() },
  uiPrefs: { initialized: true, notifyChanged: vi.fn(), flush: vi.fn(async () => {}) },
  notify: { showSuccess: vi.fn(), showError: vi.fn() }
}))

vi.mock('@/services/api', () => ({ default: api }))

const authState = reactive({ user: null })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState }))

const uiPrefsState = reactive(uiPrefs)
vi.mock('@/stores/uiPreferences', () => ({ useUiPreferencesStore: () => uiPrefsState }))
vi.mock('@/composables/useNotification', () => ({ useNotification: () => notify }))

const routeState = reactive({ meta: { requiresAuth: true } })
vi.mock('vue-router', () => ({ useRoute: () => routeState }))

import TimezoneSwitchPrompt from './TimezoneSwitchPrompt.vue'
import { TIMEZONE_PROMPT_DISMISSED_KEY } from '@/utils/browserTimezone'

let browserZone = 'America/Chicago'
let resolvedOptions

function mountPrompt() {
  return mount(TimezoneSwitchPrompt)
}

const prompt = wrapper => wrapper.find('[data-testid="timezone-switch-prompt"]')
const button = (wrapper, label) => wrapper.findAll('button').find(b => b.text() === label)

describe('TimezoneSwitchPrompt', () => {
  it('stores Keep UTC in a key the preferences store syncs to the server', async () => {
    // notifyChanged ignores unknown keys, so the answer would stay on one device.
    const { SYNCED_KEYS } = await vi.importActual('@/stores/uiPreferences')
    expect(SYNCED_KEYS).toContain(TIMEZONE_PROMPT_DISMISSED_KEY)
  })

  beforeEach(() => {
    browserZone = 'America/Chicago'
    resolvedOptions = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockImplementation(() => ({ timeZone: browserZone }))
    localStorage.clear()
    authState.user = { id: 1, timezone: 'UTC' }
    uiPrefsState.initialized = true
    routeState.meta = { requiresAuth: true }
    api.put.mockReset()
  })

  afterEach(() => {
    resolvedOptions.mockRestore()
  })

  it('offers the browser zone when the account is on UTC', () => {
    const wrapper = mountPrompt()
    expect(prompt(wrapper).exists()).toBe(true)
    expect(prompt(wrapper).text()).toContain('Times are shown in UTC. Switch to America/Chicago?')
    expect(button(wrapper, 'Switch')).toBeTruthy()
    expect(button(wrapper, 'Keep UTC')).toBeTruthy()
  })

  it('treats a missing account timezone as UTC', () => {
    authState.user = { id: 1, timezone: null }
    expect(prompt(mountPrompt()).exists()).toBe(true)
  })

  it('stays hidden when the account already has a non-UTC zone', () => {
    authState.user = { id: 1, timezone: 'America/New_York' }
    expect(prompt(mountPrompt()).exists()).toBe(false)
  })

  it.each(['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT'])('stays hidden when the browser zone is %s', zone => {
    browserZone = zone
    expect(prompt(mountPrompt()).exists()).toBe(false)
  })

  it('stays hidden on routes that do not require sign-in', () => {
    routeState.meta = {}
    expect(prompt(mountPrompt()).exists()).toBe(false)
  })

  it('waits for synced preferences before deciding', async () => {
    uiPrefsState.initialized = false
    const wrapper = mountPrompt()
    expect(prompt(wrapper).exists()).toBe(false)

    // Server preferences say the user already answered on another device.
    localStorage.setItem('timezone_prompt_dismissed', 'true')
    uiPrefsState.initialized = true
    await flushPromises()
    expect(prompt(wrapper).exists()).toBe(false)
  })

  it('Switch saves the browser zone and updates the signed-in user', async () => {
    api.put.mockResolvedValue({ data: { user: { id: 1, timezone: 'America/Chicago' } } })
    const wrapper = mountPrompt()

    await button(wrapper, 'Switch').trigger('click')
    await flushPromises()

    expect(api.put).toHaveBeenCalledWith('/users/profile', { timezone: 'America/Chicago' })
    expect(authState.user.timezone).toBe('America/Chicago')
    expect(prompt(wrapper).exists()).toBe(false)
    expect(notify.showSuccess).toHaveBeenCalled()
  })

  it('Switch keeps the prompt and reports an error when saving fails', async () => {
    api.put.mockRejectedValue({ response: { data: { error: 'Server down' } } })
    const wrapper = mountPrompt()

    await button(wrapper, 'Switch').trigger('click')
    await flushPromises()

    expect(authState.user.timezone).toBe('UTC')
    expect(prompt(wrapper).exists()).toBe(true)
    expect(notify.showError).toHaveBeenCalledWith('Timezone not changed', 'Server down')
  })

  it('Keep UTC hides the prompt and remembers the choice in synced preferences', async () => {
    const wrapper = mountPrompt()

    await button(wrapper, 'Keep UTC').trigger('click')
    await flushPromises()

    expect(api.put).not.toHaveBeenCalled()
    expect(prompt(wrapper).exists()).toBe(false)
    expect(localStorage.getItem('timezone_prompt_dismissed')).toBe('true')
    expect(uiPrefsState.notifyChanged).toHaveBeenCalledWith('timezone_prompt_dismissed', true)
    expect(uiPrefsState.flush).toHaveBeenCalled()

    // A later visit (new mount) stays quiet.
    expect(prompt(mountPrompt()).exists()).toBe(false)
  })
})
