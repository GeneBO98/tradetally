import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import PatternSummary from './PatternSummary.vue'

const track = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track }) }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))

const offer = { key: 'k1', findings: 2, available: true, reason: null, cost: 2, items: null }
const items = [
  { key: 'profit_given_back', title: 'Open profit given back', strength: 'strong', reading: 'Most of your 120 winners gave back over half.', tip: 'Test a trailing stop in the exits table.', caution: null },
  { key: 'same_ticker_reentry', title: 'Re-entering the same ticker after a loss', strength: 'weak', reading: 'Same-ticker re-entries averaged less.', tip: 'Watch whether the gap holds.', caution: 'The evidence for this is limited, so it could be chance.' }
]
const filters = { startDate: '2026-01-01', endDate: '2026-03-31', accounts: 'a,b' }
const render = summary => mount(PatternSummary, { props: { summary, filters } })
const refusal = code => ({ response: { data: { code } } })

describe('PatternSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.get.mockResolvedValue({ data: { task: null } })
    api.delete.mockResolvedValue({})
  })

  it('offers the summary with its price and writes it only on a click', async () => {
    let finish
    api.post.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const wrapper = render(offer)
    expect(wrapper.text()).toContain('AI can explain the 2 patterns below that passed the evidence check and suggest what to test. Uses 2 AI credits.')
    expect(api.post).not.toHaveBeenCalled()

    await wrapper.get('[data-summary-write]').trigger('click')
    expect(wrapper.get('[data-summary-write]').text()).toBe('Writing…')
    finish({ data: { data: { key: 'k1', items, cached: false, credits_used: 2 } } })
    await flushPromises()
    // Only the date and account filters are sent; the server works out the patterns.
    expect(api.post).toHaveBeenCalledWith('/behavioral-analytics/discipline-simulator/summary', filters, { params: { background: true, subject: 'k1' } })
    const rows = wrapper.findAll('[data-summary-items] li')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('Open profit given back')
    expect(rows[0].text()).toContain('Most of your 120 winners gave back over half. Test a trailing stop in the exits table.')
    expect(rows[0].text()).not.toContain('could be chance')
    expect(rows[1].text()).toContain('The evidence for this is limited, so it could be chance.')
    expect(wrapper.text()).toContain('Written by AI from 2 patterns below that passed the evidence check. The numbers come from your trades.')
    expect(wrapper.find('[data-summary-write]').exists()).toBe(false)
    expect(track).toHaveBeenCalledWith('simulator_ai_summary_written', { patterns: 2, cached: false })
  })

  it('is still writing when the user comes back to the same patterns, and offers no second run', async () => {
    api.get.mockResolvedValue({ data: { task: { run_id: 'r1', status: 'running' } } })
    const wrapper = render(offer)
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/background-tasks/pattern_summary', { params: { subject: 'k1' } })
    expect(wrapper.get('[data-summary-write]').text()).toBe('Writing…')
    expect(wrapper.get('[data-summary-write]').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('You can leave this page.')
    wrapper.unmount()
  })

  it('says why a summary failed while the user was away', async () => {
    api.get.mockResolvedValue({ data: { task: { run_id: 'r1', status: 'failed', response_status: 422, response_body: { code: 'NO_SUMMARY' } } } })
    const wrapper = render(offer)
    await flushPromises()
    expect(wrapper.get('[data-summary-notice]').text()).toContain('Nothing was charged.')
    expect(wrapper.get('[data-summary-write]').text()).toBe('Try again')
  })

  it('names no price when the summary costs nothing', () => {
    const text = render({ ...offer, findings: 1, cost: 0 }).text()
    expect(text).toContain('AI can explain the 1 pattern below')
    expect(text).not.toContain('credit')
  })

  it('shows a saved summary straight away, without a button', () => {
    const wrapper = render({ ...offer, items })
    expect(wrapper.findAll('[data-summary-items] li')).toHaveLength(2)
    expect(wrapper.find('[data-summary-write]').exists()).toBe(false)
    expect(api.post).not.toHaveBeenCalled()
  })

  it.each([
    ['no pattern passed the evidence check', { key: null, findings: 0, available: false, reason: 'no_findings', cost: 0, items: null }],
    ['no AI provider is set up', { ...offer, available: false, reason: 'no_provider' }],
    ['the simulator has no summary status', null]
  ])('stays out of the way when %s', (_, summary) => {
    expect(render(summary).find('section').exists()).toBe(false)
  })

  it('says credits ran out instead of offering a summary it cannot write', () => {
    const wrapper = render({ ...offer, available: false, reason: 'credits' })
    expect(wrapper.get('[data-summary-notice]').text()).toBe("You're out of AI credits this month. Credits reset at the start of each month.")
    expect(wrapper.find('[data-summary-write]').exists()).toBe(false)
  })

  it('reports a failure and lets the user try again', async () => {
    api.post.mockRejectedValueOnce(refusal('NO_SUMMARY')).mockResolvedValueOnce({ data: { data: { key: 'k1', items } } })
    const wrapper = render(offer)
    await wrapper.get('[data-summary-write]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-summary-notice]').text()).toBe('AI could not write a summary that matched your numbers. Nothing was charged.')
    expect(wrapper.get('[data-summary-write]').text()).toBe('Try again')
    await wrapper.get('[data-summary-write]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-summary-items] li')).toHaveLength(2)
    expect(wrapper.find('[data-summary-notice]').exists()).toBe(false)
  })

  it('stops offering once the server says credits are gone', async () => {
    api.post.mockRejectedValue(refusal('INSUFFICIENT_CREDITS'))
    const wrapper = render(offer)
    await wrapper.get('[data-summary-write]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-summary-notice]').text()).toContain('out of AI credits')
    expect(wrapper.find('[data-summary-write]').exists()).toBe(false)
  })

  it('drops a summary that arrives after the filters changed', async () => {
    let finish
    api.post.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const wrapper = render(offer)
    await wrapper.get('[data-summary-write]').trigger('click')
    await wrapper.setProps({ summary: { ...offer, key: 'k2', findings: 1 } })
    finish({ data: { data: { key: 'k1', items } } })
    await flushPromises()
    expect(wrapper.find('[data-summary-items]').exists()).toBe(false)
    expect(wrapper.text()).toContain('AI can explain the 1 pattern below')
  })
})
