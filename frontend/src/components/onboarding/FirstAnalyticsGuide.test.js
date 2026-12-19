import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import FirstAnalyticsGuide from './FirstAnalyticsGuide.vue'

vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: { id: 1 } }) }))

const rects = {}
let wrapper

function addMetric(id, rect) {
  const el = document.createElement('div')
  el.dataset.onboardingMetric = id
  el.setAttribute('data-metric-spotlight', '')
  el.scrollIntoView = vi.fn()
  el.getBoundingClientRect = () => ({ ...rects[id] })
  rects[id] = rect
  document.body.appendChild(el)
}

async function start(level = 'intermediate') {
  wrapper = mount(FirstAnalyticsGuide, { attachTo: document.body, props: { summary: { totalTrades: 4 } } })
  const button = wrapper.findAll('button').find(b => b.text() === level[0].toUpperCase() + level.slice(1))
  await button.trigger('click')
  await flushPromises()
  return wrapper.get('[data-testid="metric-tour-card"]')
}

beforeEach(() => {
  vi.stubGlobal('innerWidth', 2560)
  vi.stubGlobal('innerHeight', 1440)
  vi.stubGlobal('requestAnimationFrame', cb => { queueMicrotask(cb); return 1 })
  addMetric('profit-factor', { top: 100, left: 1200, width: 200, height: 100 })
  addMetric('score', { top: 100, left: 2400, width: 150, height: 100 })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

it('anchors the card below the highlighted metric on wide screens', async () => {
  const card = await start()
  expect(card.attributes('style')).toContain('top: 217px')
  expect(card.attributes('style')).toContain('left: 1200px')
  expect(card.classes()).not.toContain('bottom-4')
})

it('keeps the card inside the viewport for metrics near the right edge', async () => {
  const card = await start()
  await wrapper.findAll('button').find(b => b.text() === 'Next metric').trigger('click')
  await flushPromises()
  // 2560 - 448 card width - 16 margin
  expect(card.attributes('style')).toContain('left: 2096px')
})

it('places the card above a metric near the bottom of the screen', async () => {
  rects['profit-factor'] = { top: 1300, left: 1200, width: 200, height: 100 }
  const card = await start()
  expect(card.attributes('style')).toContain('bottom: 157px')
})

it('follows the metric as the page scrolls and docks once it leaves the screen', async () => {
  const card = await start()
  rects['profit-factor'] = { top: 400, left: 1200, width: 200, height: 100 }
  window.dispatchEvent(new Event('scroll'))
  await flushPromises()
  expect(card.attributes('style')).toContain('top: 517px')
  rects['profit-factor'] = { top: -300, left: 1200, width: 200, height: 100 }
  window.dispatchEvent(new Event('scroll'))
  await flushPromises()
  expect(card.classes()).toContain('bottom-4')
  expect(card.attributes('style') || '').not.toContain('top:')
})

it('docks at the bottom on phones', async () => {
  vi.stubGlobal('innerWidth', 390)
  const card = await start()
  expect(card.classes()).toContain('bottom-4')
})

it('stops tracking scroll and resize when the tour closes', async () => {
  const remove = vi.spyOn(window, 'removeEventListener')
  await start()
  await wrapper.findAll('button').find(b => b.text() === 'Close').trigger('click')
  await flushPromises()
  expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function), { capture: true })
  expect(remove).toHaveBeenCalledWith('resize', expect.any(Function))
  remove.mockRestore()
})

it('labels the inner walkthrough by metric, distinct from the onboarding step', async () => {
  const card = await start('beginner')
  expect(card.text()).toContain('Metric 1 of 5')
  expect(card.text()).not.toMatch(/Dashboard metrics|Step \d/)
})

it('keeps one line and one button row in the card while the walkthrough opens and closes', async () => {
  wrapper = mount(FirstAnalyticsGuide, { attachTo: document.body, props: { summary: { totalTrades: 4 } } })
  const inline = () => wrapper.findAll('[data-testid="first-analytics-guide"] > p, [data-testid="first-analytics-guide"] > div')
    .filter(node => !node.attributes('data-testid')).map(node => node.element.tagName)
  const before = inline()
  await wrapper.findAll('button').find(b => b.text() === 'Intermediate').trigger('click')
  await flushPromises()
  const during = inline()
  await wrapper.get('[data-testid="metric-tour-card"]').findAll('button').find(b => b.text() === 'Close').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Metric walkthrough complete')
  expect(inline()).toEqual(during)
  expect(during).toEqual(before)
})

it('reuses a saved experience answer instead of asking again, without opening by itself', async () => {
  localStorage.setItem('tt_tour_experience_1', 'intermediate')
  wrapper = mount(FirstAnalyticsGuide, { attachTo: document.body, props: { summary: { totalTrades: 4 } } })
  await flushPromises()
  expect(wrapper.text()).not.toContain('How much trading experience')
  expect(wrapper.text()).toContain('Set for intermediate traders')
  expect(wrapper.find('[data-testid="metric-tour-card"]').exists()).toBe(false)
  await wrapper.findAll('button').find(b => b.text() === 'Start walkthrough').trigger('click')
  await flushPromises()
  expect(wrapper.get('[data-testid="metric-tour-card"]').text()).toContain('Profit Factor')
  expect(wrapper.emitted('highlight')?.at(-1)).toEqual(['profit-factor'])
})

it('saves the answer for later tours', async () => {
  await start('advanced')
  expect(localStorage.getItem('tt_tour_experience_1')).toBe('advanced')
})
