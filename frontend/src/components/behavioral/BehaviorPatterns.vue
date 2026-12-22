<template>
  <div v-if="initialLoading" class="flex justify-center py-12"><div class="spinner spinner-lg"></div></div>
  <div v-else-if="!story" class="callout-danger flex items-center justify-between gap-3" role="alert">
    <span>{{ error || 'Loading again...' }}</span><button type="button" class="btn-link" @click="load">Try again</button>
  </div>

  <div v-else class="space-y-4" :aria-busy="loading" :class="{ 'opacity-60': loading }">
    <!-- The big picture -->
    <section class="card" aria-labelledby="story-headline">
      <div class="card-body grid gap-6 lg:grid-cols-2 lg:gap-10">
        <div>
          <h2 id="story-headline" class="heading-section text-balance">{{ picture.headline }}</h2>
          <p class="mt-2 text-base text-gray-700 dark:text-gray-300">{{ picture.body }}</p>
          <p v-if="worst" class="mt-4 text-base text-gray-900 dark:text-white" data-testid="worst-habit">
            <span class="font-semibold">Clearest problem:</span> {{ worst.lead }}
            <button type="button" class="btn-link" @click="reveal(worst.id)">Show me</button>
          </p>
        </div>

        <div v-if="picture.ready" class="space-y-5">
          <dl class="space-y-2">
            <div v-for="bar in bars" :key="bar.label" class="grid grid-cols-[6.5rem_1fr_6rem] items-center gap-3 text-sm">
              <dt class="text-gray-700 dark:text-gray-300">{{ bar.label }}</dt>
              <dd class="contents">
                <span class="h-5 rounded" :class="bar.color" :style="{ width: `${bar.width}%` }" aria-hidden="true"></span>
                <span class="text-right font-semibold text-mono-num text-gray-900 dark:text-white">{{ bar.value }}</span>
              </dd>
            </div>
          </dl>
          <div>
            <div class="flex items-baseline justify-between gap-3 text-sm text-gray-700 dark:text-gray-300">
              <span>You win <strong class="text-gray-900 dark:text-white">{{ picture.winning }}</strong> of 100 trades</span>
              <span>Break even at <strong class="text-gray-900 dark:text-white">{{ picture.needed }}</strong></span>
            </div>
            <div class="relative mt-2 h-3 rounded-full bg-gray-200 dark:bg-gray-700" aria-hidden="true">
              <div class="h-3 rounded-full" :class="story.win_loss.net_pnl < 0 ? 'bg-red-600 dark:bg-red-500' : 'bg-green-600 dark:bg-green-500'" :style="{ width: `${story.win_loss.win_rate * 100}%` }"></div>
              <div class="absolute -top-1 h-5 w-0.5 bg-gray-900 dark:bg-white" :style="{ left: `${story.win_loss.break_even_win_rate * 100}%` }"></div>
            </div>
          </div>
          <p class="flex items-baseline justify-between gap-3 border-t border-gray-200 pt-3 text-sm text-gray-700 dark:border-gray-700 dark:text-gray-300">
            <span>Where that leaves you, after {{ story.trade_count }} trades</span>
            <span class="stat-value" :class="tone(story.win_loss.net_pnl)">{{ picture.net }}</span>
          </p>
        </div>
      </div>
    </section>

    <!-- One row per habit, worst first -->
    <section v-if="picture.ready" class="card" aria-labelledby="habits-title">
      <h2 id="habits-title" class="heading-card px-3 pt-3 sm:px-4 sm:pt-4 lg:px-6 lg:pt-5">Your habits</h2>
      <ul class="mt-3 divide-y divide-gray-200 border-t border-gray-200 dark:divide-gray-700 dark:border-gray-700">
        <li v-for="habit in habitRows" :id="`habit-${habit.id}`" :key="habit.id" class="scroll-mt-24">
          <component
            :is="habit.expandable ? 'button' : 'div'"
            :type="habit.expandable ? 'button' : undefined"
            :aria-expanded="habit.expandable ? isOpen(habit.id) : undefined"
            :aria-controls="habit.expandable ? `habit-panel-${habit.id}` : undefined"
            class="grid w-full grid-cols-[1fr_auto] items-start gap-x-4 gap-y-1 px-3 py-4 text-left sm:px-4 lg:grid-cols-[10rem_1fr_9rem_1.25rem] lg:px-6"
            :class="habit.expandable ? 'hover:bg-gray-50 dark:hover:bg-gray-700/40' : ''"
            @click="habit.expandable && toggle(habit.id)"
          >
            <span class="col-start-1 row-start-1 lg:pt-0.5"><span :class="STATUS[habit.status].badge">{{ STATUS[habit.status].label }}</span></span>
            <span class="col-span-2 lg:col-span-1 lg:col-start-2 lg:row-start-1">
              <span class="block font-semibold text-gray-900 dark:text-white">{{ habit.question }}</span>
              <span class="mt-0.5 block text-sm text-gray-700 dark:text-gray-300">{{ habit.answer }}</span>
            </span>
            <span v-if="habit.figure" class="col-span-2 flex items-baseline gap-2 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:block lg:text-right">
              <span class="block font-semibold text-mono-num" :class="tone(habit.cost)">{{ habit.figure }}</span>
              <span class="block text-xs text-gray-600 dark:text-gray-400">{{ habit.figureLabel }}</span>
            </span>
            <ChevronDownIcon v-if="habit.expandable" class="col-start-2 row-start-1 h-5 w-5 text-gray-500 transition-transform lg:col-start-4 dark:text-gray-400" :class="{ 'rotate-180': isOpen(habit.id) }" aria-hidden="true" />
          </component>

          <div v-if="habit.expandable && isOpen(habit.id)" :id="`habit-panel-${habit.id}`" class="space-y-4 px-3 pb-5 sm:px-4 lg:pl-[12.5rem] lg:pr-6">
            <p v-if="habit.tip" class="rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-800 dark:bg-gray-900/40 dark:text-gray-200">
              <strong class="text-gray-900 dark:text-white">Try this:</strong> {{ habit.tip }}
              <button v-if="habit.id === 'chase'" type="button" class="btn-link" @click="$emit('open-simulator')">Test other rules</button>
            </p>

            <template v-if="habit.id === 'chase'">
              <article v-for="episode in shownEpisodes" :key="episode.id" class="rounded-lg border border-gray-200 p-4 dark:border-gray-700">
                <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <h3 class="heading-sub">{{ formatDay(episode.session_date) }} · {{ episode.symbols.join(', ') }}</h3>
                  <button type="button" class="btn-link text-sm" @click="showDay(episode.session_date)">See the whole day</button>
                </div>
                <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ episodeSentence(episode, format) }}</p>
                <ol class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
                  <li v-for="trade in episode.trades" :key="trade.id">
                    <router-link :to="`/trades/${trade.id}`" class="block h-full rounded-md border border-gray-200 px-3 py-2 text-sm hover:border-primary-500 dark:border-gray-700 dark:hover:border-primary-500">
                      <span class="block text-xs text-gray-600 dark:text-gray-400">{{ trade.follow_up ? formatTime(trade.entry_time) : 'First loss' }}<template v-if="episode.symbols.length > 1"> · {{ trade.symbol }}</template></span>
                      <span class="block font-semibold text-mono-num" :class="tone(trade.pnl)">{{ signed(trade.pnl) }}</span>
                    </router-link>
                  </li>
                </ol>
              </article>
              <button v-if="story.chase.episodes.length > shownEpisodes.length" type="button" class="btn-secondary btn-sm" @click="episodeLimit += 10">
                Show {{ Math.min(10, story.chase.episodes.length - shownEpisodes.length) }} more
              </button>
              <details class="text-sm text-gray-600 dark:text-gray-400">
                <summary class="cursor-pointer">What counts as jumping back in?</summary>
                <p class="mt-2">{{ story.chase.rule }} Timing alone cannot tell us why you took a trade. <button type="button" class="btn-link" @click="$emit('open-settings')">Change how strict this is</button></p>
              </details>
            </template>

            <div v-else-if="habit.id === 'after_wins'" class="overflow-x-auto">
              <table class="w-full max-w-2xl text-left text-sm">
                <thead class="table-head"><tr><th class="table-th px-3 py-2">Trades made</th><th class="table-th px-3 py-2 text-right">How many</th><th class="table-th px-3 py-2 text-right">Size vs. usual</th><th class="table-th px-3 py-2 text-right">Result</th></tr></thead>
                <tbody class="text-gray-900 dark:text-white">
                  <tr v-for="row in afterWinsRows" :key="row.label" class="border-t border-gray-200 dark:border-gray-700"><td class="px-3 py-2">{{ row.label }}</td><td class="px-3 py-2 text-right text-mono-num">{{ row.count }}</td><td class="px-3 py-2 text-right text-mono-num">{{ row.size }}</td><td class="px-3 py-2 text-right font-semibold text-mono-num" :class="tone(row.pnl)">{{ signed(row.pnl) }}</td></tr>
                </tbody>
              </table>
              <p v-if="story.after_wins.result.strength !== 'strong'" class="mt-2 max-w-2xl text-sm text-gray-600 dark:text-gray-400">A few big trades can swing these totals. Trade by trade, the difference is not steady enough to be sure it is a habit.</p>
            </div>

            <div v-else-if="habit.id === 'early'" class="overflow-x-auto">
              <table class="w-full max-w-2xl text-left text-sm">
                <thead class="table-head"><tr><th class="table-th px-3 py-2">Trade</th><th class="table-th px-3 py-2 text-right">You made</th><th class="table-th px-3 py-2 text-right">Best case, extra</th></tr></thead>
                <tbody class="text-gray-900 dark:text-white">
                  <tr v-for="trade in habit.trades" :key="trade.tradeId" class="border-t border-gray-200 dark:border-gray-700"><td class="px-3 py-2"><router-link :to="`/trades/${trade.tradeId}`" class="btn-link">{{ trade.symbol }}</router-link></td><td class="px-3 py-2 text-right text-mono-num">{{ signed(trade.actualProfit) }}</td><td class="px-3 py-2 text-right text-mono-num">{{ signed(trade.potentialAdditionalProfit?.optimal) }}</td></tr>
                </tbody>
              </table>
              <p class="mt-2 max-w-2xl text-sm text-gray-600 dark:text-gray-400">Best case means selling at the best price that came soon after you got out. Nobody can know that price at the time.</p>
            </div>
          </div>
        </li>
      </ul>
    </section>

    <!-- One day, on request -->
    <section v-if="story.trade_count" ref="daySection" class="scroll-mt-24">
      <button v-if="!dayOpen" type="button" class="btn-secondary btn-sm" @click="showDay('')">Look at a single day</button>
      <SessionActivityTimeline v-else :timeline="timeline" :loading="timelineLoading" :error="timelineError" @date-change="loadDay" @retry="loadDay(day)" @open-trade="id => router.push(`/trades/${id}`)" />
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ChevronDownIcon } from '@heroicons/vue/20/solid'
import api from '@/services/api'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { STATUS, bigPicture, episodeSentence, habits } from '@/utils/behaviorStory'
import SessionActivityTimeline from './SessionActivityTimeline.vue'

const props = defineProps({
  // { startDate, endDate, accounts }, already resolved to plain dates
  filters: { type: Object, required: true }
})
defineEmits(['open-settings', 'open-simulator'])

const router = useRouter()
const { formatTime } = useUserTimezone()
const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const money = value => formatCurrency(Number(value) || 0)
const signed = value => formatSignedCurrency(Number(value) || 0)
const format = { money, signed }

const story = ref(null)
const missed = ref(null)
const missedLoading = ref(false)
const loading = ref(false)
const initialLoading = ref(true)
const error = ref('')
const open = ref(new Set())
const episodeLimit = ref(5)
let request = 0

const query = (names, extra = {}) => {
  const { startDate, endDate, accounts } = props.filters
  const params = new URLSearchParams(extra)
  if (startDate) params.set(names[0], startDate)
  if (endDate) params.set(names[1], endDate)
  if (accounts) params.set('accounts', accounts)
  return params
}

async function load() {
  const id = ++request
  loading.value = true
  error.value = ''
  missed.value = null
  try {
    const { data } = await api.get(`/behavioral-analytics/story?${query(['startDate', 'endDate'])}`)
    if (id !== request) return
    story.value = data.data
    open.value = new Set(worst.value ? [worst.value.id] : [])
    loadMissed(id)
  } catch (e) {
    if (id !== request) return
    story.value = null
    error.value = e.response?.data?.message || 'We could not load your patterns.'
  } finally {
    if (id === request) {
      loading.value = false
      initialLoading.value = false
    }
  }
}

// Price lookups are slow the first time, so the rest of the page does not wait.
async function loadMissed(id) {
  missedLoading.value = true
  try {
    const { data } = await api.get(`/behavioral-analytics/loss-aversion/top-missed-trades?${query(['startDate', 'endDate'], { limit: 50 })}`)
    if (id === request) missed.value = data.data
  } catch {
    if (id === request) missed.value = null
  } finally {
    if (id === request) missedLoading.value = false
  }
}

const picture = computed(() => bigPicture(story.value, format))
const habitRows = computed(() => habits(story.value, missed.value, format).map(habit => {
  if (habit.id === 'early' && missedLoading.value) return { ...habit, answer: 'Checking what prices did after you sold...' }
  return { ...habit, expandable: Boolean(habit.tip || habit.comparison || habit.trades?.length) }
}))
const worst = computed(() => {
  const habit = habitRows.value.find(row => row.status === 'problem' && row.cost < 0)
  if (!picture.value.ready || !habit) return null
  const what = { chase: `jumping back in after a big loss, last on ${formatDay(story.value.chase.episodes[0]?.session_date)}`, after_wins: 'the trades you make right after a winning streak' }[habit.id]
  const net = story.value.win_loss.net_pnl
  return { id: habit.id, lead: `${what}. With everything else the same, skipping those trades would put you at ${signed(net - habit.cost)} instead of ${signed(net)}.` }
})
const shownEpisodes = computed(() => story.value.chase.episodes.slice(0, episodeLimit.value))
const bars = computed(() => {
  const { avg_win: win, avg_loss: loss } = story.value.win_loss
  const longest = Math.max(win, loss)
  return [
    { label: 'Average win', value: money(win), width: win / longest * 100, color: 'bg-green-600 dark:bg-green-500' },
    { label: 'Average loss', value: money(loss), width: loss / longest * 100, color: 'bg-red-600 dark:bg-red-500' }
  ]
})
const afterWinsRows = computed(() => {
  const facts = story.value.after_wins
  const size = ratio => `${ratio.toFixed(1)}x`
  return [
    { label: `Right after ${facts.streak_length}+ wins in a row`, count: facts.trade_count, size: size(facts.size_ratio), pnl: facts.net_pnl },
    { label: 'All other trades', count: facts.other_count, size: size(facts.other_size_ratio), pnl: facts.other_net_pnl }
  ]
})

const tone = value => value < 0 ? 'text-red-600 dark:text-red-400' : value > 0 ? 'text-green-700 dark:text-green-400' : 'text-gray-900 dark:text-white'
const formatDay = date => new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
const isOpen = id => open.value.has(id)
function toggle(id) {
  const next = new Set(open.value)
  if (!next.delete(id)) next.add(id)
  open.value = next
}
async function reveal(id) {
  open.value = new Set(open.value).add(id)
  await nextTick()
  document.getElementById(`habit-${id}`)?.scrollIntoView({ block: 'start' })
}

// The day view loads only when someone asks for it.
const dayOpen = ref(false)
const day = ref('')
const daySection = ref(null)
const timeline = ref(null)
const timelineLoading = ref(false)
const timelineError = ref('')
let dayRequest = 0

async function loadDay(date = '') {
  const id = ++dayRequest
  day.value = date
  timelineLoading.value = true
  timelineError.value = ''
  try {
    const { data } = await api.get(`/behavioral-analytics/session-timeline?${query(['start_date', 'end_date'], date ? { session_date: date } : {})}`)
    if (id !== dayRequest) return
    timeline.value = data.data
    day.value = data.data.session_date || ''
  } catch (e) {
    if (id === dayRequest) timelineError.value = e.response?.data?.error || 'We could not load this day.'
  } finally {
    if (id === dayRequest) timelineLoading.value = false
  }
}
async function showDay(date) {
  dayOpen.value = true
  const loaded = loadDay(date)
  await nextTick()
  daySection.value?.scrollIntoView({ block: 'start' })
  await loaded
}

watch(() => JSON.stringify(props.filters), () => {
  episodeLimit.value = 5
  load()
  if (dayOpen.value) loadDay()
}, { immediate: true })
</script>
