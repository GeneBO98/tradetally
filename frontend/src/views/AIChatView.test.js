import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { reactive, ref } from 'vue'

const authState = ref({ user: null })
vi.mock('@/stores/auth', () => ({ useAuthStore: () => authState.value }))

const aiStore = reactive({
  credits: { allocated: null, used: 0, remaining: null, unlimited: false },
  creditCosts: { new_session: 10, followup: 2, chat_message: 2 },
  recentSessions: [],
  requests: [],
  draft: '',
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
  enter: vi.fn(),
  show: vi.fn(),
  leave: vi.fn(),
  resume: vi.fn(async () => false),
  openRequest: vi.fn(),
  fetchRequests: vi.fn(async () => []),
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
vi.mock('@/stores/ai', () => ({ useAIStore: () => aiStore, pollDelay: () => 3000 }))

const route = { query: {} }
const router = { push: vi.fn(), replace: vi.fn() }
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => router }))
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

describe('AIChatView coming back', () => {
  beforeEach(() => {
    authState.value = { user: { id: 'u1', tier: 'pro', role: 'user', billingEnabled: true } }
    aiStore.fetchCredits.mockReset()
    Object.assign(aiStore, { requests: [], currentSession: null, generating: false })
    for (const mock of [aiStore.reset, aiStore.resume, aiStore.loadSession, aiStore.leave, router.replace]) mock.mockClear()
    route.query = {}
  })

  it('picks up the last conversation instead of clearing it, on leaving and on return', async () => {
    const wrapper = mountView()
    await flushPromises()
    expect(aiStore.resume).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    expect(aiStore.leave).toHaveBeenCalledWith('chat')
    expect(aiStore.reset).not.toHaveBeenCalled()
  })

  it('opens the linked conversation, but keeps one already on screen', async () => {
    route.query = { session: 'chat-1' }
    mountView().unmount()
    await flushPromises()
    expect(aiStore.loadSession).toHaveBeenCalledWith('chat-1')

    aiStore.loadSession.mockClear()
    aiStore.currentSession = { id: 'chat-1', trade_summary: {} }
    const wrapper = mountView()
    await flushPromises()
    expect(aiStore.loadSession).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('lists a question that is still being answered and opens it', async () => {
    const running = { request_id: 'r1', kind: 'chat', session_type: 'chat', status: 'running', message: 'How am I doing?', session_id: null }
    aiStore.requests = [running]
    const wrapper = mountView()
    await flushPromises()
    const row = wrapper.findAll('li button').find(button => button.text().includes('How am I doing?'))
    expect(row.text()).toContain('Working...')
    await row.trigger('click')
    expect(aiStore.openRequest).toHaveBeenCalledWith(running)
    wrapper.unmount()
  })
})
