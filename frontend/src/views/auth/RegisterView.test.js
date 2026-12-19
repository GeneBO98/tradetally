import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

const authState = reactive({ loading: false, error: null, register: vi.fn() })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState }))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showError: vi.fn(), showSuccess: vi.fn() })
}))
vi.mock('@/composables/useRegistrationMode', () => ({
  useRegistrationMode: () => ({
    registrationConfig: ref({ allowRegistration: true, billingEnabled: false }),
    fetchRegistrationConfig: vi.fn(async () => ({}))
  })
}))

import RegisterView from './RegisterView.vue'

const Stub = { template: '<div />' }

async function mountRegister({ withTerms }) {
  const routes = [
    { path: '/register', name: 'register', component: RegisterView },
    { path: '/login', name: 'login', component: Stub },
    { path: '/forgot-password', name: 'forgot-password', component: Stub },
    { path: '/privacy', name: 'privacy-policy', component: Stub }
  ]
  if (withTerms) routes.push({ path: '/terms', name: 'terms-of-service', component: Stub })
  const router = createRouter({ history: createMemoryHistory(), routes })
  router.push('/register')
  await router.isReady()
  const wrapper = mount(RegisterView, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

describe('RegisterView', () => {
  beforeEach(() => {
    authState.loading = false
    authState.error = null
  })

  it('toggles password visibility with an accessible button', async () => {
    const wrapper = await mountRegister({ withTerms: false })
    const input = wrapper.find('#password')
    const toggle = wrapper.find('button[aria-controls="password"]')

    expect(input.attributes('type')).toBe('password')
    expect(toggle.attributes('type')).toBe('button')
    expect(toggle.attributes('aria-label')).toBe('Show password')
    expect(toggle.attributes('aria-pressed')).toBe('false')

    await toggle.trigger('click')
    expect(input.attributes('type')).toBe('text')
    expect(toggle.attributes('aria-pressed')).toBe('true')

    await toggle.trigger('click')
    expect(input.attributes('type')).toBe('password')
    expect(toggle.attributes('aria-pressed')).toBe('false')
  })

  it('toggling the password does not submit the form', async () => {
    const wrapper = await mountRegister({ withTerms: false })
    await wrapper.find('button[aria-controls="password"]').trigger('click')
    expect(authState.register).not.toHaveBeenCalled()
  })

  it('links the Terms of Service and Privacy Policy under the button when both pages exist', async () => {
    const wrapper = await mountRegister({ withTerms: true })
    const legal = wrapper.find('[data-testid="register-legal"]')

    expect(legal.text().replace(/\s+/g, ' ')).toBe(
      'By creating an account you agree to the Terms of Service and Privacy Policy.'
    )
    const hrefs = legal.findAll('a').map(a => a.attributes('href'))
    expect(hrefs).toEqual(['/terms', '/privacy'])
  })

  it('links only the Privacy Policy when the instance has no Terms page', async () => {
    const wrapper = await mountRegister({ withTerms: false })
    const legal = wrapper.find('[data-testid="register-legal"]')

    expect(legal.text().replace(/\s+/g, ' ')).toBe('By creating an account you agree to the Privacy Policy.')
    expect(legal.findAll('a').map(a => a.attributes('href'))).toEqual(['/privacy'])
  })
})
