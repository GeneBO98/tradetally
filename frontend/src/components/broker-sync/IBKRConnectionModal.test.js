import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import IBKRConnectionModal from './IBKRConnectionModal.vue'

const stubs = { BaseDatePicker: true, BaseTimePicker: true, IBKRConfirmationInterval: true }

describe('IBKRConnectionModal setup steps', () => {
  it('leads with the ten required steps and keeps same-day fills optional and collapsed', () => {
    const wrapper = mount(IBKRConnectionModal, { global: { stubs } })

    expect(wrapper.text()).toContain('Required setup (steps 1–10)')
    const optional = wrapper.get('[data-testid="ibkr-optional-steps"]')
    expect(optional.element.open).toBe(false)
    expect(optional.get('summary').text()).toBe('Optional: same-day fills (steps 11–12)')
    expect(optional.get('ol').attributes('start')).toBe('11')
    expect(optional.findAll('li')).toHaveLength(2)

    // All the setup links are still there.
    const hrefs = wrapper.findAll('a').map(link => link.attributes('href'))
    expect(hrefs).toEqual(expect.arrayContaining([
      'https://www.interactivebrokers.com/sso/Login',
      'https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service/generate-the-report',
      'https://www.ibkrguides.com/clientportal/performanceandstatements/tradeflex.htm'
    ]))
  })

  it('opens the optional steps when reconnecting a connection that already uses them', () => {
    const wrapper = mount(IBKRConnectionModal, {
      props: { reconnecting: { ibkrFlexQueryId: '123', ibkr_trade_confirmation_query_id: '456' } },
      global: { stubs }
    })

    expect(wrapper.get('[data-testid="ibkr-optional-steps"]').element.open).toBe(true)
  })
})
