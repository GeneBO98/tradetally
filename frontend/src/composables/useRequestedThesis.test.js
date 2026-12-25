import { effectScope, nextTick, reactive, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const nav = vi.hoisted(() => ({ route: null, replace: null }))
vi.mock('vue-router', () => ({ useRoute: () => nav.route, useRouter: () => ({ replace: nav.replace }) }))

import { useRequestedThesis } from './useRequestedThesis'

const stock = { symbol: 'INTC' }
const contracts = { symbol: 'INTC', hasOwnQuote: false }
const use = (positions, ready = ref(true)) => effectScope().run(() => useRequestedThesis(ref(positions), ready))

beforeEach(() => {
  nav.route = reactive({ query: { tab: 'holdings', thesis: 'INTC' } })
  nav.replace = vi.fn(({ query }) => { nav.route.query = query })
})

describe('opening a reason from a notification', () => {
  it('matches the stock or the contracts, and forgets the link when closed', () => {
    const { isRequested, clearRequest } = use([stock, contracts])
    expect([stock, contracts].map(isRequested)).toEqual([true, false])
    nav.route.query = { tab: 'holdings', thesis: 'INTC', contracts: 'true' }
    expect([stock, contracts].map(isRequested)).toEqual([false, true])
    clearRequest()
    expect(nav.route.query).toEqual({ tab: 'holdings' })
  })

  it('drops the link when the position is not listed, but only once loaded', async () => {
    const ready = ref(false)
    use([{ symbol: 'KO' }], ready)
    await nextTick()
    expect(nav.replace).not.toHaveBeenCalled()
    ready.value = true
    await nextTick()
    expect(nav.route.query).toEqual({ tab: 'holdings' })
  })
})
