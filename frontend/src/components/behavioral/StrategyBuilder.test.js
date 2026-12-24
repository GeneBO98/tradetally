import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import StrategyImport from './StrategyImport.vue'
import { parseStrategy } from './strategyImport'
import BaseSelect from '@/components/common/BaseSelect.vue'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
let task
const serve = strategies => api.get.mockImplementation(async url => ({ data: url.startsWith('/background-tasks/') ? { task } : { strategies } }))
beforeEach(() => { task = null; api.delete.mockReset().mockResolvedValue({}); serve([]) })
const button = (wrapper, name) => wrapper.findAll('button').find(b => b.text() === name).trigger('click')
const field = (wrapper, name) => wrapper.findAll('label').find(l => l.text().startsWith(name)).get('input, select')
const pick = (wrapper, name, value) => wrapper.findAllComponents(BaseSelect)
  .find(select => select.vm.$attrs['aria-label'] === name).vm.$emit('update:modelValue', value)
const spec = { name: 'Opening', version: 1, signals: ['ema_bull'], stop_loss_percent: 1, take_profit_percent: 2, candle_replay: true }

describe('strategy workspace', () => {
  it('builds a replay with candles and no JSON editing', async () => {
    const wrapper = mount(StrategyImport)
    await field(wrapper, 'Strategy name').setValue('Opening')
    await pick(wrapper, 'EMA', 'ema_bull')
    await pick(wrapper, 'Exit rule', 'paired')
    await field(wrapper, 'Check cached').setValue(true)
    await button(wrapper, 'Run strategy')
    expect(wrapper.emitted('apply')[0][0]).toEqual(spec)
  })

  it('requires review before applying an AI draft or saving it privately', async () => {
    api.post.mockResolvedValueOnce({ data: { rules: spec } }).mockResolvedValueOnce({ data: {} })
    serve([{ id: 'one', rules: spec, shared: false }])
    const wrapper = mount(StrategyImport)
    await button(wrapper, 'AI draft')
    await wrapper.get('textarea[maxlength]').setValue('My rules')
    await button(wrapper, 'Send description to AI')
    await flushPromises()
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(field(wrapper, 'Strategy name').element.value).toBe('Opening')
    await button(wrapper, 'Save private copy')
    await flushPromises()
    expect(api.post).toHaveBeenLastCalledWith('/behavioral-analytics/strategies', { rules: spec })
    await button(wrapper, 'Review rules')
    await button(wrapper, 'Run strategy')
    expect(wrapper.emitted('apply')[0][0]).toEqual(spec)
  })

  const finished = fields => ({ run_id: 'r1', status: 'done', input: 'My rules', response_status: 200, response_body: { rules: spec }, ...fields })

  it('opens on a draft that finished while the user was away, and keeps it until it is used', async () => {
    task = finished()
    const wrapper = mount(StrategyImport)
    await flushPromises()
    expect(wrapper.get('details').element.open).toBe(true)
    expect(field(wrapper, 'Strategy name').element.value).toBe('Opening')
    await button(wrapper, 'AI draft')
    expect(wrapper.get('textarea[maxlength]').element.value).toBe('My rules')
    expect(api.delete).not.toHaveBeenCalled()
    await button(wrapper, 'Builder')
    await button(wrapper, 'Run strategy')
    expect(wrapper.emitted('apply')[0][0]).toEqual(spec)
    expect(api.delete).toHaveBeenCalledWith('/background-tasks/r1')
  })

  it('shows a draft still being written, with the text it is based on', async () => {
    task = finished({ status: 'running', response_body: null })
    const wrapper = mount(StrategyImport)
    await flushPromises()
    expect(wrapper.get('details').element.open).toBe(true)
    expect(wrapper.get('textarea[maxlength]').element.value).toBe('My rules')
    expect(wrapper.text()).toContain('Drafting…')
    wrapper.unmount()
  })

  it('gives the description back when the draft failed while away', async () => {
    task = finished({ status: 'failed', response_status: 402, response_body: { error: 'Insufficient AI credits.' } })
    const wrapper = mount(StrategyImport)
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Insufficient AI credits.')
    expect(wrapper.get('textarea[maxlength]').element.value).toBe('My rules')
  })

  it('stays closed when there is no draft', async () => {
    const wrapper = mount(StrategyImport)
    await flushPromises()
    expect(wrapper.get('details').element.open).toBe(false)
  })

  it('rejects contradictory signal groups', () => {
    expect(() => parseStrategy(JSON.stringify({ ...spec, signals: ['ema_bull','ema_bear'] }))).toThrow()
  })
})
