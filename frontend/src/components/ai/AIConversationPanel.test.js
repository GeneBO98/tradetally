import { shallowMount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ credits: null }))

vi.mock('@/stores/trades', () => ({ useTradesStore: () => ({ filters: {} }) }))
vi.mock('@/services/api', () => ({
  default: {
    get: vi.fn(async () => ({
      data: { credits: mocks.credits, costs: { new_session: 10, followup: 2, chat_message: 2 } }
    }))
  }
}))

import AIConversationPanel from './AIConversationPanel.vue'

describe('AI trade analysis screenshot note', () => {
  beforeEach(() => setActivePinia(createPinia()))

  async function mountPanel() {
    const wrapper = shallowMount(AIConversationPanel, { props: { tradeId: 'trade-1' } })
    await flushPromises()
    return wrapper
  }

  it('keeps provider details out of the note for managed TradeTally AI', async () => {
    mocks.credits = { allocated: 200, used: 0, remaining: 200, unlimited: false, own_provider: false }
    const wrapper = await mountPanel()
    const note = wrapper.get('[data-screenshot-note]').text()
    expect(note).toBe('Up to five recent screenshots attached to this trade are included in the analysis.')
    expect(note).not.toContain('Ollama')
    expect(note).not.toContain('configured AI provider')
  })

  it.each([
    ['self-hosted', { allocated: null, remaining: null, unlimited: true }],
    ['own provider key', { allocated: 1000, remaining: 1000, unlimited: true, own_provider: true }]
  ])('explains provider support when the user configured the provider (%s)', async (_label, credits) => {
    mocks.credits = credits
    const wrapper = await mountPanel()
    expect(wrapper.get('[data-screenshot-note]').text()).toContain('configured AI provider')
  })
})
