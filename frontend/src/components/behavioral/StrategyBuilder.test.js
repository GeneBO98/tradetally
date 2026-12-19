import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import StrategyImport from './StrategyImport.vue'
import { parseStrategy } from './strategyImport'
import BaseSelect from '@/components/common/BaseSelect.vue'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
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
    api.get.mockResolvedValueOnce({ data: { strategies: [{ id: 'one', rules: spec, shared: false }] } })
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

  it('rejects contradictory signal groups', () => {
    expect(() => parseStrategy(JSON.stringify({ ...spec, signals: ['ema_bull','ema_bear'] }))).toThrow()
  })
})
