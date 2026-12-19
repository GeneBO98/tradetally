import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { reactive, ref } from 'vue'

const authState = ref({ user: null })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState.value }))

const aiStore = reactive({
  credits: { allocated: null, used: 0, remaining: null, unlimited: false },
  creditCosts: { new_session: 10, followup: 2, chat_message: 2 },
  recentSessions: [],
  messages: [],
  currentSession: null,
  pendingMemoryNote: null,
  savingMemoryNote: false,
  error: null,
  generating: false,
  loading: false,
  followupsRemaining: 0,
  followupCost: 2,
  canAskFollowup: true,
  canSendFollowup: true,
  canStartChat: true,
  reset: vi.fn(),
  clearError: vi.fn(),
  fetchCredits: vi.fn(),
  fetchRecentSessions: vi.fn(async () => []),
  loadSession: vi.fn(),
  createChatSession: vi.fn(),
  sendFollowup: vi.fn(),
  deleteSession: vi.fn(),
  saveMemoryNote: vi.fn(),
  dismissMemoryNote: vi.fn()
})
vi.mock('@/stores/ai', () => ({ useAIStore: () => aiStore }))

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/composables/useNotification', () => ({
  useNotification: () => ({ showError: vi.fn(), showSuccess: vi.fn(), showDangerConfirmation: vi.fn() })
}))
vi.mock('@/composables/useGlobalAccountFilter', () => ({
  useGlobalAccountFilter: () => ({ selectedAccountLabel: ref('All accounts'), isFiltered: ref(false) })
}))

import AIChatView from './AIChatView.vue'

function mountView() {
  return mount(AIChatView, {
    global: {
      stubs: {
        ProUpgradePrompt: { template: '<div data-test="pro-prompt" />' },
        CreditBadge: { template: '<div data-test="credit-badge" />' },
        AIReportRenderer: true,
        RouterLink: { template: '<a><slot /></a>' }
      }
    }
  })
}

describe('AIChatView access', () => {
  beforeEach(() => {
    aiStore.fetchCredits.mockReset()
    aiStore.fetchRecentSessions.mockClear()
  })

  it('lets a free user with monthly credits use the chat', async () => {
    authState.value = { user: { id: 'u1', tier: 'free', role: 'user', billingEnabled: true } }
    aiStore.fetchCredits.mockImplementation(async () => {
      aiStore.credits = { allocated: 200, used: 0, remaining: 200, unlimited: false, tier_restricted: false }
    })

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.find('[data-test="pro-prompt"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('New chat')
    expect(wrapper.find('[data-test="credit-badge"]').exists()).toBe(true)
  })

  it('shows the Pro prompt only when the tier gets no AI credits', async () => {
    authState.value = { user: { id: 'u1', tier: 'free', role: 'user', billingEnabled: true } }
    aiStore.fetchCredits.mockImplementation(async () => {
      aiStore.credits = { allocated: 0, used: 0, remaining: 0, unlimited: false, tier_restricted: true }
    })

    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.find('[data-test="pro-prompt"]').exists()).toBe(true)
  })
})
