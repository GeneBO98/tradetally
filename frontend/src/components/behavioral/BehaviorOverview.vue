<template>
  <div v-if="initialLoading" class="flex justify-center py-12"><div class="spinner spinner-lg"></div></div>
  <div v-else-if="!overview" class="callout-danger flex items-center justify-between gap-3" role="alert">
    <span>{{ error || 'Loading again...' }}</span><button type="button" class="btn-link" @click="load">Try again</button>
  </div>
  <div v-else-if="!overview.trade_count" class="card">
    <p class="card-body text-sm text-gray-700 dark:text-gray-300">No closed trades in this period.</p>
  </div>

  <div v-else class="space-y-4" :aria-busy="loading" :class="{ 'opacity-60': loading }">
    <section class="card" aria-labelledby="big-losses-title">
      <div class="card-body">
        <h2 id="big-losses-title" class="heading-card">After a big loss</h2>
        <p class="mt-2 max-w-3xl text-base text-gray-900 dark:text-white" data-testid="big-losses">{{ bigLossSentence(losses, formatDay) }}</p>
        <dl v-if="losses.trade_count" class="mt-5 grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
          <div v-for="fact in lossFacts" :key="fact.label">
            <dt class="text-sm text-gray-600 dark:text-gray-400">{{ fact.label }}</dt>
            <dd class="mt-1 stat-value" :class="fact.tone || 'text-gray-900 dark:text-white'">{{ fact.value }}</dd>
            <dd class="mt-0.5 text-sm text-gray-600 dark:text-gray-400">{{ fact.note }}</dd>
          </div>
        </dl>
        <div class="mt-5 flex flex-wrap items-baseline gap-x-6 gap-y-2 border-t border-gray-200 pt-4 text-sm dark:border-gray-700">
          <button v-if="losses.trade_count" type="button" class="btn-link" @click="$emit('open-patterns')">See each one</button>
          <details class="text-gray-600 dark:text-gray-400">
            <summary class="cursor-pointer">What counts as a revenge trade?</summary>
            <p class="mt-2 max-w-3xl">{{ losses.rule }} Timing alone cannot tell us why you took a trade. <button type="button" class="btn-link" @click="$emit('open-settings')">Change how strict this is</button></p>
          </details>
        </div>
      </div>
    </section>

    <section class="card" aria-labelledby="style-title">
      <div class="card-body">
        <h2 id="style-title" class="heading-card">How you trade</h2>
        <p class="mt-2 max-w-3xl text-base text-gray-900 dark:text-white" data-testid="style">{{ styleSentence(overview) }}</p>

        <div class="mt-5 grid gap-8 lg:grid-cols-[3fr_2fr] lg:gap-12">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-sm">
              <caption class="sr-only">Trades by how long you held them</caption>
              <thead class="table-head">
                <tr>
                  <th scope="col" class="table-th px-3 py-2">Held for</th>
                  <th scope="col" class="table-th px-3 py-2 text-right sm:w-2/5 sm:text-left">Trades</th>
                  <th scope="col" class="table-th px-3 py-2 text-right">Won</th>
                  <th scope="col" class="table-th px-3 py-2 text-right">Result</th>
                </tr>
              </thead>
              <tbody class="text-gray-900 dark:text-white">
                <tr v-for="band in bands" :key="band.hold_time" class="border-t border-gray-200 dark:border-gray-700">
                  <td class="px-3 py-2 sm:whitespace-nowrap">
                    <router-link v-if="band.trade_count" :to="band.to" class="btn-link" :aria-label="`View trades held ${band.label.toLowerCase()}`">{{ band.label }}</router-link>
                    <span v-else class="text-gray-600 dark:text-gray-400">{{ band.label }}</span>
                  </td>
                  <td class="px-3 py-2">
                    <span class="flex items-center justify-end gap-3">
                      <span class="hidden h-2 flex-1 rounded-full sm:block bg-gray-200 dark:bg-gray-700" aria-hidden="true"><span class="block h-2 rounded-full bg-primary-600 dark:bg-primary-500" :style="{ width: `${band.share}%` }"></span></span>
                      <span class="text-right text-mono-num sm:w-20">{{ band.trade_count }} <span class="hidden sm:inline text-gray-600 dark:text-gray-400">({{ band.percent }})</span></span>
                    </span>
                  </td>
                  <td class="px-3 py-2 text-right text-mono-num">{{ band.won }}</td>
                  <td class="px-3 py-2 text-right font-semibold text-mono-num" :class="band.trade_count ? tone(band.net_pnl) : ''">{{ band.trade_count ? signed(band.net_pnl) : '-' }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="countNote(overview)" class="mt-3 text-sm text-gray-600 dark:text-gray-400">{{ countNote(overview) }}</p>
          </div>

          <dl class="divide-y divide-gray-200 self-start dark:divide-gray-700">
            <div v-for="fact in styleFacts" :key="fact.label" class="flex items-start justify-between gap-6 py-3 first:pt-0 last:pb-0">
              <dt class="text-sm text-gray-900 dark:text-white">{{ fact.label }}<span class="block text-gray-600 dark:text-gray-400">{{ fact.note }}</span></dt>
              <dd class="whitespace-nowrap text-right font-semibold text-mono-num text-gray-900 dark:text-white">{{ fact.value }}</dd>
            </div>
          </dl>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import api from '@/services/api'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { HOLD_LABELS, bigLossSentence, countNote, duration, outOf100, plural, styleSentence } from '@/utils/behaviorStory'

const props = defineProps({
  // { startDate, endDate, accounts }, already resolved to plain dates
  filters: { type: Object, required: true }
})
defineEmits(['open-patterns', 'open-settings'])

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const money = value => formatCurrency(Number(value) || 0)
const signed = value => formatSignedCurrency(Number(value) || 0)
const tone = value => value < 0 ? 'text-red-600 dark:text-red-400' : value > 0 ? 'text-green-700 dark:text-green-400' : 'text-gray-900 dark:text-white'
const formatDay = date => new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

const overview = ref(null)
const loading = ref(false)
const initialLoading = ref(true)
const error = ref('')
let request = 0

const scope = computed(() => Object.fromEntries(Object.entries(props.filters).filter(([, value]) => value)))

async function load() {
  const id = ++request
  loading.value = true
  error.value = ''
  try {
    const { data } = await api.get(`/behavioral-analytics/overview?${new URLSearchParams(scope.value)}`)
    if (id === request) overview.value = data.data
  } catch (e) {
    if (id !== request) return
    overview.value = null
    error.value = e.response?.data?.message || 'We could not load your overview.'
  } finally {
    if (id === request) {
      loading.value = false
      initialLoading.value = false
    }
  }
}

const losses = computed(() => overview.value.big_losses)
const lossFacts = computed(() => {
  const facts = losses.value
  return [
    { label: 'Revenge trades', value: facts.trade_count, note: `of ${plural(overview.value.trade_count, 'closed trade')}` },
    { label: 'Lost money', value: `${facts.lost_count} of ${facts.trade_count}`, note: 'counting each trade once' },
    { label: 'Combined result', value: signed(facts.follow_up_pnl), note: 'after fees', tone: tone(facts.follow_up_pnl) },
    { label: 'Back in after', value: facts.first_reentry_minutes == null ? '-' : duration(facts.first_reentry_minutes), note: 'typical wait before the first one' }
  ]
})

const bands = computed(() => overview.value.style.hold_bands.map(band => {
  const share = band.trade_count / overview.value.trade_count * 100
  return {
    ...band,
    share,
    label: HOLD_LABELS[band.hold_time],
    percent: share > 0 && share < 1 ? '<1%' : `${Math.round(share)}%`,
    won: band.win_rate == null ? '-' : `${outOf100(band.win_rate)}%`,
    to: { path: '/trades', query: { ...scope.value, status: 'closed', holdTime: band.hold_time } }
  }
}))
const styleFacts = computed(() => {
  const { style, win_loss: result, trade_count: count } = overview.value
  const facts = [{
    label: 'Trades per active day',
    value: style.trades_per_active_day.toFixed(1),
    note: `${plural(count, 'trade')} on ${plural(style.active_days, 'day')}`
  }]
  if (style.usual_size != null) {
    facts.push({ label: 'Usual position size', value: money(style.usual_size), note: `Half your trades are between ${money(style.low_size)} and ${money(style.high_size)}` })
  }
  if (result.break_even_win_rate != null) {
    facts.push(
      { label: 'Average win', value: money(result.avg_win), note: `against an average loss of ${money(result.avg_loss)}` },
      { label: 'Trades won', value: `${outOf100(result.win_rate)}%`, note: `You need ${outOf100(result.break_even_win_rate)}% to break even at these sizes` }
    )
  }
  return facts
})

watch(() => JSON.stringify(props.filters), load, { immediate: true })
</script>
