import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }))
vi.mock('@/services/api', () => ({ default: api }))

import { useInvestmentsStore } from '@/stores/investments'
import PositionThesisPanel from './PositionThesisPanel.vue'
import PositionThesisSummary from './PositionThesisSummary.vue'

const thesis = extra => ({
  symbol: 'ACME', is_contract: false, reason: 'Safe dividend', status: null, checking: false, checked_at: null,
  note: null, against: [], supports: [], news_count: null, figure_count: null, ...extra
})
const against = thesis({
  status: 'against', checked_at: '2026-12-24T12:00:00Z', news_count: 12, figure_count: 1,
  against: [{
    claim: 'Safe dividend', strength: 'strong', explanation: 'Acme cut its dividend by 40%.',
    evidence: [{ kind: 'news', title: 'Acme cuts dividend', source: 'Wire', url: 'https://example.com/1', date: '2026-12-01' }]
  }]
})
const ai = extra => ({ available: true, reason: null, cost: 1, rechecks: true, ...extra })

async function show(component, theses, settings = ai(), props = {}) {
  api.get.mockResolvedValue({ data: { theses, ai: settings } })
  await useInvestmentsStore().fetchPositionTheses()
  const wrapper = mount(component, { props: { symbol: 'ACME', ...props }, global: { stubs: { Teleport: true } } })
  await flushPromises()
  return wrapper
}
const button = (wrapper, text) => wrapper.findAll('button').find(item => item.text().startsWith(text))

beforeEach(() => {
  setActivePinia(createPinia())
  vi.resetAllMocks()
})

describe('position reason in the holdings table', () => {
  it('offers the field on a position without a reason and opens it', async () => {
    const wrapper = await show(PositionThesisSummary, [])
    await button(wrapper, 'Add why you bought this').trigger('click')
    expect(wrapper.find('textarea').exists()).toBe(true)
  })

  it('warns in the row when something goes against the reason', async () => {
    const wrapper = await show(PositionThesisSummary, [against])
    expect(wrapper.text()).toContain('Going against your reason')
    expect(wrapper.text()).toContain('Acme cut its dividend by 40%.')
  })

  it('opens from a notification and says when it is closed', async () => {
    const wrapper = await show(PositionThesisSummary, [against], ai(), { requested: true })
    expect(wrapper.find('textarea').exists()).toBe(true)
    wrapper.findComponent({ name: 'BaseModal' }).vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.emitted('closed')).toHaveLength(1)
  })

  it('falls back to the source headline when the sentence was rejected', async () => {
    const point = { ...against.against[0], explanation: null }
    const wrapper = await show(PositionThesisSummary, [{ ...against, against: [point] }])
    expect(wrapper.text()).toContain('Acme cuts dividend')
  })

  it('does not show the stock reason on contracts of the same symbol', async () => {
    const wrapper = await show(PositionThesisSummary, [against], ai(), { isContract: true })
    expect(wrapper.text()).toBe('Add why you bought this')
  })
})

describe('position reason form', () => {
  it('saves first, then checks, and shows the sources', async () => {
    const wrapper = await show(PositionThesisPanel, [])
    expect(wrapper.text()).toContain('Uses 1 AI credit.')
    api.put.mockResolvedValue({ data: { thesis: thesis() } })
    let finish
    api.post.mockReturnValue(new Promise(resolve => { finish = resolve }))
    await wrapper.find('textarea').setValue('Safe dividend')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/investments/portfolio/theses', { symbol: 'ACME', is_contract: false, reason: 'Safe dividend' })
    expect(wrapper.text()).toContain('Checking')
    finish({ data: { thesis: against } })
    await flushPromises()
    const link = wrapper.find('a')
    expect(link.attributes()).toMatchObject({ href: 'https://example.com/1', rel: 'noopener noreferrer' })
    expect(wrapper.text()).toContain('You said "Safe dividend"')
  })

  it('still saves when AI cannot run, and says why', async () => {
    const wrapper = await show(PositionThesisPanel, [], ai({ available: false, reason: 'no_provider', cost: 0 }))
    expect(wrapper.text()).toContain('Set up an AI provider')
    api.put.mockResolvedValue({ data: { thesis: thesis() } })
    await wrapper.find('textarea').setValue('Safe dividend')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(api.put).toHaveBeenCalledTimes(1)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('keeps the last verdict when a new check fails', async () => {
    const wrapper = await show(PositionThesisPanel, [against])
    api.post.mockRejectedValue({ response: { data: { code: 'AI_UNAVAILABLE', error: 'Temporarily unavailable.' } } })
    await button(wrapper, 'Check again').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Temporarily unavailable.')
    expect(wrapper.text()).toContain('Going against your reason')
  })

  it('does not promise weekly checks when background jobs are off', async () => {
    const wrapper = await show(PositionThesisPanel, [], ai({ rechecks: false }))
    expect(wrapper.text()).not.toContain('once a week')
  })

  it('keeps what the user is typing when the list reloads', async () => {
    const wrapper = await show(PositionThesisPanel, [thesis()])
    await wrapper.find('textarea').setValue('Safe dividend and growth')
    api.get.mockResolvedValue({ data: { theses: [against], ai: ai() } })
    await useInvestmentsStore().fetchPositionTheses()
    await flushPromises()
    expect(wrapper.find('textarea').element.value).toBe('Safe dividend and growth')
  })

  it('removes the reason', async () => {
    const wrapper = await show(PositionThesisPanel, [against])
    api.put.mockResolvedValue({ data: { thesis: null } })
    await button(wrapper, 'Remove').trigger('click')
    await flushPromises()
    expect(wrapper.find('textarea').element.value).toBe('')
    expect(wrapper.text()).not.toContain('Going against your reason')
  })
})
