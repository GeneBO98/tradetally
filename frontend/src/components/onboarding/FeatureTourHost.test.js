import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory, RouterView } from 'vue-router'
import { reactive, defineComponent, h } from 'vue'

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
vi.mock('@/services/api', () => ({ default: api }))

const authState = reactive({
  user: null,
  onboardingStep: 0,
  proOnboardingStep: 0
})
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState }))

const track = vi.fn()
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))

const { resolveNextRoute } = vi.hoisted(() => ({
  resolveNextRoute: vi.fn(async () => ({ name: 'analysis', query: { tab: 'holdings' } }))
}))

vi.mock('@/constants/featureTours', async (importOriginal) => {
  const actual = await importOriginal()
  const tours = [
    {
      id: 'test-tour',
      releasedAt: '2026-01-01',
      title: 'New in TradeTally',
      summary: 'Two new things.',
      steps: [
        { id: 'one', route: { name: 'dashboard' }, target: 'thing-one', title: 'Thing one', body: 'Body one', fallbackBody: 'No data yet' },
        { id: 'two', route: { name: 'metrics' }, target: 'missing-thing', title: 'Thing two', body: 'Body two', fallbackBody: 'Fallback two' }
      ]
    },
    {
      id: 'perf-tour',
      releasedAt: '2026-01-02',
      title: 'Fast tour',
      summary: 'Tests fast settling, passive spotlighting, and prefetching.',
      steps: [
        {
          id: 'interactive',
          route: { name: 'metrics' },
          target: 'late-thing',
          targetRequiresInteraction: true,
          title: 'Interactive target',
          body: 'Anchored body',
          fallbackBody: 'Interactive fallback'
        },
        {
          id: 'resolved',
          resolveRoute: resolveNextRoute,
          target: 'holdings-target',
          title: 'Holdings target',
          body: 'Holdings body',
          fallbackBody: 'Holdings fallback'
        }
      ]
    }
  ]
  return { ...actual, FEATURE_TOURS: tours, findFeatureTour: id => tours.find(t => t.id === id) || null }
})

import FeatureTourHost from './FeatureTourHost.vue'

const Dashboard = defineComponent({ render: () => h('div', { 'data-tour': 'thing-one', style: 'width:100px;height:40px' }, 'one') })
const Metrics = defineComponent({ render: () => h('div', 'metrics page') })
const Analysis = defineComponent({
  render() {
    return this.$route.query.tab === 'holdings'
      ? h('div', { 'data-tour': 'holdings-target', style: 'width:100px;height:40px' }, 'holdings')
      : h('div', 'screener')
  }
})

function makeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Metrics },
      { path: '/dashboard', name: 'dashboard', component: Dashboard },
      { path: '/metrics', name: 'metrics', component: Metrics },
      { path: '/analysis', name: 'analysis', component: Analysis }
    ]
  })
}

async function mountHost(router, path) {
  const App = defineComponent({ render: () => h('div', [h(FeatureTourHost), h(RouterView)]) })
  const wrapper = mount(App, { global: { plugins: [router] }, attachTo: document.body })
  await router.isReady()
  await router.push(path)
  await flushPromises()
  return wrapper
}

describe('FeatureTourHost', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
    setActivePinia(createPinia())
    api.post.mockResolvedValue({ data: { success: true } })
    authState.user = {
      id: 'u1',
      email: 'trader@example.com',
      tier: 'free',
      feature_tours: { 'perf-tour': { status: 'completed' } }
    }
    authState.onboardingStep = 0
    authState.showOnboardingModal = false
    authState.proOnboardingStep = 0
    // jsdom has no layout: report a size for elements that have inline sizes.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const tour = this.getAttribute && this.getAttribute('data-tour')
      const sized = tour === 'thing-one' || tour === 'late-thing' || tour === 'holdings-target'
      return { top: 100, left: 100, width: sized ? 100 : 0, height: sized ? 40 : 0, right: 200, bottom: 140, x: 100, y: 100 }
    })
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('queues the offer from signup through analytics without marking it seen', async () => {
    authState.showOnboardingModal = true
    const wrapper = await mountHost(makeRouter(), '/dashboard')
    const prompt = () => document.querySelector('[data-testid="feature-tour-prompt"]')
    expect(prompt()).toBeNull()
    authState.onboardingStep = 2
    await flushPromises()
    expect(prompt()).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
    authState.onboardingStep = 6
    authState.showOnboardingModal = false
    await flushPromises()
    expect(prompt()).not.toBeNull()
    wrapper.unmount()
  })

  it('only offers a tour on the dashboard and respects dismissal across navigation', async () => {
    const router = makeRouter()
    const wrapper = await mountHost(router, '/metrics')
    const prompt = () => document.querySelector('[data-testid="feature-tour-prompt"]')
    expect(prompt()).toBeNull()
    await router.push('/dashboard')
    await flushPromises()
    prompt().querySelector('[aria-label="Dismiss what\'s new"]').click()
    await flushPromises()
    await router.push('/metrics')
    await router.push('/dashboard')
    await flushPromises()
    expect(prompt()).toBeNull()
    wrapper.unmount()
  })

  it('does not render a prompt until tour state is known', async () => {
    authState.user = { id: 'u1', email: 'trader@example.com', feature_tours: null }
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard')
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    wrapper.unmount()
  })

  it.each([
    [390, 844, 640],
    [820, 540, 294]
  ])('keeps the card above a low toggle at %i x %i', async (width, height, top) => {
    vi.stubGlobal('innerWidth', width)
    vi.stubGlobal('innerHeight', height)
    vi.stubGlobal('scrollBy', vi.fn())
    const wrapper = await mountHost(makeRouter(), '/dashboard')
    const target = wrapper.get('[data-tour="thing-one"]').element
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top, left: 20, width: 350, height: 20 })
    await wrapper.get('[data-testid="feature-tour-prompt"] button').trigger('click')
    await flushPromises()
    expect(target.scrollIntoView).toHaveBeenCalled()
    const spotlight = wrapper.get('[data-testid="feature-tour-spotlight"]').element
    const card = wrapper.get('[data-testid="feature-tour-step"]').element
    expect(spotlight.style.top).toBe(`${top - 6}px`)
    const cardBottom = height - parseFloat(card.style.bottom)
    expect(cardBottom).toBeLessThan(top - 6)
    expect(cardBottom - parseFloat(card.style.maxHeight)).toBeGreaterThanOrEqual(16)
    wrapper.unmount()
  })

  it('uses fallback copy instead of spotlighting a visible but empty metric', async () => {
    const wrapper = await mountHost(makeRouter(), '/dashboard')
    wrapper.get('[data-tour="thing-one"]').element.dataset.tourEmpty = 'true'
    vi.useFakeTimers()
    const buttons = document.querySelectorAll('[data-testid="feature-tour-prompt"] button')
    Array.from(buttons).find(button => button.textContent.includes('Show me')).click()
    await vi.advanceTimersByTimeAsync(6000)
    expect(document.querySelector('[data-testid="feature-tour-step"]').textContent).toContain('No data yet')
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).toBeNull()
    wrapper.unmount()
  })

  it('walks the steps, falls back when a feature cannot be found, and saves completion', async () => {
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard')

    const prompt = document.querySelector('[data-testid="feature-tour-prompt"]')
    expect(prompt.textContent).toContain('New in TradeTally')
    expect(prompt.textContent).toContain('Show me (2 stops)')
    ;[...prompt.querySelectorAll('button')].find(b => b.textContent.includes('Show me')).click()
    await flushPromises()

    // Step 1 is anchored on the dashboard element
    let step = document.querySelector('[data-testid="feature-tour-step"]')
    expect(step.textContent).toContain('Thing one')
    expect(step.textContent).toContain('Body one')
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).not.toBeNull()

    vi.useFakeTimers()
    ;[...step.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next').click()
    await vi.advanceTimersByTimeAsync(500)
    vi.useRealTimers()
    await flushPromises()

    // Step 2 navigates to metrics, settles quickly on an idle page, and shows the fallback
    expect(router.currentRoute.value.name).toBe('metrics')
    step = document.querySelector('[data-testid="feature-tour-step"]')
    expect(step.textContent).toContain('Thing two')
    expect(step.textContent).toContain('Fallback two')
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).toBeNull()

    ;[...step.querySelectorAll('button')].find(b => b.textContent.trim() === 'Done').click()
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/users/feature-tours/test-tour', { status: 'completed', lastStep: 1 })
    expect(document.querySelector('[data-testid="feature-tour-step"]')).toBeNull()
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    expect(track).toHaveBeenCalledWith('feature_tour_completed', { tour_id: 'test-tour' })
    wrapper.unmount()
  })

  it('Escape dismisses an active tour and the prompt does not return', async () => {
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard')
    ;[...document.querySelectorAll('[data-testid="feature-tour-prompt"] button')].find(b => b.textContent.includes('Show me')).click()
    await flushPromises()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/users/feature-tours/test-tour', { status: 'dismissed', lastStep: 0 })
    expect(document.querySelector('[data-testid="feature-tour-step"]')).toBeNull()
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    wrapper.unmount()
  })

  it('Dismiss saves without offering another unseen tour', async () => {
    authState.user.feature_tours = {}
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard')
    ;[...document.querySelectorAll('[data-testid="feature-tour-prompt"] button')].find(b => b.textContent.trim() === 'Dismiss').click()
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/users/feature-tours/test-tour', { status: 'dismissed', lastStep: null })
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    expect(document.querySelector('[data-testid="feature-tour-step"]')).toBeNull()
    wrapper.unmount()
  })

  it('closing a replayed tour does not pop the next unseen offer', async () => {
    api.delete.mockResolvedValue({ data: { success: true } })
    // perf-tour is unseen, so it would be offered right after test-tour closes.
    authState.user = { id: 'u1', email: 'trader@example.com', feature_tours: { 'test-tour': { status: 'completed' } } }
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard?tour=test-tour')
    await flushPromises()
    document.querySelector('[aria-label="Close tour"]').click()
    await flushPromises()
    expect(document.querySelector('[data-testid="feature-tour-step"]')).toBeNull()
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    expect(track.mock.calls.filter(([name]) => name === 'feature_tour_dismissed')).toHaveLength(1)
    wrapper.unmount()
  })

  it('sits above a bottom bar that pads the page, so its buttons stay clickable', async () => {
    document.body.style.paddingBottom = '96px'
    const wrapper = await mountHost(makeRouter(), '/dashboard')
    const prompt = document.querySelector('[data-testid="feature-tour-prompt"]')
    expect(prompt.style.bottom).toBe('112px')
    document.body.style.paddingBottom = ''
    await flushPromises()
    expect(prompt.style.bottom).toBe('')
    wrapper.unmount()
  })

  it('?tour= replays a finished tour', async () => {
    api.delete.mockResolvedValue({ data: { success: true } })
    authState.user = { id: 'u1', email: 'trader@example.com', feature_tours: { 'test-tour': { status: 'completed' } } }
    const router = makeRouter()
    const wrapper = await mountHost(router, '/dashboard?tour=test-tour')
    await flushPromises()
    expect(api.delete).toHaveBeenCalledWith('/users/feature-tours/test-tour')
    expect(router.currentRoute.value.query.tour).toBeUndefined()
    expect(document.querySelector('[data-testid="feature-tour-step"]').textContent).toContain('Thing one')
    wrapper.unmount()
  })

  it('skips blocking wait for interaction-gated targets, spotlights passively, prefetches resolveRoute, and navigates query tabs', async () => {
    authState.user = {
      id: 'u1',
      email: 'trader@example.com',
      tier: 'pro',
      feature_tours: { 'test-tour': { status: 'completed' } }
    }
    const router = makeRouter()
    const wrapper = await mountHost(router, '/analysis')
    expect(document.querySelector('[data-testid="feature-tour-prompt"]')).toBeNull()
    await router.push('/dashboard')
    await flushPromises()

    // Start perf-tour directly via prompt
    const prompt = document.querySelector('[data-testid="feature-tour-prompt"]')
    ;[...prompt.querySelectorAll('button')].find(b => b.textContent.includes('Show me')).click()
    await flushPromises()

    // Step 1 has targetRequiresInteraction: true, so it settles immediately without waiting
    let step = document.querySelector('[data-testid="feature-tour-step"]')
    expect(step.textContent).toContain('Interactive target')
    expect(step.textContent).toContain('Interactive fallback')
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).toBeNull()

    // Next step's resolveRoute was already prefetched while on step 1
    expect(resolveNextRoute).toHaveBeenCalledTimes(1)

    // When the user reveals the target later, the passive observer spotlights it live
    const lateEl = document.createElement('div')
    lateEl.setAttribute('data-tour', 'late-thing')
    document.body.appendChild(lateEl)
    await flushPromises()
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).not.toBeNull()
    expect(step.textContent).toContain('Anchored body')

    // Navigate back to /analysis (default tab) before advancing to step 2 (query tab=holdings)
    await router.push('/analysis')
    await flushPromises()

    // Step 2 reuses the prefetched resolveRoute result and switches to ?tab=holdings
    ;[...step.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next').click()
    await flushPromises()
    expect(resolveNextRoute).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.name).toBe('analysis')
    expect(router.currentRoute.value.query.tab).toBe('holdings')
    expect(document.querySelector('[data-testid="feature-tour-spotlight"]')).not.toBeNull()
    wrapper.unmount()
  })
})
