<template>
  <section v-if="visible" class="card mb-6 ph-no-capture ph-mask">
    <header class="flex flex-wrap items-center justify-between gap-3 px-4 pt-4 sm:px-6">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 class="heading-card">{{ editing ? 'Set your review focus' : day ? 'Session debrief' : 'Your first review' }}</h2>
        <span v-if="day && !editing" class="text-xs text-gray-500 dark:text-gray-400">
          All accounts <template v-if="prior.length">· Compared with {{ prior.length }} prior {{ prior.length === 1 ? 'session' : 'sessions' }}</template>
        </span>
      </div>
      <button v-if="editing" class="btn-link text-sm" :disabled="pending" @click="skip">Close setup</button>
      <BaseSelect v-else-if="day" v-model="index" :options="dates" noun="sessions"
        aria-label="Trade date" size="sm" class="w-44" :disabled="pending" />
    </header>
    <div v-if="editing" class="card-body">
      <PracticeSetup :profile="profile" v-slot="{choice}">
        <div class="flex flex-wrap items-center gap-4">
          <button class="btn-primary" :disabled="pending" @click="save(choice)">Start a five-session challenge</button>
          <button class="btn-link" :disabled="pending" @click="skip">Maybe later</button>
          <p v-if="profile" class="text-xs text-gray-500 dark:text-gray-400">Changing focus starts a new challenge. Past reviews stay saved.</p>
        </div>
      </PracticeSetup>
    </div>
    <template v-else>
      <dl v-if="day" class="grid grid-cols-2 gap-y-5 py-5 md:grid-cols-4">
        <div v-for="metric in metrics" :key="metric.label"
          class="min-w-0 border-gray-200 px-4 even:border-l sm:px-6 md:border-l md:first:border-l-0 dark:border-gray-700">
          <dt class="text-sm font-medium text-gray-600 dark:text-gray-300">{{ metric.label }}</dt>
          <dd class="flex items-center justify-between gap-2">
            <div class="min-w-0 tabular-nums">
              <p class="my-1 break-words text-xl font-semibold tracking-tight sm:text-2xl" :class="metric.color">{{ metric.value }}</p>
              <p v-if="prior.length" class="text-xs text-gray-500 dark:text-gray-400">vs {{ metric.previous }}</p>
            </div>
            <svg v-if="metric.points" class="hidden h-10 w-20 shrink-0 xl:block" :class="metric.color || 'text-gray-400'"
              viewBox="0 0 80 40" fill="none" aria-hidden="true">
              <polyline :points="metric.points" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
              <circle cx="76" :cy="metric.end" r="3" fill="currentColor" />
            </svg>
          </dd>
        </div>
      </dl>
      <div class="flex flex-wrap items-center justify-between gap-4 rounded-b-lg border-t border-gray-200 bg-gray-50 px-4 py-3 sm:px-6 dark:border-gray-700 dark:bg-gray-900/40"
        :class="{ 'mt-4': !day }">
        <div class="flex min-w-0 flex-1 basis-72 items-start gap-3">
          <LightBulbIcon class="h-5 w-5 shrink-0 text-primary-700 dark:text-primary-400" aria-hidden="true" />
          <div class="space-y-2 text-sm">
            <p class="font-medium">{{ prompt }}</p>
            <div v-if="profile" class="space-y-2">
              <p>{{ focuses[profile.focus][1] }}</p>
              <div v-if="eligible" class="flex flex-wrap gap-2">
                <button v-for="answer in [true,false]" :key="String(answer)" :aria-pressed="day.kept === answer"
                  :disabled="pending" :class="day.kept === answer ? 'btn-primary' : 'btn-secondary'" @click="mark(answer)">
                  {{ answer ? 'I followed it' : 'I missed it' }}
                </button>
              </div>
              <p v-else>Check in after your next session with closed trades.</p>
              <p v-if="stats.reviewed" role="status" class="text-xs">
                {{ stats.reviewed >= 5 ? 'Five reviews complete!' : stats.reviewed + ' of 5 reviews' }}
                · Followed {{ stats.kept }} of {{ stats.reviewed }} times · Review streak {{ stats.streak }}
              </p>
              <p v-if="previous" class="text-xs">Last check-in · {{ formatDay(previous.day) }} · {{ previous.kept ? 'Followed' : 'Missed' }}</p>
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-4">
          <router-link class="btn-link text-sm" to="/analysis/playbooks?starter=1">Build a playbook →</router-link>
          <button class="btn-secondary text-sm" :disabled="pending" @click="openSetup">
            {{ profile ? 'Change focus' : 'Choose a focus' }}
          </button>
        </div>
      </div>
    </template>
    <p v-if="error" role="alert" class="p-4 text-sm text-red-600">{{ error }}</p>
  </section>
</template>
<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { LightBulbIcon } from '@heroicons/vue/24/outline'
import BaseSelect from '../common/BaseSelect.vue'
import api from '@/services/api'
import { useAnalytics } from '@/composables/useAnalytics'
import { focuses, progress } from '@/utils/practice'
import PracticeSetup from '../onboarding/PracticeSetup.vue'
// hidden: another dashboard prompt owns the screen right now.
// suppressSetup: a higher-priority banner is showing, so the unprompted
// first-time setup waits (a setup the user opened stays open).
const props = defineProps({ first: Boolean, userId: String, hidden: Boolean, suppressSetup: Boolean })
const emit = defineEmits(['setup-prompt'])
const skipKey = () => 'practice-skipped-' + props.userId
const cacheKey = () => props.userId ? 'practice-review-' + props.userId : null
function skip() {
  editing.value = false
  autoSetup.value = false
  try { sessionStorage.setItem(skipKey(), '1') } catch { /* Storage may be disabled. */ }
}
function openSetup() {
  autoSetup.value = false
  editing.value = true
}
const { track } = useAnalytics()
const profile = ref(null)
const sessions = ref([])
const index = ref(0)
const day = computed(() => sessions.value[index.value])
const prior = computed(() => sessions.value.slice(index.value+1))
const previous = computed(() => prior.value.find(s => s.focus === profile.value?.focus && s.kept != null))
const eligible = computed(() => day.value && day.value.day >= profile.value.started_on && (!day.value.focus || day.value.focus === profile.value.focus))
const stats = computed(() => progress(sessions.value, profile.value))
const total = key => prior.value.reduce((n,s) => n+s[key],0)
const average = computed(() => total('trades') / (prior.value.length || 1))
const pct = (a,b) => Math.round(100*a/(b || 1)) + '%'
const dateFormat = new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', year:'numeric', timeZone:'UTC' })
const formatDay = date => dateFormat.format(new Date(date + 'T00:00:00Z'))
const dates = computed(() => sessions.value.map((s, value) => ({ value, label:formatDay(s.day) })))
const usd = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' })
const prompt = computed(() => {
  const s = day.value
  if (!s) return profile.value ? focuses[profile.value.focus][0] : 'Choose one habit to track over your next five sessions.'
  if (profile.value?.focus === 'frequency' && s.later) return 'After your first three trades, did each new entry match your setup?'
  if (profile.value?.focus === 'exit' && s.timed) return s.short_holds + ' of ' + s.timed + ' timed trades lasted five minutes or less. Did those exits match your plan?'
  if (profile.value) return focuses[profile.value.focus][0]
  if (s.stops < s.trades) return 'Some trades have no recorded stop. Is the import complete?'
  if (prior.value.length && s.trades > average.value) return 'You traded more than usual. Did each entry fit your setup?'
  return 'Think back to one exit. Did you follow your plan?'
})

// Keep the selected date at the right edge, even when reviewing an older session.
function trend(read) {
  if (prior.value.length < 2) return {}
  const values = [day.value, ...prior.value].reverse().map(read)
  const low = Math.min(...values)
  const range = Math.max(...values) - low
  const y = values.map(v => range ? 35 - (v - low) * 30 / range : 20)
  return { points:y.map((v,i) => (4 + i * 72 / (y.length - 1)) + ',' + v).join(' '), end:y.at(-1) }
}
const metrics = computed(() => {
  const s = day.value
  const color = s.net > 0 ? 'text-green-700 dark:text-green-400' : s.net < 0 ? 'text-red-600 dark:text-red-400' : ''
  return [
    { label:'Net P&L · USD', value:usd.format(s.net), previous:usd.format(total('net') / (prior.value.length || 1)), color, ...trend(d => d.net) },
    { label:'Closed trades', value:s.trades, previous:average.value.toFixed(1), ...trend(d => d.trades) },
    { label:'Win rate', value:pct(s.wins,s.trades), previous:pct(total('wins'),total('trades')), ...trend(d => d.wins / d.trades) },
    { label:'Recorded stops', value:pct(s.stops,s.trades), previous:pct(total('stops'),total('trades')), ...trend(d => d.stops / d.trades) }
  ]
})
const ready = ref(false)
const editing = ref(false)
// True while the setup opened by itself (first visit), not by the user.
const autoSetup = ref(false)
const pending = ref(false)
const error = ref('')
const setupPrompt = computed(() => ready.value && editing.value && autoSetup.value)
const visible = computed(() => ready.value && !props.hidden && !(setupPrompt.value && props.suppressSetup))
watch(setupPrompt, value => emit('setup-prompt', value), { immediate: true })
// Counted once, when the card is actually on screen.
let viewed = false
watch(visible, shown => {
  if (!shown || viewed) return
  viewed = true
  track('practice_viewed', { has_sessions: sessions.value.length > 0 })
})

function writeCache() {
  const key = cacheKey()
  if (!key) return
  try {
    sessionStorage.setItem(key, JSON.stringify({ profile: profile.value, sessions: sessions.value }))
  } catch { /* Storage may be disabled or full. */ }
}

function apply(data) {
  if (!Array.isArray(data?.sessions) || !data.sessions.length) {
    ready.value = false
    return false
  }
  sessions.value = data.sessions
  profile.value = data.profile
  editing.value = props.first && !data.profile
  try { if (sessionStorage.getItem(skipKey())) editing.value = false } catch { /* Private browsing */ }
  autoSetup.value = editing.value
  index.value = Math.min(index.value, data.sessions.length - 1)
  ready.value = true
  return true
}

// Last response for this tab, applied before the first render so the card is
// laid out on first paint instead of pushing the dashboard down later.
try {
  const key = cacheKey()
  const cached = key ? JSON.parse(sessionStorage.getItem(key) || 'null') : null
  if (cached) apply(cached)
} catch { /* Corrupt or unavailable cache: wait for the request. */ }

onMounted(async () => {
  // Watch only after the cached state is applied, so only user input counts.
  let touched = false
  const stopTouch = watch([index, editing, pending], () => { touched = true })
  try {
    const {data} = await api.get('/playbooks/practice')
    stopTouch()
    // Do not reset a card the user is already working in.
    if (touched && ready.value) return
    if (!apply(data)) {
      const key = cacheKey()
      if (key) try { sessionStorage.removeItem(key) } catch { /* ignore */ }
      return
    }
    writeCache()
  } catch { /* Leave the existing dashboard available. */ }
  finally { stopTouch() }
})
async function save(choice) {
  pending.value = true
  error.value = ''
  try {
    profile.value = (await api.put('/playbooks/practice', choice)).data
    editing.value = false
    autoSetup.value = false
    writeCache()
    track('practice_focus_saved')
  } catch { error.value = 'Could not save your focus. Please retry.' }
  finally { pending.value = false }
}
async function mark(kept) {
  const session = day.value
  const focus = profile.value.focus
  pending.value = true
  error.value = ''
  try {
    await api.put('/playbooks/practice/review', { day:session.day, kept, focus })
    Object.assign(session, { kept, focus })
    writeCache()
    track('practice_review_saved')
  } catch { error.value = 'Could not save this review. Refresh and try again.' }
  finally { pending.value = false }
}
</script>
