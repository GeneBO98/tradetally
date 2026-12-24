import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import TradeImportWarningBadge from './TradeImportWarningBadge.vue'

describe('TradeImportWarningBadge', () => {
  it('renders nothing when the trade has no import warnings', () => {
    const wrapper = mount(TradeImportWarningBadge, { props: { trade: { import_warnings: null } } })
    expect(wrapper.find('span').exists()).toBe(false)
  })

  it('shows a badge whose hover text explains each warning and its verdict', () => {
    const wrapper = mount(TradeImportWarningBadge, {
      props: {
        trade: {
          import_warnings: [
            { code: 'position_repaired', message: 'Split from a fill that reversed the MRVL position', verdict: 'safe_to_ignore' },
          ],
        },
      },
    })
    const badge = wrapper.find('span')
    expect(badge.text()).toContain('Import')
    expect(badge.attributes('title')).toBe('Split from a fill that reversed the MRVL position (Safe to ignore)')
  })

  it('accepts warnings serialized as a JSON string', () => {
    const wrapper = mount(TradeImportWarningBadge, {
      props: { trade: { import_warnings: JSON.stringify([{ code: 'x', message: 'Check quantity', verdict: 'review' }]) } },
    })
    expect(wrapper.find('span').attributes('title')).toBe('Check quantity (Worth checking)')
  })

  it.each(['expired_in_the_money', 'profit_unclear'])('asks for a check when a stored trade needs the owner (%s)', (code) => {
    const wrapper = mount(TradeImportWarningBadge, {
      props: { trade: { import_warnings: [{ code, message: 'Check the exit', verdict: 'review' }] } },
    })
    expect(wrapper.text()).toBe('Check')
    expect(wrapper.attributes('title')).toContain('Check the exit')
  })
})
