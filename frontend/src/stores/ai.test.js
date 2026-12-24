import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { api } = vi.hoisted(() => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@/services/api', () => ({
  default: api
}))

async function loadStore() {
  vi.resetModules()
  const { useAIStore } = await import('./ai')
  return useAIStore()
}

const SESSION = {
  id: 'session-1', status: 'active', followup_count: 0, max_followups: 5, trade_summary: { trade_count: 4 }, messages: []
}
const CREDITS = {
  credits: { allocated: null, used: 0, remaining: null, unlimited: true }, costs: { new_session: 10, followup: 2 }
}

/** A server with the given request records and sessions. */
function serve({ requests = [], sessions = {}, onPoll } = {}) {
  api.get.mockImplementation(async url => {
    if (url === '/ai/credits') return { data: CREDITS }
    if (url === '/ai/requests') return { data: { requests } }
    if (url.startsWith('/ai/requests/')) {
      const request = onPoll ? onPoll(url.split('/').pop()) : requests.find(item => url.endsWith(item.request_id))
      if (request) return { data: { request } }
      throw { response: { status: 404 } }
    }
    const session = sessions[url.replace('/ai/sessions/', '')]
    if (session) return { data: { session: { ...SESSION, ...session } } }
    throw new Error(`Unexpected URL: ${url}`)
  })
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const settled = () => new Promise(resolve => setTimeout(resolve))

describe('AI store session recovery', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.get.mockReset()
    api.post.mockReset()
    api.delete.mockReset().mockResolvedValue({ data: {} })
  })

  it('recovers a completed session after a gateway timeout', async () => {
    api.post.mockRejectedValue({ response: { status: 504 } })
    serve({
      onPoll: request_id => ({ request_id, status: 'done', session_id: 'session-1' }),
      sessions: { 'session-1': { messages: [{ role: 'assistant', content: 'Recovered analysis' }] } }
    })

    const store = await loadStore()
    const result = await store.createSession({ symbol: 'AAPL' })

    expect(result).toMatchObject({ session_id: 'session-1', recovered: true })
    expect(store.currentSession.id).toBe('session-1')
    expect(store.messages).toEqual([{ role: 'assistant', content: 'Recovered analysis' }])
    expect(store.error).toBeNull()
  })

  it('does not hide application errors behind recovery polling', async () => {
    api.post.mockRejectedValue({
      response: { status: 500, data: { message: 'Ollama model is not available' } }
    })

    const store = await loadStore()

    await expect(store.createSession()).rejects.toMatchObject({ response: { status: 500 } })
    expect(api.get).not.toHaveBeenCalled()
    expect(store.error).toBe('AI analysis is temporarily unavailable. Please try again shortly.')
  })

  it('shows a confirmed AI failure immediately without recovery polling', async () => {
    api.post.mockRejectedValue({
      response: { status: 503, data: { code: 'AI_UNAVAILABLE', message: 'Gemini API key not configured' } }
    })
    const store = await loadStore()
    await expect(store.createSession()).rejects.toMatchObject({ response: { status: 503 } })
    expect(api.get).not.toHaveBeenCalled()
    expect(store.error).toBe('AI analysis is temporarily unavailable. Please try again shortly.')
    expect(store.generating).toBe(false)
  })

  it('removes a failed follow-up and hides provider details without polling', async () => {
    api.post.mockResolvedValueOnce({ data: {
      session_id: 'session-1', initial_analysis: 'Initial analysis', max_followups: 5
    } })
    const store = await loadStore()
    await store.createSession()
    api.post.mockRejectedValueOnce({ response: {
      status: 503, data: { code: 'AI_UNAVAILABLE', message: 'Gemini API key not configured' }
    } })
    await expect(store.sendFollowup('Review my entries')).rejects.toMatchObject({ response: { status: 503 } })
    expect(api.get).not.toHaveBeenCalled()
    expect(store.messages).toHaveLength(1)
    expect(store.error).toBe('AI analysis is temporarily unavailable. Please try again shortly.')
    expect(store.generating).toBe(false)
  })

  it('recovers a completed follow-up after a gateway timeout, with its extras', async () => {
    api.post.mockResolvedValueOnce({ data: { session_id: 'session-1', initial_analysis: 'Initial analysis', max_followups: 5 } })
    const store = await loadStore()
    await store.createSession()

    api.post.mockRejectedValueOnce({ response: { status: 524 } })
    serve({
      onPoll: request_id => ({
        request_id, status: 'done', session_id: 'session-1',
        result: { trade_query: { trade_count: 3 }, suggested_memory_note: 'Trades mornings only' }
      }),
      sessions: { 'session-1': { followup_count: 1, messages: [
        { role: 'assistant', content: 'Initial analysis' },
        { role: 'user', content: 'What should I improve?' },
        { role: 'assistant', content: 'Recovered follow-up' }
      ] } }
    })
    await store.sendFollowup('What should I improve?')

    expect(store.currentSession.followup_count).toBe(1)
    expect(store.messages.at(-1)).toMatchObject({ content: 'Recovered follow-up', trade_query: { trade_count: 3 } })
    expect(store.pendingMemoryNote).toBe('Trades mornings only')
    expect(store.error).toBeNull()
  })

  it('shows why the server gave up and puts the question back', async () => {
    api.post.mockRejectedValue({ code: 'ECONNABORTED' })
    serve({ onPoll: request_id => ({ request_id, status: 'failed', error: 'Insufficient credits to start AI chat' }) })
    const store = await loadStore()
    await expect(store.createChatSession('How am I doing?')).rejects.toThrow()
    expect(store.error).toBe('Insufficient credits to start AI chat')
    expect(store.draft).toBe('How am I doing?')
    expect(store.messages).toEqual([])
  })

  it('starts a chat with the user message shown and charges the chat cost for follow-ups', async () => {
    api.post.mockResolvedValueOnce({ data: {
      session_id: 'chat-1',
      response: 'Your NOW position is down 5%.',
      trade_summary: { analysis_type: 'chat', title: 'NOW outlook' },
      max_followups: 50,
      credits_remaining: 90
    } })

    const store = await loadStore()
    store.credits = { allocated: 100, used: 0, remaining: 100, unlimited: false }
    store.creditCosts = { new_session: 10, followup: 2, chat_message: 3 }
    await store.createChatSession('NOW outlook?')

    expect(api.post).toHaveBeenCalledWith('/ai/chat', expect.objectContaining({ message: 'NOW outlook?' }))
    expect(store.messages.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(store.isChatSession).toBe(true)
    expect(store.followupCost).toBe(3)
    expect(store.credits.remaining).toBe(90)
  })

  it('lets expired sessions accept follow-ups and deletes sessions', async () => {
    api.get.mockResolvedValueOnce({ data: { session: {
      id: 'old-1', status: 'expired', followup_count: 5, max_followups: 20,
      trade_summary: { analysis_type: 'single_trade', trade_id: 'trade-1' }, messages: []
    } } })

    const store = await loadStore()
    await store.loadSession('old-1')
    expect(store.hasActiveSession).toBe(true)
    expect(store.canAskFollowup).toBe(true)

    api.delete.mockResolvedValueOnce({ data: { success: true } })
    await store.deleteSession('old-1')
    expect(api.delete).toHaveBeenCalledWith('/ai/sessions/old-1')
    expect(store.currentSession).toBeNull()
  })
})

describe('AI conversations across pages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.get.mockReset()
    api.post.mockReset()
    api.delete.mockReset().mockResolvedValue({ data: {} })
  })

  const chatReply = { data: { session_id: 'chat-1', response: 'Up 4%.', trade_summary: { analysis_type: 'chat' }, max_followups: 50 } }

  it('keeps a question running while another page is open, and shows the answer on return', async () => {
    const reply = deferred()
    api.post.mockReturnValueOnce(reply.promise)
    const store = await loadStore()
    store.show('chat')
    const sent = store.createChatSession('How am I doing?')
    store.leave('chat')

    store.show('trade:t1')
    expect(store.generating).toBe(false)
    expect(store.messages).toEqual([])
    store.leave('trade:t1')

    store.show('chat')
    expect(store.generating).toBe(true)
    expect(store.messages.map(m => m.content)).toEqual(['How am I doing?'])
    store.leave('chat')

    store.show('trade:t1')
    reply.resolve(chatReply)
    await sent
    expect(store.messages).toEqual([])
    expect(store.currentSession).toBeNull()
    // Not seen yet, so another tab or a reload can still bring it back
    expect(api.delete).not.toHaveBeenCalled()

    store.show('chat')
    expect(store.generating).toBe(false)
    expect(store.messages.map(m => m.content)).toEqual(['How am I doing?', 'Up 4%.'])
    expect(api.delete).toHaveBeenCalledTimes(1)
  })

  it('does not put a late answer into a chat started meanwhile', async () => {
    const reply = deferred()
    api.post.mockReturnValueOnce(reply.promise)
    const store = await loadStore()
    store.show('chat')
    const sent = store.createChatSession('First question')
    store.reset()
    reply.resolve(chatReply)
    await sent
    expect(store.messages).toEqual([])
    expect(api.delete).not.toHaveBeenCalled()
  })

  it('resumes running work after a reload and finishes when the server does', async () => {
    const request = { request_id: 'r1', kind: 'chat', session_type: 'chat', status: 'running', message: 'How am I doing?' }
    const poll = deferred()
    serve({ requests: [request], sessions: { 'chat-1': { id: 'chat-1', messages: [
      { role: 'user', content: 'How am I doing?' }, { role: 'assistant', content: 'Up 4%.' }
    ] } } })
    const respond = api.get.getMockImplementation()
    api.get.mockImplementation((url, ...rest) => (url === '/ai/requests/r1' ? poll.promise : respond(url, ...rest)))

    const store = await loadStore()
    store.show('chat')
    await expect(store.resume()).resolves.toBe(true)
    expect(store.generating).toBe(true)
    expect(store.messages.map(m => m.content)).toEqual(['How am I doing?'])

    poll.resolve({ data: { request: { ...request, status: 'done', session_id: 'chat-1' } } })
    await settled()
    expect(store.generating).toBe(false)
    expect(store.currentSession.id).toBe('chat-1')
    expect(store.messages.map(m => m.content)).toEqual(['How am I doing?', 'Up 4%.'])
    expect(api.delete).toHaveBeenCalledWith('/ai/requests/r1')
  })

  it('resumes only what belongs to the page', async () => {
    serve({
      requests: [
        { request_id: 'a', kind: 'chat', session_type: 'chat', status: 'done', session_id: 'chat-1' },
        { request_id: 'b', kind: 'analysis', session_type: 'single_trade', trade_id: 't1', status: 'done', session_id: 's-t1' },
        { request_id: 'c', kind: 'analysis', session_type: 'performance', status: 'done', session_id: 's-perf' }
      ],
      sessions: { 'chat-1': { id: 'chat-1' }, 's-t1': { id: 's-t1' }, 's-perf': { id: 's-perf' } }
    })
    const store = await loadStore()
    const opened = []
    for (const place of ['chat', 'trade:t1', 'trade:t2', 'performance']) {
      store.enter(place)
      await store.resume()
      opened.push(store.currentSession?.id ?? null)
    }
    expect(opened).toEqual(['chat-1', 's-t1', null, 's-perf'])
  })

  it('shows a failure that happened while away', async () => {
    serve({ requests: [{ request_id: 'r1', kind: 'chat', session_type: 'chat', status: 'failed', message: 'Best setup?', error: 'Try again.' }] })
    const store = await loadStore()
    store.show('chat')
    await store.resume()
    expect(store.error).toBe('Try again.')
    expect(store.draft).toBe('Best setup?')
    expect(store.generating).toBe(false)
    expect(api.delete).toHaveBeenCalledWith('/ai/requests/r1')
  })

  it('opens a conversation together with the follow-up it is still answering', async () => {
    serve({
      requests: [{ request_id: 'r1', kind: 'followup', session_type: 'chat', session_id: 'chat-1', status: 'running', message: 'And NOW?' }],
      sessions: { 'chat-1': { id: 'chat-1', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] } }
    })
    const store = await loadStore()
    await store.loadSession('chat-1')
    expect(store.messages.map(m => m.content)).toEqual(['Hi', 'Hello', 'And NOW?'])
    expect(store.generating).toBe(true)
    store.clearAll()
  })

  it('reopens a panel only if it was left open', async () => {
    api.post.mockResolvedValueOnce({ data: { session_id: 's1', initial_analysis: 'Report', max_followups: 5 } })
    const store = await loadStore()
    store.show('performance')
    store.setPanelOpen(true)
    await store.createSession()
    await expect(store.resume()).resolves.toBe(true)
    store.setPanelOpen(false)
    await expect(store.resume()).resolves.toBe(false)
  })

  it('forgets everything on sign out, including answers still on their way', async () => {
    const reply = deferred()
    api.post.mockReturnValueOnce(reply.promise)
    const store = await loadStore()
    store.show('trade:t1')
    const sent = store.createSession({}, { tradeId: 't1' })
    store.clearAll()
    reply.resolve({ data: { session_id: 's1', initial_analysis: 'Private', max_followups: 5 } })
    await sent
    store.enter('trade:t1')
    expect(store.currentSession).toBeNull()
    expect(store.messages).toEqual([])
  })
})
