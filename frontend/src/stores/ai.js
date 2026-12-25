import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import api from '@/services/api'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'

// Quick at first, then slower: local models can take many minutes, and the API
// limits how often one browser may ask.
export const pollDelay = attempt => Math.min(3000 * 1.3 ** attempt, 15000)
// How long to keep trying when the server cannot be reached at all. Work the
// server reports as running is waited for as long as it takes.
const REQUEST_CONTACT_TIMEOUT_MS = 10 * 60 * 1000
// The request may never have arrived if the connection dropped while sending.
const REQUEST_MAX_MISSES = 5

function createRequestId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  return `ai_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isRecoverableGatewayError(err) {
  if (err.response?.data?.code === 'AI_UNAVAILABLE') return false
  const status = err.response?.status
  return !err.response || [408, 499, 502, 503, 504, 520, 521, 522, 523, 524].includes(status) ||
    ['ECONNABORTED', 'ERR_NETWORK', 'ETIMEDOUT'].includes(err.code)
}

function analysisErrorMessage(err) {
  if (err.isRequestOutcome) return err.message
  const status = err.response?.status
  if ([400, 401, 402, 403, 404, 409, 410, 429].includes(status)) {
    return err.response?.data?.message || 'Unable to complete this AI request. Please try again.'
  }
  return 'AI analysis is temporarily unavailable. Please try again shortly.'
}

function requestOutcomeError(message) {
  return Object.assign(new Error(message), { isRequestOutcome: true })
}

function newConversation({ open = false } = {}) {
  return reactive({
    session: null,
    messages: [],
    loading: false,
    generating: false,
    error: null,
    draft: '',
    // Memory note the assistant proposed from the last message; saved only on confirm.
    pendingMemoryNote: null,
    // Request whose outcome is here but has not been on screen yet.
    unseen: null,
    // Whether the panel showing this conversation was left open.
    open,
    // Replaced by another conversation: stop following its request.
    abandoned: false
  })
}

function isBlank(conversation) {
  return !conversation.session && !conversation.messages.length && !conversation.error &&
    !conversation.loading && !conversation.generating
}

/**
 * AI Store
 *
 * Each place that shows AI has its own conversation: 'chat' for the AI Chat
 * page, 'performance' for the Analytics panel and 'trade:<id>' for each trade.
 * They outlive the page, and an answer always lands in the conversation that
 * asked for it. The server also records running work (/ai/requests), which is
 * what brings it back after a reload or on another device.
 */
export const useAIStore = defineStore('ai', () => {
  const places = reactive({ chat: newConversation() })
  const place = ref('chat')
  const visible = ref(false)
  const conversation = computed(() => places[place.value])

  const currentSession = computed(() => conversation.value.session)
  const messages = computed(() => conversation.value.messages)
  const loading = computed(() => conversation.value.loading)
  const generating = computed(() => conversation.value.generating)
  const error = computed(() => conversation.value.error)
  const pendingMemoryNote = computed(() => conversation.value.pendingMemoryNote)
  const draft = computed({
    get: () => conversation.value.draft,
    set: value => { conversation.value.draft = value }
  })
  const savingMemoryNote = ref(false)

  // Work still running, and outcomes not seen yet, across all places.
  const requests = ref([])

  // Credit state
  const credits = ref({
    allocated: null,
    used: 0,
    remaining: null,
    period_end: null,
    unlimited: false
  })

  const creditCosts = ref({
    new_session: 10,
    followup: 2,
    chat_message: 2
  })

  // Recent sessions
  const recentSessions = ref([])

  // Computed properties
  // Any loaded session can be continued: the backend reopens closed or
  // expired sessions on the next message.
  const hasActiveSession = computed(() => {
    return !!currentSession.value
  })

  const isChatSession = computed(() => {
    return currentSession.value?.trade_summary?.analysis_type === 'chat'
  })

  const canAskFollowup = computed(() => {
    if (!currentSession.value) return false
    return currentSession.value.followup_count < currentSession.value.max_followups
  })

  const followupsRemaining = computed(() => {
    if (!currentSession.value) return 0
    return Math.max(0, currentSession.value.max_followups - currentSession.value.followup_count)
  })

  const hasCredits = computed(() => {
    if (credits.value.unlimited) return true
    return credits.value.remaining > 0
  })

  const canStartSession = computed(() => {
    if (credits.value.unlimited) return true
    return credits.value.remaining >= creditCosts.value.new_session
  })

  const followupCost = computed(() => {
    return isChatSession.value
      ? (creditCosts.value.chat_message ?? creditCosts.value.followup)
      : creditCosts.value.followup
  })

  const canStartChat = computed(() => {
    if (credits.value.unlimited) return true
    return credits.value.remaining >= (creditCosts.value.chat_message ?? creditCosts.value.followup)
  })

  const canSendFollowup = computed(() => {
    if (!canAskFollowup.value) return false
    if (credits.value.unlimited) return true
    return credits.value.remaining >= followupCost.value
  })

  /**
   * Fetch user's credit balance
   */
  async function fetchCredits() {
    try {
      const response = await api.get('/ai/credits')
      credits.value = response.data.credits
      creditCosts.value = response.data.costs
      return response.data
    } catch (err) {
      console.error('[AI_STORE] Error fetching credits:', err)
      throw err
    }
  }

  function applyCredits(data) {
    if (data.credits_remaining === undefined || data.credits_remaining === null) return
    credits.value.remaining = data.credits_remaining
    credits.value.used = credits.value.allocated - data.credits_remaining
  }

  /** Show the conversation belonging to a place, keeping what is already there. */
  function enter(name) {
    if (!places[name]) places[name] = newConversation()
    place.value = name
  }

  /** The current conversation is on screen, so its outcome counts as seen. */
  function show(name) {
    enter(name)
    visible.value = true
    markSeen()
  }

  // The next page can be set up before the previous one is torn down.
  function leave(name) {
    if (place.value === name) visible.value = false
  }

  function setPanelOpen(open) {
    conversation.value.open = open
  }

  function markSeen() {
    const request_id = conversation.value.unseen
    if (!visible.value || !request_id) return
    conversation.value.unseen = null
    requests.value = requests.value.filter(request => request.request_id !== request_id)
    api.delete(`/ai/requests/${request_id}`).catch(err => {
      console.warn('[AI_STORE] Could not mark the AI request as seen:', err.message)
    })
  }

  function settle(target, request_id) {
    target.unseen = request_id
    if (target === conversation.value) markSeen()
  }

  function replaceConversation() {
    const previous = conversation.value
    previous.abandoned = true
    places[place.value] = newConversation({ open: previous.open })
    return conversation.value
  }

  async function fetchRequests() {
    const response = await api.get('/ai/requests')
    requests.value = response.data.requests || []
    return requests.value
  }

  async function loadInto(target, sessionId) {
    const response = await api.get(`/ai/sessions/${sessionId}`)
    const session = response.data.session
    target.session = {
      id: session.id,
      status: session.status,
      followup_count: session.followup_count,
      max_followups: session.max_followups,
      trade_summary: session.trade_summary,
      ai_metadata: session.ai_metadata || session.trade_summary?.ai_metadata || null,
      expires_at: session.expires_at,
      created_at: session.created_at
    }
    target.messages = session.messages || []
    return session
  }

  /** Load a finished answer, with the extras that are not stored as messages. */
  async function loadAnswer(target, request) {
    const session = await loadInto(target, request.session_id)
    const answer = target.messages.at(-1)
    if (answer?.role === 'assistant' && request.result?.trade_query) answer.trade_query = request.result.trade_query
    target.pendingMemoryNote = request.result?.suggested_memory_note || null
    return session
  }

  function fail(target, message, question) {
    target.error = message
    target.messages = target.messages.filter(item => !item.pending)
    if (question && !target.draft) target.draft = question
  }

  /**
   * Wait for work whose original connection is gone. Resolves with the loaded
   * session, or null when the conversation was replaced meanwhile.
   */
  async function waitForRequest(target, request_id) {
    let attempt = 0
    let misses = 0
    let lastContact = Date.now()

    while (!target.abandoned) {
      try {
        const { request } = (await api.get(`/ai/requests/${request_id}`)).data
        misses = 0
        lastContact = Date.now()
        if (request.status === 'failed') throw requestOutcomeError(request.error)
        if (request.status === 'done') {
          const session = await loadAnswer(target, request)
          fetchCredits().catch(() => {})
          return session
        }
      } catch (err) {
        if (err.isRequestOutcome || [401, 403].includes(err.response?.status)) throw err
        if (err.response?.status === 404) misses += 1
        if (misses >= REQUEST_MAX_MISSES || Date.now() - lastContact > REQUEST_CONTACT_TIMEOUT_MS) {
          throw requestOutcomeError('The connection was lost before this finished. Please try again.')
        }
      }
      await delay(pollDelay(attempt++))
    }
    return null
  }

  /** Put a recorded request on screen: still running, answered or failed. */
  async function showRequest(target, request) {
    if (request.status === 'done') {
      await loadAnswer(target, request)
      settle(target, request.request_id)
      return
    }
    if (request.status === 'failed') {
      fail(target, request.error, request.message)
      settle(target, request.request_id)
      return
    }

    if (request.message) {
      target.messages.push({ role: 'user', content: request.message, created_at: request.created_at, pending: true })
    }
    target.generating = true
    target.loading = request.kind === 'analysis'
    // Not awaited: the page shows it as running and updates when it ends.
    waitForRequest(target, request.request_id)
      .catch(err => fail(target, analysisErrorMessage(err), request.message))
      .finally(() => {
        target.generating = false
        target.loading = false
        if (!target.abandoned) settle(target, request.request_id)
      })
  }

  async function openRequest(request) {
    const target = replaceConversation()
    try {
      if (request.session_id && request.status !== 'done') {
        target.loading = true
        await loadInto(target, request.session_id)
        target.loading = false
      }
      await showRequest(target, request)
    } catch (err) {
      target.loading = false
      target.error = err.response?.data?.message || 'Failed to load session'
      throw err
    }
  }

  function belongsHere(request) {
    if (place.value.startsWith('trade:')) {
      return request.session_type === 'single_trade' && `trade:${request.trade_id}` === place.value
    }
    return request.session_type === place.value
  }

  /**
   * Pick up what was left here. Uses the conversation still in memory, else the
   * newest running or unseen request for this place.
   * @returns {Promise<boolean>} whether a closed panel should reopen for it
   */
  async function resume() {
    const target = conversation.value
    if (!isBlank(target)) return target.open || target.generating || !!target.unseen

    try {
      await fetchRequests()
      // The user may have started something, or left, while this loaded.
      if (target !== conversation.value || !isBlank(target)) return false
      const request = requests.value.find(belongsHere)
      if (!request) return false
      const { draft: typed } = target
      await openRequest(request)
      if (!conversation.value.draft) conversation.value.draft = typed
      return true
    } catch (err) {
      console.warn('[AI_STORE] Could not check for unfinished AI requests:', err.message)
      return false
    }
  }

  /**
   * Send work to the server and put the outcome in `target`, also when the
   * connection ends before the work does.
   * @param {Function} onResponse - Applies a direct response to the conversation
   */
  async function runRequest(target, { url, body, question }, onResponse) {
    const request_id = createRequestId()
    target.generating = true
    target.error = null

    try {
      let data
      try {
        data = (await api.post(url, { ...body, request_id })).data
        onResponse(data)
        applyCredits(data)
      } catch (err) {
        if (!isRecoverableGatewayError(err)) throw err
        console.warn('[AI_STORE] AI connection ended before completion; waiting for the backend', {
          request_id,
          status: err.response?.status,
          code: err.code
        })
        const session = await waitForRequest(target, request_id)
        if (!session) return null
        data = {
          session_id: session.id,
          request_id,
          trade_summary: session.trade_summary,
          followup_count: session.followup_count,
          max_followups: session.max_followups,
          expires_at: session.expires_at,
          recovered: true
        }
      }
      return data
    } catch (err) {
      fail(target, analysisErrorMessage(err), question)
      throw err
    } finally {
      target.loading = false
      target.generating = false
      if (!target.abandoned) settle(target, request_id)
    }
  }

  function sessionFromResponse(data) {
    return {
      id: data.session_id,
      status: 'active',
      followup_count: 0,
      max_followups: data.max_followups,
      trade_summary: data.trade_summary,
      ai_metadata: data.ai_metadata || data.trade_summary?.ai_metadata || null,
      expires_at: data.expires_at,
      created_at: data.created_at
    }
  }

  /**
   * Create a new AI analysis session
   * @param {Object} filters - Optional filters to apply
   * @param {Object} options - Optional context options such as { tradeId }
   */
  async function createSession(filters = {}, options = {}) {
    const target = replaceConversation()
    target.loading = true

    return runRequest(target, {
      url: '/ai/sessions',
      body: { filters: resolveMonthlyFilterParams(filters), ...options }
    }, data => {
      target.session = sessionFromResponse(data)
      target.messages = [{
        role: 'assistant',
        content: data.initial_analysis,
        created_at: new Date().toISOString()
      }]
    })
  }

  // The global account filter scopes chat context; [] means all accounts.
  // Analysis follow-ups ignore it and keep the scope they were created with.
  function chatAccountScope() {
    const { selectedAccount } = useGlobalAccountFilter()
    return selectedAccount.value ? [selectedAccount.value] : []
  }

  function addReply(target, data) {
    target.messages.forEach(item => { delete item.pending })
    target.messages.push({
      role: 'assistant',
      content: data.response,
      trade_query: data.trade_query || null,
      created_at: new Date().toISOString()
    })
    target.pendingMemoryNote = data.suggested_memory_note || null
  }

  /**
   * Start a free-form chat that uses the whole journal as context
   * @param {string} message - The first message
   */
  async function createChatSession(message) {
    const target = replaceConversation()
    target.messages = [{ role: 'user', content: message, created_at: new Date().toISOString(), pending: true }]

    return runRequest(target, {
      url: '/ai/chat',
      body: { message, accounts: chatAccountScope() },
      question: message
    }, data => {
      target.session = sessionFromResponse(data)
      addReply(target, data)
    })
  }

  /**
   * Send a follow-up question
   * @param {string} message - The follow-up question
   */
  async function sendFollowup(message) {
    const target = conversation.value
    if (!target.session) {
      throw new Error('No active session')
    }

    // Add user message immediately for responsiveness
    target.messages.push({ role: 'user', content: message, created_at: new Date().toISOString(), pending: true })

    return runRequest(target, {
      url: `/ai/sessions/${target.session.id}/followup`,
      body: { message, accounts: chatAccountScope() },
      question: message
    }, data => {
      addReply(target, data)
      target.session.status = 'active'
      target.session.followup_count = data.followup_count
      if (data.max_followups) target.session.max_followups = data.max_followups
      if (data.image_context) target.session.image_context = data.image_context
    })
  }

  /**
   * Persist the memory note the assistant proposed. Every later AI prompt
   * (chat, analysis, insights) carries it via the trader dossier.
   */
  async function saveMemoryNote(note = pendingMemoryNote.value) {
    if (!note) return null
    const target = conversation.value
    savingMemoryNote.value = true
    try {
      const response = await api.post('/ai/memory-notes', { note })
      target.pendingMemoryNote = null
      return response.data
    } finally {
      savingMemoryNote.value = false
    }
  }

  function dismissMemoryNote() {
    conversation.value.pendingMemoryNote = null
  }

  /**
   * Load an existing session, including a question it is still answering
   * @param {string} sessionId - Session ID to load
   */
  async function loadSession(sessionId) {
    const target = replaceConversation()
    target.loading = true

    try {
      const [session] = await Promise.all([
        loadInto(target, sessionId),
        fetchRequests().catch(err => {
          console.warn('[AI_STORE] Could not check for unfinished AI requests:', err.message)
        })
      ])
      target.loading = false
      const request = requests.value.find(item => item.session_id === sessionId)
      if (request) await showRequest(target, request)
      return session
    } catch (err) {
      target.error = err.response?.data?.message || 'Failed to load session'
      throw err
    } finally {
      if (!target.generating) target.loading = false
    }
  }

  /**
   * Fetch user's recent sessions
   */
  async function fetchRecentSessions(limit = 10, type = null) {
    try {
      const params = { limit }
      if (type) params.type = type
      const response = await api.get('/ai/sessions', { params })
      recentSessions.value = response.data.sessions
      return response.data.sessions
    } catch (err) {
      console.error('[AI_STORE] Error fetching recent sessions:', err)
      throw err
    }
  }

  /**
   * Permanently delete a session and its messages
   * @param {string} sessionId - Session ID to delete
   */
  async function deleteSession(sessionId) {
    await api.delete(`/ai/sessions/${sessionId}`)
    recentSessions.value = recentSessions.value.filter(session => session.id !== sessionId)
    if (currentSession.value?.id === sessionId) {
      reset()
    }
  }

  /**
   * Close current session
   */
  async function closeSession() {
    const { session } = conversation.value
    if (!session) return

    try {
      await api.post(`/ai/sessions/${session.id}/close`)
      session.status = 'closed'
    } catch (err) {
      console.error('[AI_STORE] Error closing session:', err)
      // Don't throw - session might already be closed
    }
  }

  /** Start fresh in this place. Work already sent keeps running on the server. */
  function reset() {
    replaceConversation()
  }

  /** Forget everything, so the next account on this browser sees none of it. */
  function clearAll() {
    for (const name of Object.keys(places)) {
      places[name].abandoned = true
      if (name !== 'chat') delete places[name]
    }
    places.chat = newConversation()
    place.value = 'chat'
    visible.value = false
    requests.value = []
    recentSessions.value = []
    credits.value = { allocated: null, used: 0, remaining: null, period_end: null, unlimited: false }
  }

  /**
   * Clear error state
   */
  function clearError() {
    conversation.value.error = null
  }

  return {
    pendingMemoryNote,
    savingMemoryNote,
    saveMemoryNote,
    dismissMemoryNote,
    // State
    currentSession,
    messages,
    loading,
    generating,
    error,
    credits,
    creditCosts,
    recentSessions,
    requests,
    draft,

    // Computed
    hasActiveSession,
    isChatSession,
    canAskFollowup,
    followupsRemaining,
    hasCredits,
    canStartSession,
    canStartChat,
    canSendFollowup,
    followupCost,

    // Actions
    enter,
    show,
    leave,
    setPanelOpen,
    resume,
    fetchRequests,
    openRequest,
    clearAll,
    fetchCredits,
    createSession,
    createChatSession,
    sendFollowup,
    loadSession,
    fetchRecentSessions,
    deleteSession,
    closeSession,
    reset,
    clearError
  }
})
