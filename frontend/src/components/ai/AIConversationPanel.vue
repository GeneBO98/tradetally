<template>
  <div class="ai-conversation-panel">
    <!-- Header -->
    <div class="flex items-center justify-between mb-4">
      <div class="flex items-center gap-3">
        <div class="p-2 rounded-lg bg-primary-100 dark:bg-primary-900/30">
          <SparklesIcon class="h-5 w-5 text-primary-700 dark:text-primary-400" />
        </div>
        <div>
          <h3 class="heading-card">{{ title }}</h3>
          <p v-if="!aiStore.hasActiveSession" class="text-xs text-gray-500 dark:text-gray-400">
            {{ subtitle }}
          </p>
          <p v-else-if="currentModelLabel" class="text-xs text-gray-500 dark:text-gray-400">
            Model: {{ currentModelLabel }}
          </p>
          <p v-if="aiStore.hasActiveSession && groupContextLabel" class="text-xs mt-0.5">
            <span class="badge bg-primary-100 text-primary-800 dark:bg-primary-900/20 dark:text-primary-400">
              {{ groupContextLabel }}
            </span>
          </p>
        </div>
      </div>

      <!-- Credit Badge -->
      <div class="flex items-center gap-2">
        <CreditBadge />
        <button
          v-if="aiStore.hasActiveSession"
          @click="handleNewSession"
          class="btn-secondary"
          :disabled="aiStore.generating"
        >
          New Analysis
        </button>
      </div>
    </div>

    <!-- Provider names only mean something to people who chose a provider
         (self-hosted or their own key); managed AI gets a plain note. -->
    <p v-if="tradeId && !aiStore.hasActiveSession" data-screenshot-note class="text-sm text-gray-600 dark:text-gray-400 mb-4">
      <template v-if="usesConfiguredAIProvider(aiStore.credits)">
        Attached screenshots will be sent to your configured AI provider for visual analysis when using Gemini, OpenAI, Claude, or a vision-capable self-hosted/OpenAI-compatible provider (Ollama, LM Studio, Local, Custom). Up to five recent screenshots are included. Other providers use text and attachment references.
      </template>
      <template v-else>
        Up to five recent screenshots attached to this trade are included in the analysis.
      </template>
    </p>
    <div v-if="screenshot_context" class="text-sm text-gray-600 dark:text-gray-400 mb-4" role="status">
      <p>Screenshots included: {{ screenshot_context.included_count }}. Skipped: {{ screenshot_context.skipped_count }}.</p>
      <ul v-if="screenshot_context.skipped_images?.length" class="mt-1 list-disc pl-5">
        <li v-for="(image, index) in screenshot_context.skipped_images" :key="image.attachment_id || index">{{ image.file_name }}: {{ image.reason }}</li>
      </ul>
    </div>

    <!-- No Session State - Start Button -->
    <div v-if="!aiStore.hasActiveSession && !aiStore.loading" class="text-center py-8">
      <div class="max-w-md mx-auto">
        <SparklesIcon class="h-12 w-12 mx-auto text-gray-400 dark:text-gray-500 mb-4" />
        <h4 class="heading-card mb-2">{{ emptyTitle }}</h4>
        <p class="text-gray-600 dark:text-gray-400 mb-4 text-sm">
          {{ emptyDescription }}
        </p>

        <div v-if="!aiStore.canStartSession" class="callout-warning mb-4">
          <p class="text-yellow-800 dark:text-yellow-200 text-sm">
            <template v-if="aiStore.credits.unlimited === false && aiStore.credits.remaining <= 0">
              You've used all your AI credits for this month. Credits reset at the start of each month.
            </template>
            <template v-else>
              AI conversations require a Pro subscription.
              <router-link
                :to="`/pricing?redirect=${encodeURIComponent($route?.fullPath || '/')}`"
                class="font-medium underline text-primary-700 dark:text-primary-300"
              >Upgrade to Pro</router-link>
            </template>
          </p>
        </div>

        <button
          @click="startNewSession"
          :disabled="!aiStore.canStartSession || aiStore.generating"
          class="btn-primary inline-flex items-center gap-2"
        >
          <SparklesIcon class="h-4 w-4" />
          <span v-if="aiStore.generating">Starting Analysis...</span>
          <span v-else>{{ startLabel }}</span>
          <span v-if="!aiStore.credits.unlimited" class="text-xs opacity-75">
            ({{ aiStore.creditCosts.new_session }} credits)
          </span>
        </button>
      </div>
    </div>

    <!-- Loading State -->
    <div v-else-if="aiStore.loading && !aiStore.hasActiveSession" class="text-center py-12">
      <div class="spinner spinner-md mx-auto mb-4"></div>
      <p class="text-gray-600 dark:text-gray-400">{{ loadingText }}</p>
      <p class="text-gray-500 dark:text-gray-500 text-xs mt-2">You can leave this page. The analysis will be here when you come back.</p>
    </div>

    <!-- Conversation View -->
    <div v-else-if="aiStore.hasActiveSession" class="flex flex-col h-full">
      <p v-if="isResumedSession" class="text-xs text-gray-500 dark:text-gray-400 mb-3">
        Continuing an analysis from {{ resumedFromLabel }}. Your next question includes the trade's current status and fresh market data.
      </p>
      <!-- Messages Container -->
      <div ref="messagesContainer" class="flex-1 overflow-y-auto space-y-4 mb-4 max-h-[60vh] pr-2">
        <template v-for="(message, index) in aiStore.messages" :key="index">
          <!-- User Message -->
          <div v-if="message.role === 'user'" class="flex justify-end">
            <div class="max-w-[85%] bg-primary-700 text-white rounded-lg px-4 py-2">
              <p class="text-sm whitespace-pre-wrap">{{ message.content }}</p>
            </div>
          </div>

          <!-- Assistant Message -->
          <div v-else-if="message.role === 'assistant'" class="flex justify-start">
            <div class="max-w-[95%] bg-gray-100 dark:bg-gray-700 rounded-lg px-4 py-3">
              <AIReportRenderer :content="message.content" />
            </div>
          </div>
        </template>

        <!-- Generating Indicator -->
        <div v-if="aiStore.generating" class="flex justify-start">
          <div class="bg-gray-100 dark:bg-gray-700 rounded-lg px-4 py-3">
            <div class="flex items-center gap-2 text-gray-600 dark:text-gray-400">
              <div class="animate-pulse flex gap-1">
                <div class="w-2 h-2 bg-primary-600 rounded-full animate-bounce" style="animation-delay: 0ms"></div>
                <div class="w-2 h-2 bg-primary-600 rounded-full animate-bounce" style="animation-delay: 150ms"></div>
                <div class="w-2 h-2 bg-primary-600 rounded-full animate-bounce" style="animation-delay: 300ms"></div>
              </div>
              <span class="text-sm">Thinking... You can leave this page and come back.</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Follow-up Counter -->
      <div v-if="aiStore.currentSession" class="text-center mb-2">
        <span class="text-xs text-gray-500 dark:text-gray-400">
          {{ aiStore.followupsRemaining }} of {{ aiStore.currentSession.max_followups }} follow-up questions remaining
        </span>
      </div>

      <!-- Follow-up Input -->
      <div v-if="aiStore.canAskFollowup" class="border-t border-gray-200 dark:border-gray-700 pt-4">
        <form @submit.prevent="sendFollowup" class="flex gap-2">
          <input
            v-model="aiStore.draft"
            type="text"
            placeholder="Ask a follow-up question..."
            class="flex-1 input"
            :disabled="aiStore.generating || !aiStore.canSendFollowup"
          />
          <button
            type="submit"
            :disabled="!aiStore.draft.trim() || aiStore.generating || !aiStore.canSendFollowup"
            class="btn-primary inline-flex items-center gap-1"
          >
            <PaperAirplaneIcon class="h-4 w-4" />
            <span class="hidden sm:inline">Send</span>
            <span v-if="!aiStore.credits.unlimited" class="text-xs opacity-75 hidden sm:inline">
              ({{ aiStore.followupCost }})
            </span>
          </button>
        </form>

        <p v-if="!aiStore.canSendFollowup && !aiStore.credits.unlimited" class="text-xs text-yellow-600 dark:text-yellow-400 mt-2">
          Not enough credits for a follow-up question
        </p>
      </div>

      <!-- Session Ended Notice -->
      <div v-else-if="aiStore.currentSession && aiStore.currentSession.followup_count >= aiStore.currentSession.max_followups"
           class="border-t border-gray-200 dark:border-gray-700 pt-4 text-center">
        <p class="text-sm text-gray-600 dark:text-gray-400 mb-3">
          You've used all follow-up questions for this session. </p> <button @click="handleNewSession" :disabled="!aiStore.canStartSession" class="btn-primary inline-flex items-center gap-2" > <SparklesIcon class="h-4 w-4" /> Start New Analysis <span v-if="!aiStore.credits.unlimited" class="text-xs opacity-75"> ({{ aiStore.creditCosts.new_session }} credits) </span> </button> </div> </div> <!-- Error Display --> <div v-if="aiStore.error" class="callout-danger mt-4"> <p class="text-red-800 dark:text-red-400 text-sm">{{ aiStore.error }}</p> <button @click="aiStore.clearError" class="text-red-600 dark:text-red-400 text-xs underline mt-1"> Dismiss </button> </div> </div> </template> <script setup> import { computed, ref, onBeforeUnmount, onMounted, watch, nextTick } from 'vue'
import { useAIStore } from '@/stores/ai'
import { useTradesStore } from '@/stores/trades'
import { SparklesIcon, PaperAirplaneIcon } from '@heroicons/vue/24/outline'
import AIReportRenderer from './AIReportRenderer.vue'
import CreditBadge from './CreditBadge.vue'
import { usesConfiguredAIProvider } from '@/utils/aiAccess'

const aiStore = useAIStore()
const tradesStore = useTradesStore()

const props = defineProps({
  tradeId: {
    type: String,
    default: null
  },
  title: {
    type: String,
    default: 'AI Trading Assistant'
  },
  subtitle: {
    type: String,
    default: 'Get personalized analysis of your trading performance'
  },
  emptyTitle: {
    type: String,
    default: 'Get AI-Powered Insights'
  },
  emptyDescription: {
    type: String,
    default: 'Start a conversation with our AI assistant to analyze your trading patterns, identify strengths and weaknesses, and get personalized recommendations.'
  },
  startLabel: {
    type: String,
    default: 'Start AI Analysis'
  },
  loadingText: {
    type: String,
    default: 'Analyzing your trading data...'
  },
  autoStart: {
    type: Boolean,
    default: false
  }
})

const screenshot_context = computed(() => aiStore.currentSession?.image_context || aiStore.currentSession?.ai_metadata?.last_followup_image_context || aiStore.currentSession?.ai_metadata?.image_context || aiStore.currentSession?.trade_summary?.ai_metadata?.image_context)

const place = computed(() => (props.tradeId ? `trade:${props.tradeId}` : 'performance'))
aiStore.enter(place.value)
const messagesContainer = ref(null)
const autoStartAttempted = ref(false)

const currentModelLabel = computed(() => {
  const metadata = aiStore.currentSession?.ai_metadata || aiStore.currentSession?.trade_summary?.ai_metadata
  return formatModelLabel(metadata)
})

// Shows that a single-trade analysis covered the whole detected strategy
// group (issue #339), e.g. "Analyzing: Bull Put Spread (2 legs) on MRVL".
const groupContextLabel = computed(() => {
  const group = aiStore.currentSession?.trade_summary?.position_group
  if (!group) return ''
  const label = (group.strategy_label || 'multi-leg strategy').replace(/\b\w/g, c => c.toUpperCase())
  const legs = group.leg_count ? ` (${group.leg_count} legs)` : ''
  const underlying = group.underlying_symbol ? ` on ${group.underlying_symbol}` : ''
  return `Analyzing: ${label}${legs}${underlying}`
})

const isResumedSession = computed(() => {
  const session = aiStore.currentSession
  if (!session?.created_at) return false
  return session.status !== 'active' || Date.now() - new Date(session.created_at).getTime() > 24 * 60 * 60 * 1000
})

const resumedFromLabel = computed(() => {
  const createdAt = aiStore.currentSession?.created_at
  return createdAt ? new Date(createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''
})

function formatModelLabel(metadata) {
  if (!metadata) return ''
  const provider = metadata.provider ? String(metadata.provider) : ''
  const model = metadata.model ? String(metadata.model) : ''
  if (provider && model) return `${provider} / ${model}`
  return model || provider
}

// Scroll to bottom when new messages arrive
watch(() => aiStore.messages.length, async () => {
  await nextTick()
  if (messagesContainer.value) {
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
  }
})

watch(place, name => aiStore.show(name))
onBeforeUnmount(() => aiStore.leave(place.value))

// Fetch credits on mount
onMounted(async () => {
  aiStore.show(place.value)
  try {
    await aiStore.fetchCredits()
    if (props.autoStart && props.tradeId && !aiStore.hasActiveSession && !aiStore.generating && !autoStartAttempted.value) {
      autoStartAttempted.value = true
      await startNewSession()
    }
  } catch (error) {
    console.error('[AI_PANEL] Error fetching credits:', error)
  }
})

async function startNewSession() {
  try {
    // Use current filters from trades store unless this panel is scoped to one trade.
    const filters = props.tradeId ? {} : { ...tradesStore.filters }

    // Remove empty values
    Object.keys(filters).forEach(key => {
      if (filters[key] === '' || filters[key] === null ||
          (Array.isArray(filters[key]) && filters[key].length === 0)) {
        delete filters[key]
      }
    })

    await aiStore.createSession(filters, props.tradeId ? {
      analysisType: 'single_trade',
      tradeId: props.tradeId
    } : {})

    // Scroll to bottom after initial analysis
    await nextTick()
    if (messagesContainer.value) {
      messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
    }
  } catch (error) {
    console.error('[AI_PANEL] Error starting session:', error)
  }
}

async function sendFollowup() {
  const message = aiStore.draft.trim()
  if (!message) return
  aiStore.draft = ''

  try {
    await aiStore.sendFollowup(message)
  } catch (error) {
    // The store puts the question back so the user can try again
    console.error('[AI_PANEL] Error sending follow-up:', error)
  }
}

async function handleNewSession() {
  aiStore.reset()
  await nextTick()
  await startNewSession()
}
</script>

<style scoped>
.ai-conversation-panel {
  @apply p-4;
}

/* Smooth bounce animation for typing indicator */
@keyframes bounce {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-4px); }
}

.animate-bounce {
  animation: bounce 0.6s infinite;
}

/* Custom scrollbar for messages */
.overflow-y-auto::-webkit-scrollbar {
  width: 6px;
}

.overflow-y-auto::-webkit-scrollbar-track {
  @apply bg-gray-100 dark:bg-gray-800 rounded;
}

.overflow-y-auto::-webkit-scrollbar-thumb {
  @apply bg-gray-300 dark:bg-gray-600 rounded;
}

.overflow-y-auto::-webkit-scrollbar-thumb:hover {
  @apply bg-gray-400 dark:bg-gray-500;
}
</style>
