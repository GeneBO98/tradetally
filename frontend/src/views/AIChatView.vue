<template>
  <div class="content-wrapper py-8">
    <div class="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 class="heading-page">AI Chat</h1>
        <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
          Ask about your performance, open positions, a stock you hold, or anything else in your journal. Each message uses your latest trades, positions, and journal entries.
        </p>
      </div>
      <CreditBadge v-if="creditsLoaded" />
    </div>

    <ProUpgradePrompt
      v-if="chatLocked"
      variant="card"
      description="Chat with AI about your trades, open positions, and the stocks you hold, using your whole journal as context, with TradeTally Pro."
    />

    <div v-else class="grid grid-cols-1 gap-6 lg:grid-cols-12">
      <!-- Conversation list -->
      <aside class="card lg:col-span-4 xl:col-span-3">
        <div class="card-body space-y-4">
          <button
            @click="startNewChat"
            class="btn-primary inline-flex w-full items-center justify-center gap-2"
          >
            <PlusIcon class="h-4 w-4" />
            New chat
          </button>

          <div class="flex rounded-md border border-gray-200 p-0.5 text-xs dark:border-gray-700">
            <button
              v-for="option in filterOptions"
              :key="option.value"
              @click="setFilter(option.value)"
              class="flex-1 rounded px-2 py-1 font-medium transition-colors"
              :class="sessionFilter === option.value ? 'bg-primary-100 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300' : 'text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white'"
            >
              {{ option.label }}
            </button>
          </div>

          <div v-if="initialLoading" class="flex justify-center py-8">
            <div class="spinner spinner-sm"></div>
          </div>

          <p v-else-if="!aiStore.recentSessions.length && !unlistedRequests.length" class="py-6 text-center text-sm text-gray-500 dark:text-gray-400">
            No conversations yet.
          </p>

          <ul v-else class="-mx-2 max-h-[60vh] space-y-1 overflow-y-auto">
            <!-- Asked, but not a conversation until there is an answer -->
            <li v-for="request in unlistedRequests" :key="request.request_id">
              <button
                class="w-full rounded-md px-2 py-2 text-left transition-colors hover:bg-gray-50 dark:hover:bg-gray-800"
                @click="openRequest(request)"
              >
                <p class="truncate text-sm font-medium text-gray-900 dark:text-white">{{ request.message || sessionTypeLabel(request.session_type) }}</p>
                <p class="mt-0.5 flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
                  <template v-if="request.status === 'running'"><span class="spinner spinner-xs"></span>Working...</template>
                  <template v-else>Did not finish · {{ formatSessionDate(request.created_at) }}</template>
                </p>
              </button>
            </li>
            <li v-for="session in aiStore.recentSessions" :key="session.id">
              <div
                class="group flex items-start gap-2 rounded-md px-2 py-2 transition-colors"
                :class="aiStore.currentSession?.id === session.id ? 'bg-primary-50 dark:bg-primary-900/20' : 'hover:bg-gray-50 dark:hover:bg-gray-800'"
              >
                <button class="min-w-0 flex-1 text-left" @click="openSession(session.id)">
                  <p class="truncate text-sm font-medium text-gray-900 dark:text-white">{{ session.title }}</p>
                  <p v-if="runningSessionIds.has(session.id)" class="mt-0.5 flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
                    <span class="spinner spinner-xs"></span>Working...
                  </p>
                  <p v-else class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    {{ sessionTypeLabel(session.session_type) }} · {{ formatSessionDate(session.updated_at || session.created_at) }}
                  </p>
                </button>
                <button
                  @click="confirmDelete(session)"
                  class="shrink-0 rounded p-1 text-gray-400 opacity-0 transition-opacity hover:text-red-600 focus:opacity-100 group-hover:opacity-100 dark:hover:text-red-400"
                  :disabled="deletingSessionId === session.id"
                  title="Delete conversation"
                >
                  <TrashIcon class="h-4 w-4" />
                </button>
              </div>
            </li>
          </ul>
        </div>
      </aside>

      <!-- Conversation -->
      <section class="card flex min-h-[60vh] flex-col lg:col-span-8 xl:col-span-9">
        <div v-if="aiStore.currentSession" class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 px-6 py-3 dark:border-gray-700">
          <div class="min-w-0">
            <p class="truncate text-sm font-medium text-gray-900 dark:text-white">{{ currentTitle }}</p>
            <p class="text-xs text-gray-500 dark:text-gray-400">
              {{ sessionTypeLabel(currentType) }}<template v-if="modelLabel"> · {{ modelLabel }}</template>
            </p>
          </div>
          <router-link
            v-if="currentType === 'single_trade' && aiStore.currentSession.trade_summary?.trade_id"
            :to="`/trades/${aiStore.currentSession.trade_summary.trade_id}`"
            class="text-sm font-medium text-primary-700 hover:text-primary-800 dark:text-primary-400"
          >
            View trade
          </router-link>
        </div>

        <div ref="messagesContainer" class="flex-1 space-y-4 overflow-y-auto px-6 py-5 max-h-[65vh]">
          <div v-if="aiStore.loading" class="flex justify-center py-12">
            <div class="spinner spinner-md"></div>
          </div>

          <!-- Empty state -->
          <div v-else-if="!aiStore.messages.length" class="mx-auto max-w-xl py-10">
            <h2 class="heading-card text-center">What do you want to talk about?</h2>
            <p class="mt-2 text-center text-sm text-gray-600 dark:text-gray-400">
              Mention a ticker like NOW or $NOW to pull in your history on it, plus the latest quote, earnings, and news when market data is available.
            </p>
            <div class="mt-6 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                v-for="suggestion in suggestions"
                :key="suggestion"
                @click="sendMessage(suggestion)"
                class="btn-secondary"
                :disabled="aiStore.generating || !aiStore.canStartChat"
              >
                {{ suggestion }}
              </button>
            </div>
          </div>

          <template v-else>
            <p v-if="isResumed" class="text-center text-xs text-gray-500 dark:text-gray-400">
              Started {{ formatSessionDate(aiStore.currentSession.created_at) }}. New messages use your current data.
            </p>
            <template v-for="(message, index) in aiStore.messages" :key="message.id || index">
              <div v-if="message.role === 'user'" class="flex justify-end">
                <div class="max-w-[85%] rounded-lg bg-primary-700 px-4 py-2 text-white">
                  <p class="whitespace-pre-wrap text-sm">{{ message.content }}</p>
                </div>
              </div>
              <div v-else-if="message.role === 'assistant'" class="flex justify-start">
                <div class="max-w-[95%]">
                  <div class="rounded-lg bg-gray-100 px-4 py-3 dark:bg-gray-700">
                    <AIReportRenderer :content="message.content" />
                  </div>
                  <!-- Which trades the question was interpreted to be about -->
                  <p v-if="message.trade_query" class="mt-1 px-1 text-xs text-gray-500 dark:text-gray-400">
                    Looked at {{ message.trade_query.trade_count }} {{ message.trade_query.trade_count === 1 ? 'trade' : 'trades' }}<template v-if="message.trade_query.description">: {{ message.trade_query.description }}</template>
                  </p>
                </div>
              </div>
            </template>
          </template>

          <div v-if="aiStore.generating" class="flex justify-start">
            <div class="flex items-center gap-2 rounded-lg bg-gray-100 px-4 py-3 text-sm text-gray-600 dark:bg-gray-700 dark:text-gray-400">
              <div class="spinner spinner-xs"></div>
              Reviewing your journal... You can leave this page and come back.
            </div>
          </div>
        </div>

        <!-- Composer -->
        <div class="border-t border-gray-200 px-6 py-4 dark:border-gray-700">
          <!-- Memory note proposed by the assistant; stored only when confirmed -->
          <div
            v-if="aiStore.pendingMemoryNote"
            class="callout-info mb-3 flex flex-wrap items-center gap-3"
          >
            <div class="min-w-0 flex-1">
              <p class="text-xs font-medium text-primary-700 dark:text-primary-300">Remember this for future conversations?</p>
              <p class="text-sm text-gray-800 dark:text-gray-100">"{{ aiStore.pendingMemoryNote }}"</p>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="btn-primary btn-sm"
                :disabled="aiStore.savingMemoryNote"
                @click="saveMemoryNote"
              >
                {{ aiStore.savingMemoryNote ? 'Saving...' : 'Save'}} </button> <button type="button" class="btn-ghost btn-sm" :disabled="aiStore.savingMemoryNote" @click="aiStore.dismissMemoryNote()" > Dismiss </button> </div> </div> <div v-if="aiStore.error" class="callout-danger mb-3"> <p class="text-sm text-red-600 dark:text-red-200">{{ aiStore.error }}</p> <button @click="aiStore.clearError" class="mt-1 text-xs text-red-600 underline dark:text-red-400">Dismiss</button> </div> <p v-if="aiStore.currentSession && !aiStore.canAskFollowup" class="mb-3 text-sm text-gray-600 dark:text-gray-400"> This conversation reached its message limit. Start a new chat to keep going. </p> <form @submit.prevent="sendMessage()" class="flex items-end gap-2"> <textarea v-model="aiStore.draft" rows="2" class="input flex-1 resize-none" :placeholder="aiStore.currentSession ?'Ask a follow-up...' : 'Ask about your trading, a position, or a stock...'"
              :disabled="composerDisabled"
              maxlength="4000"
              @keydown.enter.exact.prevent="sendMessage()"
            ></textarea>
            <button
              type="submit"
              class="btn-primary inline-flex items-center gap-1"
              :disabled="!aiStore.draft.trim() || composerDisabled || !hasCreditsForNext"
            >
              <PaperAirplaneIcon class="h-4 w-4" />
              <span class="hidden sm:inline">Send</span>
              <span v-if="!aiStore.credits.unlimited" class="hidden text-xs opacity-75 sm:inline">({{ nextMessageCost }})</span>
            </button>
          </form>
          <div class="mt-2 flex flex-wrap justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
            <span>Enter to send, Shift+Enter for a new line. AI responses are not financial advice.</span>
            <span>
              Context: {{ hasAccountFilter ? selectedAccountLabel : 'All accounts' }}<template v-if="aiStore.currentSession"> · {{ aiStore.followupsRemaining }} messages left in this conversation</template>
            </span>
          </div>
          <p v-if="!hasCreditsForNext && !aiStore.credits.unlimited" class="mt-2 text-xs text-yellow-600 dark:text-yellow-400">
            Not enough AI credits for another message. Credits reset at the start of each month.
            <router-link
              v-if="showProLock"
              :to="{ path: '/pricing', query: { feature: 'ai_chat', redirect: '/ai-chat' } }"
              class="font-medium underline"
            >Pro includes 1,000 credits a month.</router-link>
          </p>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { PaperAirplaneIcon, PlusIcon, TrashIcon } from '@heroicons/vue/24/outline'
import { pollDelay, useAIStore } from '@/stores/ai'
import { useProAccess } from '@/composables/useProAccess'
import { useNotification } from '@/composables/useNotification'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import AIReportRenderer from '@/components/ai/AIReportRenderer.vue'
import CreditBadge from '@/components/ai/CreditBadge.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'

const aiStore = useAIStore()
const { selectedAccountLabel, isFiltered: hasAccountFilter } = useGlobalAccountFilter()
const route = useRoute()
const router = useRouter()
const { isTierResolved, showProLock } = useProAccess()
const { showError, showSuccess, showDangerConfirmation } = useNotification()

const initialLoading = ref(true)
const creditsLoaded = ref(false)

// Free accounts chat on their monthly AI credits. Only an account whose tier
// gets no credits at all sees the Pro prompt instead of the chat.
const chatLocked = computed(() =>
  showProLock.value && creditsLoaded.value && aiStore.credits.tier_restricted === true
)
const messagesContainer = ref(null)
const sessionFilter = ref('')
const deletingSessionId = ref(null)

const filterOptions = [
  { value: '', label: 'All' },
  { value: 'chat', label: 'Chats' },
  { value: 'single_trade', label: 'Trades' },
  { value: 'performance', label: 'Performance' }
]

const suggestions = [
  'How are my open positions looking right now?',
  'What is my biggest weakness over the last 30 days?',
  'Which symbols and strategies make me the most money?',
  'Summarize what my journal entries say about my discipline.'
]

const currentType = computed(() => {
  const analysisType = aiStore.currentSession?.trade_summary?.analysis_type
  if (analysisType === 'chat' || analysisType === 'single_trade') return analysisType
  return 'performance'
})

const currentTitle = computed(() => {
  const session = aiStore.currentSession
  if (!session) return ''
  const summary = session.trade_summary || {}
  if (summary.title) return summary.title
  if (currentType.value === 'single_trade') return `${summary.symbol || 'Trade'} trade analysis`
  return 'Performance analysis'
})

const modelLabel = computed(() => {
  const metadata = aiStore.currentSession?.ai_metadata
  if (!metadata) return ''
  return [metadata.provider, metadata.model].filter(Boolean).join(' / ')
})

const isResumed = computed(() => {
  const createdAt = aiStore.currentSession?.created_at
  return !!createdAt && Date.now() - new Date(createdAt).getTime() > 24 * 60 * 60 * 1000
})

const nextMessageCost = computed(() => {
  return aiStore.currentSession
    ? aiStore.followupCost
    : (aiStore.creditCosts.chat_message ?? aiStore.creditCosts.followup)
})

const hasCreditsForNext = computed(() => {
  return aiStore.currentSession ? aiStore.canSendFollowup : aiStore.canStartChat
})

const composerDisabled = computed(() => {
  return aiStore.generating || aiStore.loading || (!!aiStore.currentSession && !aiStore.canAskFollowup)
})

const SESSION_TYPE_LABELS = {
  chat: 'Chat',
  single_trade: 'Trade analysis',
  performance: 'Performance analysis'
}

function sessionTypeLabel(type) {
  return SESSION_TYPE_LABELS[type] || 'Chat'
}

function formatSessionDate(value) {
  if (!value) return ''
  const date = new Date(value)
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
}

async function scrollToBottom() {
  await nextTick()
  if (messagesContainer.value) {
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
  }
}

async function loadSessions() {
  try {
    await aiStore.fetchRecentSessions(50, sessionFilter.value || null)
  } catch (error) {
    console.error('[AI-CHAT] Failed to load conversations:', error)
  } finally {
    initialLoading.value = false
  }
}

function setFilter(value) {
  if (sessionFilter.value === value) return
  sessionFilter.value = value
  loadSessions()
}

// Running or failed work that has no conversation in the list yet.
const unlistedRequests = computed(() => aiStore.requests.filter(request =>
  !request.session_id && request.status !== 'done' &&
  (!sessionFilter.value || request.session_type === sessionFilter.value)
))

const runningRequests = computed(() => aiStore.requests.filter(request => request.status === 'running'))
const runningSessionIds = computed(() => new Set(runningRequests.value.map(request => request.session_id).filter(Boolean)))

async function openSession(sessionId) {
  if (aiStore.currentSession?.id === sessionId) return
  try {
    await aiStore.loadSession(sessionId)
    scrollToBottom()
  } catch (error) {
    aiStore.reset()
    showError('Error', 'Could not load that conversation')
  }
}

async function openRequest(request) {
  try {
    await aiStore.openRequest(request)
    scrollToBottom()
  } catch (error) {
    showError('Error', 'Could not load that conversation')
  }
}

let listTimer = null

// Keep the list current while anything is being answered, here or elsewhere.
async function refreshRunning(attempt = 0) {
  clearTimeout(listTimer)
  const before = runningRequests.value.length
  try {
    await aiStore.fetchRequests()
    if (runningRequests.value.length < before) loadSessions()
  } catch (error) {
    console.warn('[AI-CHAT] Failed to refresh running requests:', error)
  }
  if (mounted && (runningRequests.value.length || aiStore.generating)) {
    clearTimeout(listTimer)
    listTimer = setTimeout(() => refreshRunning(attempt + 1), pollDelay(attempt))
  }
}

function startNewChat() {
  aiStore.reset()
}

// The open conversation is in the URL, so it can be reloaded or linked to.
function syncUrl() {
  if (!initialized || aiStore.loading) return
  const session = aiStore.currentSession?.id
  if (route.query.session !== session) router.replace({ query: { ...route.query, session } })
}

async function sendMessage(text) {
  const message = (text ?? aiStore.draft).trim()
  if (!message || composerDisabled.value || !hasCreditsForNext.value) return

  aiStore.draft = ''
  try {
    if (aiStore.currentSession) {
      await aiStore.sendFollowup(message)
    } else {
      await aiStore.createChatSession(message)
    }
    if (mounted) loadSessions()
  } catch (error) {
    // The store puts the question back so the user can try again
    console.error('[AI-CHAT] Failed to send message:', error)
  }
}

async function saveMemoryNote() {
  try {
    const result = await aiStore.saveMemoryNote()
    showSuccess('Saved', result?.added === false
      ? 'That note was already in your AI memory.'
      : 'The AI will carry this into every future conversation. Manage notes in Profile > Trading Profile.')
  } catch (error) {
    showError('Error', error.response?.data?.error || error.response?.data?.message || 'Failed to save the note')
  }
}

function confirmDelete(session) {
  showDangerConfirmation(
    'Delete conversation',
    `This permanently deletes "${session.title}" and all of its messages. It does not refund AI credits.`,
    async () => {
      deletingSessionId.value = session.id
      try {
        await aiStore.deleteSession(session.id)
      } catch (error) {
        showError('Error', error.response?.data?.message || 'Failed to delete conversation')
      } finally {
        deletingSessionId.value = null
      }
    },
    { confirmText: 'Delete' }
  )
}

watch(() => aiStore.messages.length, scrollToBottom)
watch([() => aiStore.currentSession?.id, () => aiStore.loading], syncUrl)
watch(() => aiStore.generating, () => {
  if (initialized) refreshRunning()
})

let mounted = true
let initializing = false
let initialized = false
aiStore.enter('chat')

// The user profile can resolve after mount.
async function initialize() {
  if (initializing || !isTierResolved.value) return
  initializing = true

  try {
    await aiStore.fetchCredits()
    creditsLoaded.value = true
  } catch (error) {
    console.error('[AI-CHAT] Failed to load credits:', error)
  }
  if (chatLocked.value) {
    initialLoading.value = false
    return
  }
  aiStore.show('chat')
  await loadSessions()

  // Come back to what was open, or was left running, unless a link asks for a
  // particular conversation.
  if (typeof route.query.session === 'string') {
    await openSession(route.query.session)
  } else {
    await aiStore.resume()
  }
  initialized = true
  if (!mounted) return
  syncUrl()
  scrollToBottom()
  refreshRunning()
}

watch(isTierResolved, initialize)

onMounted(initialize)

onBeforeUnmount(() => {
  mounted = false
  clearTimeout(listTimer)
  aiStore.leave('chat')
})
</script>
