import { beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const push = vi.fn(async () => {})
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

const auth = { advanceOnboardingStep: vi.fn(async () => {}), skipOnboarding: vi.fn(async () => {}) }
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))

const showSuccess = vi.fn()
vi.mock('@/composables/useNotification', () => ({ useNotification: () => ({ showSuccess }) }))

import OnboardingCard from './OnboardingCard.vue'

const lastStep = {
  step: 5, totalSteps: 5, nextStep: 6, title: 'Performance Calendar',
  description: 'See your P&L at a glance.', ctaLabel: 'Review your trades', ctaRoute: 'trades'
}

beforeEach(() => {
  push.mockClear()
  showSuccess.mockClear()
  auth.advanceOnboardingStep.mockClear()
  auth.skipOnboarding.mockClear()
})

it('closes the tour on its last step with a next step to take', async () => {
  const wrapper = mount(OnboardingCard, { props: lastStep })
  await wrapper.findAll('button').find(b => b.text() === 'Review your trades').trigger('click')
  await flushPromises()
  expect(auth.advanceOnboardingStep).toHaveBeenCalledWith(6, 'free')
  expect(push).toHaveBeenCalledWith({ name: 'trades' })
  expect(showSuccess).toHaveBeenCalledTimes(1)
  const [title, message, options] = showSuccess.mock.calls[0]
  expect(title).toBe("You're set up")
  expect(message).toContain('import the rest of your history')
  expect(options.actions.map(action => action.label)).toEqual(['Import trades', 'Connect a broker'])
  options.actions[1].onClick()
  expect(push).toHaveBeenLastCalledWith({ name: 'broker-sync' })
})

it('does not show the wrap-up on earlier steps or when skipping', async () => {
  const wrapper = mount(OnboardingCard, { props: { ...lastStep, step: 3, nextStep: 4, ctaRoute: 'accounts' } })
  await wrapper.findAll('button').find(b => b.text() === 'Review your trades').trigger('click')
  await flushPromises()
  expect(showSuccess).not.toHaveBeenCalled()

  const last = mount(OnboardingCard, { props: lastStep })
  await last.findAll('button').find(b => b.text() === 'Skip tour').trigger('click')
  await flushPromises()
  expect(showSuccess).not.toHaveBeenCalled()
})

it('hides on the first Skip click and ignores repeat clicks while saving', async () => {
  let finish
  auth.skipOnboarding.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const wrapper = mount(OnboardingCard, { props: lastStep })
  const dismiss = wrapper.get('button[aria-label="Dismiss"]')
  await dismiss.trigger('click')
  await dismiss.trigger('click')
  expect(wrapper.find('[role="region"]').exists()).toBe(false)
  expect(auth.skipOnboarding).toHaveBeenCalledTimes(1)
  finish()
  await flushPromises()
})
