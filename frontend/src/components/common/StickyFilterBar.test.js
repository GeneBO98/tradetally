import { mount } from '@vue/test-utils'
import { nextTick, ref, computed } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const selectedAccount = ref('')
vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({
    selectedAccount,
    selectedAccountLabel: computed(() => (selectedAccount.value ? 'Main account' : 'All Accounts'))
  })
}))

import StickyFilterBar from './StickyFilterBar.vue'

// Captures the observer callback so tests can simulate scrolling past the anchor
let observerCallback = null
class FakeObserver {
  constructor(callback) { observerCallback = callback }
  observe() {}
  disconnect() {}
}

function scrollPastAnchor(past) {
  observerCallback([{ isIntersecting: !past, boundingClientRect: { top: past ? -200 : 100 } }])
}

const chipLabels = (wrapper) => wrapper.findAll('[data-testid="sticky-filter-bar"] .rounded-full')
  .map((chip) => chip.text())

describe('StickyFilterBar', () => {
  let anchor

  beforeEach(() => {
    selectedAccount.value = ''
    observerCallback = null
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    anchor = document.createElement('div')
    document.body.appendChild(anchor)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    anchor.remove()
    document.body.innerHTML = ''
    document.body.style.overflow = ''
  })

  it('stays hidden until the anchor scrolls above the viewport', async () => {
    const wrapper = mount(StickyFilterBar, { props: { anchor, filters: {} } })
    const bar = wrapper.get('[data-testid="sticky-filter-bar"]')
    const shown = () => bar.element.style.display !== 'none'
    expect(shown()).toBe(false)

    scrollPastAnchor(true)
    await nextTick()
    expect(shown()).toBe(true)
    expect(bar.text()).toContain('All trades')

    scrollPastAnchor(false)
    await nextTick()
    expect(shown()).toBe(false)
  })

  it('summarizes filters, extra chips and the global account', async () => {
    selectedAccount.value = 'U123'
    const wrapper = mount(StickyFilterBar, {
      props: {
        anchor,
        filters: { symbol: 'aapl', accounts: [], startDate: '2026-12-01' },
        extraChips: ['Last 7 Days', ''],
        includeDates: false
      }
    })
    scrollPastAnchor(true)
    await nextTick()
    // Badge counts the chips; filter chips follow the page's extra chips
    expect(chipLabels(wrapper)).toEqual(['Last 7 Days', 'Account: Main account', 'Symbol: AAPL', '3'])
  })

  it('emits open when the page owns the filter modal', async () => {
    const wrapper = mount(StickyFilterBar, { props: { anchor } })
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('open')).toHaveLength(1)
    expect(wrapper.emitted('update:overlayOpen')).toBeUndefined()
  })

  it('opens the shared filter dialog from the floating bar and closes on Escape', async () => {
    const wrapper = mount(StickyFilterBar, {
      props: { anchor, overlay: true, overlayOpen: false },
      slots: { default: '<input aria-label="Symbol">' },
      attachTo: document.body
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    scrollPastAnchor(true)
    await nextTick()

    await wrapper.get('[data-testid="sticky-filter-bar"] button').trigger('click')
    expect(wrapper.emitted('update:overlayOpen')).toEqual([[true]])

    await wrapper.setProps({ overlayOpen: true })
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.querySelector('[role="dialog"] input[aria-label="Symbol"]')).not.toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('update:overlayOpen').at(-1)).toEqual([false])

    await wrapper.setProps({ overlayOpen: false })
    expect(document.body.style.overflow).toBe('')
    wrapper.unmount()
  })
})
