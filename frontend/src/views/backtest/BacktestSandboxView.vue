<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="flex flex-wrap items-center justify-between gap-3 mb-6" data-tour="backtest-chart-tools">
      <div class="flex items-center space-x-3">
        <button
          v-if="mode !== 'setup'"
          @click="exitSession"
          class="btn-ghost btn-sm"
          title="Back to session setup"
        >
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
          </svg>
        </button>
        <h1 class="heading-page">
          Backtest Sandbox
          <span v-if="sessionData" class="text-gray-500 dark:text-gray-400 font-medium">
            {{ sessionData.symbol }}
            <span class="text-sm">{{ sessionDateLabel }}</span>
          </span>
        </h1>
      </div>
      <div class="flex items-center space-x-2">
        <span
          v-if="mode === 'review'"
          class="badge-neutral"
        >
          Reviewing saved session
        </span>
        <span
          v-if="quotaChip"
          class="badge-primary"
        >
          {{ quotaChip }}
        </span>
      </div>
    </div>

    <!-- Initial loading -->
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Free quota exhausted -->
    <ProUpgradePrompt
      v-else-if="upgradeRequired"
      variant="card"
      description="You've used all of your free backtest sessions. Upgrade to Pro for unlimited symbol/day backtesting."
    />

    <!-- Setup: pick a session + saved sessions -->
    <template v-else-if="mode === 'setup'">
      <div class="card mb-6">
        <div class="card-body">
          <h2 class="heading-card mb-1">New Session</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mb-4">
            Pick a symbol and a past trading day, then trade it bar-by-bar with simulated orders.
            Fills execute at the close of the current 1-minute bar.
          </p>
          <form @submit.prevent="loadSessionData" class="flex flex-wrap items-end gap-3">
            <div>
              <label class="label">Instrument</label>
              <div class="flex h-11 rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden">
                <button
                  type="button"
                  @click="form.instrument = 'stock'"
                  class="h-full px-3 py-0 text-sm font-medium"
                  :class="form.instrument === 'stock' ? 'bg-primary-700 text-white' : 'bg-white text-gray-700 hover:bg-gray-50 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
                >
                  Stocks
                </button>
                <button
                  type="button"
                  @click="futuresAvailable && (form.instrument = 'future')"
                  :disabled="!futuresAvailable"
                  class="h-full px-3 py-0 text-sm font-medium border-l border-gray-300 dark:border-gray-600"
                  :class="form.instrument === 'future' ? 'bg-primary-700 text-white' : 'bg-white text-gray-700 hover:bg-gray-50 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed'"
                  :title="futuresAvailable ? '' : 'Requires a Databento API key on the server (DATABENTO_API_KEY)'"
                >
                  Futures
                </button>
              </div>
            </div>
            <div>
              <label class="label" for="backtest-symbol">Symbol</label>
              <input
                id="backtest-symbol"
                v-model="form.symbol"
                type="text"
                class="input w-32 uppercase"
                :placeholder="form.instrument === 'future' ? 'MNQ' : 'AAPL'"
                maxlength="16"
                required
              />
            </div>
            <div>
              <label class="label" for="backtest-date">Session date</label>
              <BaseDatePicker
                id="backtest-date"
                v-model="form.date"
                :max="maxSessionDate"
                required />
            </div>
            <button type="submit" class="btn-primary" :disabled="loading">
              <span v-if="loading">Loading...</span>
              <span v-else>Load Session</span>
            </button>
          </form>
          <p v-if="form.instrument === 'future'" class="text-xs text-gray-500 dark:text-gray-400 mt-3">
            Root or contract symbol (MNQ, ES, MNQM6...). Data: CME Globex continuous front-month,
            session runs 6:00 PM ET the prior evening through 5:00 PM ET.
          </p>
          <p v-if="error" class="text-sm text-red-600 dark:text-red-400 mt-3">{{ error }}</p>
        </div>
      </div>

      <div class="card">
        <div class="card-body">
          <h2 class="heading-card mb-4">Saved Sessions</h2>
          <div v-if="sessions.length === 0" class="text-center py-8">
            <p class="text-gray-500 dark:text-gray-400 text-sm">
              No saved sessions yet. Load a symbol and day above to run your first backtest.
            </p>
          </div>
          <div v-else class="overflow-x-auto">
            <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead class="table-head">
                <tr>
                  <th class="text-left table-th px-4 py-2">Symbol</th>
                  <th class="text-left table-th px-4 py-2">Session</th>
                  <th class="text-right table-th px-4 py-2">P&amp;L</th>
                  <th class="text-right table-th px-4 py-2">Trades</th>
                  <th class="text-right table-th px-4 py-2">Win Rate</th>
                  <th class="text-left table-th px-4 py-2">Saved</th>
                  <th class="text-right table-th px-4 py-2">Actions</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                <tr v-for="session in sessions" :key="session.id">
                  <td class="text-sm font-medium text-gray-900 dark:text-white px-4 py-3">
                    {{ session.symbol }}
                    <span
                      v-if="session.instrument_type === 'future'"
                      class="badge-neutral ml-1"
                    >
                      FUT
                    </span>
                  </td>
                  <td class="text-sm text-gray-700 dark:text-gray-300 px-4 py-3">{{ formatSessionDate(session.session_date) }}</td>
                  <td class="text-sm text-right tabular-nums px-4 py-3" :class="pnlClass(session.total_pnl)">
                    {{ formatSignedCurrency(session.total_pnl) }}
                  </td>
                  <td class="text-sm text-right tabular-nums text-gray-700 dark:text-gray-300 px-4 py-3">
                    {{ session.round_trips }}
                    <span class="text-gray-500 dark:text-gray-400">({{ session.wins }}W / {{ session.losses }}L)</span>
                  </td>
                  <td class="text-sm text-right tabular-nums text-gray-700 dark:text-gray-300 px-4 py-3">{{ winRateLabel(session) }}</td>
                  <td class="text-sm text-gray-500 dark:text-gray-400 px-4 py-3">{{ formatSavedAt(session.created_at) }}</td>
                  <td class="text-sm text-right whitespace-nowrap px-4 py-3">
                    <button @click="reviewSession(session)" class="btn-secondary mr-2 btn-sm">
                      Review
                    </button>
                    <button
                      v-if="confirmDeleteId !== session.id"
                      @click="confirmDeleteId = session.id"
                      class="text-xs text-gray-500 hover:text-red-600 dark:text-gray-400 dark:hover:text-red-400"
                    >
                      Delete
                    </button>
                    <button
                      v-else
                      @click="deleteSession(session)"
                      class="text-xs text-red-600 dark:text-red-400 font-medium"
                    >
                      Confirm delete
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </template>

    <!-- Playback -->
    <template v-else-if="sessionData">
      <!-- Chart card -->
      <div class="card mb-4">
        <div class="card-body">
          <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div class="segmented" role="group" aria-label="Chart timeframe">
              <button
                v-for="option in TIMEFRAMES"
                :key="option.seconds"
                type="button"
                class="segment"
                :class="timeframe === option.seconds ? 'segment-active' : ''"
                @click="timeframe = option.seconds"
              >
                {{ option.label }}
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-label mr-1">Draw</span>
              <div class="segmented" role="group" aria-label="Drawing tools">
                <button
                  v-for="tool in DRAWING_TOOLS"
                  :key="tool.key"
                  type="button"
                  class="segment"
                  :class="drawingTool === tool.key ? 'segment-active' : ''"
                  :title="tool.key === 'cursor' ? 'Select and move drawings' : `Draw ${tool.label.toLowerCase()} (Esc to cancel)`"
                  @click="drawingTool = tool.key"
                >
                  {{ tool.label }}
                </button>
              </div>
              <button
                type="button"
                class="btn-ghost btn-sm"
                :disabled="!selectedDrawingId"
                title="Delete selected drawing (Delete)"
                @click="chartRef?.deleteSelected()"
              >
                Delete
              </button>
              <button
                v-if="!confirmClearDrawings"
                type="button"
                class="btn-ghost btn-sm"
                :disabled="drawings.length === 0"
                @click="confirmClearDrawings = true"
              >
                Clear all
              </button>
              <button
                v-else
                type="button"
                class="btn-ghost btn-sm text-red-600 dark:text-red-400"
                @click="clearDrawings"
              >
                Confirm clear
              </button>
            </div>
          </div>
          <ChartStudiesMenu v-model="studies" class="mb-3" />
          <ReplayChart
            ref="chartRef"
            v-model:drawings="drawings"
            v-model:drawing-tool="drawingTool"
            :candles="bars"
            :warmup-candles="sessionData.warmup_candles || []"
            :fills="fills"
            :executed-fills="executedFills"
            :cursor="cursor"
            :trade="chartTrade"
            :display-offset-seconds="sessionData.session.display_offset_seconds"
            :studies="studies"
            :timeframe-seconds="timeframe"
            :session-anchor-offset-seconds="isFuturesSession ? FUTURES_SESSION_ANCHOR_SECONDS : 0"
            :height="480"
            @selection-change="selectedDrawingId = $event"
          />
          <p v-if="sessionData.warmup_session_date" class="text-xs text-gray-500 dark:text-gray-400 mt-2">
            Bars before this session are from {{ formatSessionDate(sessionData.warmup_session_date) }}, shown for context
            and indicator history. Orders only fill on this session's bars.
          </p>
          <div class="mt-4">
            <ReplayControls
              :playing="playing"
              :at-end="atEnd"
              :speed="speed"
              :speed-options="SPEED_OPTIONS"
              :cursor="cursor"
              :bar-count="bars.length"
              @toggle="engine.toggle"
              @step-back="engine.stepBack"
              @step-forward="engine.stepForward"
              @set-speed="engine.setSpeed"
              @seek="engine.seek"
              @jump-to-entry="engine.jumpToEntry"
              @jump-to-exit="engine.jumpToExit"
            />
          </div>
        </div>
      </div>

      <!-- Order ticket (sandbox mode only) -->
      <div v-if="mode === 'sandbox'" class="card mb-4">
        <div class="card-body">
          <div class="flex flex-wrap items-end gap-4">
            <div>
              <label class="label" for="backtest-quantity">{{ isFuturesSession ? 'Contracts' : 'Shares' }}</label>
              <input
                id="backtest-quantity"
                v-model.number="orderQuantity"
                type="number"
                min="1"
                step="1"
                class="input w-28"
              />
            </div>
            <span
              v-if="isFuturesSession"
              class="badge bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 mb-2.5"
            >
              {{ sessionData.symbol }} &middot; ${{ sessionData.multiplier }}/pt
            </span>
            <div class="flex items-center gap-2">
              <button
                @click="placeOrder('buy')"
                :disabled="!canTrade"
                class="btn-primary"
                title="Buy (B)"
              >
                Buy
              </button>
              <button
                @click="placeOrder('sell')"
                :disabled="!canTrade"
                class="btn-danger"
                title="Sell / Short (S)"
              >
                Sell
              </button>
              <button
                @click="flattenPosition"
                :disabled="!canTrade || stats.position === 0"
                class="btn-secondary"
                title="Flatten (F)"
              >
                Flatten
              </button>
            </div>
            <div class="ml-auto text-right">
              <p class="text-label">Current price</p>
              <p class="font-semibold text-gray-900 dark:text-white tabular-nums">
                {{ currentBar ? formatCurrency(currentBar.close) : '--' }}
              </p>
            </div>
          </div>
          <p v-if="!canTrade" class="text-xs text-gray-500 dark:text-gray-400 mt-3">
            Scrub forward past your last fill to place orders. Orders always execute at the current bar.
          </p>
          <p v-else class="text-xs text-gray-500 dark:text-gray-400 mt-3">
            Keyboard: B to buy, S to sell, F to flatten, Space to play/pause, arrows to step.
          </p>
        </div>
      </div>

      <!-- Running stats -->
      <div class="card mb-4">
        <div class="card-body">
          <ReplayStatsBar
            :stats="stats"
            :current-time="currentTime"
            :timezone="sessionData.session.timezone"
          />
        </div>
      </div>

      <!-- Save (sandbox) / summary (review) -->
      <div v-if="mode === 'sandbox'" class="card">
        <div class="card-body">
          <h2 class="heading-card mb-1">Save Session</h2>
          <p class="text-sm text-gray-500 dark:text-gray-400 mb-4">
            {{ fills.length === 0
              ? 'Place at least one order to save this session.'
              : 'Saves your fills and results so you can review this run later.' }}
          </p>
          <textarea
            v-model="notes"
            rows="2"
            class="input w-full mb-3"
            placeholder="Notes about this run (setup tested, rules followed, observations)..."
            maxlength="5000"
          ></textarea>
          <div class="flex items-center gap-3">
            <button
              @click="saveSession"
              :disabled="fills.length === 0 || saving"
              class="btn-primary"
            >
              <span v-if="saving">Saving...</span>
              <span v-else>{{ stats.position !== 0 ? 'Flatten & Save' : 'Save Session' }}</span>
            </button>
            <p v-if="stats.position !== 0" class="text-xs text-gray-500 dark:text-gray-400">
              Your open position will be closed at the current bar before saving.
            </p>
          </div>
          <p v-if="saveError" class="text-sm text-red-600 dark:text-red-400 mt-3">{{ saveError }}</p>
          <p v-if="saveSuccess" class="text-sm text-green-700 dark:text-green-400 mt-3">
            Session saved. Use the back arrow to start another run or review past sessions.
          </p>
        </div>
      </div>

      <div v-else-if="reviewedSession" class="card">
        <div class="card-body">
          <h2 class="heading-card mb-4">Session Result</h2>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div>
              <dt class="text-label">Total P&amp;L</dt>
              <dd class="font-semibold tabular-nums" :class="pnlClass(reviewedSession.total_pnl)">
                {{ formatSignedCurrency(reviewedSession.total_pnl) }}
              </dd>
            </div>
            <div>
              <dt class="text-label">Round Trips</dt>
              <dd class="font-medium text-gray-900 dark:text-white tabular-nums">{{ reviewedSession.round_trips }}</dd>
            </div>
            <div>
              <dt class="text-label">Wins / Losses</dt>
              <dd class="font-medium text-gray-900 dark:text-white tabular-nums">
                {{ reviewedSession.wins }}W / {{ reviewedSession.losses }}L
              </dd>
            </div>
            <div>
              <dt class="text-label">Fills</dt>
              <dd class="font-medium text-gray-900 dark:text-white tabular-nums">{{ fills.length }}</dd>
            </div>
          </div>
          <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700 flex flex-wrap items-center gap-3">
            <button
              type="button"
              class="btn-secondary btn-sm"
              :disabled="!chartDirty || savingChart"
              @click="saveChartState"
            >
              <span v-if="savingChart">Saving...</span>
              <span v-else>Save chart</span>
            </button>
            <p class="text-xs text-gray-500 dark:text-gray-400">
              {{ chartDirty ? 'Drawings or indicators changed since this session was saved.' : 'Drawings and indicators are saved with this session.' }}
            </p>
            <p v-if="chartSaveError" class="text-xs text-red-600 dark:text-red-400">{{ chartSaveError }}</p>
          </div>
          <div v-if="reviewedSession.notes" class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
            <p class="text-label mb-1">Notes</p>
            <p class="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{{ reviewedSession.notes }}</p>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import api from '@/services/api'
import { useReplayEngine } from '@/composables/useReplayEngine'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { TIMEFRAMES, createStudy, normalizeStudies } from '@/utils/chartIndicators'
import { DRAWING_TOOLS, normalizeDrawings } from '@/utils/chartDrawings'
import ReplayChart from '@/components/replay/ReplayChart.vue'
import ChartStudiesMenu from '@/components/replay/ChartStudiesMenu.vue'
import ReplayControls from '@/components/replay/ReplayControls.vue'
import ReplayStatsBar from '@/components/replay/ReplayStatsBar.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'

const engine = useReplayEngine()
const {
  bars, fills, cursor, playing, speed, executedFills,
  stats, currentBar, currentTime, atEnd, SPEED_OPTIONS
} = engine

const { formatCurrency } = useCurrencyFormatter()

// 'setup' | 'sandbox' | 'review'
const mode = ref('setup')
const loading = ref(false)
const initialLoading = ref(true)
const error = ref(null)
const upgradeRequired = ref(false)
const sessionData = ref(null)
const quota = ref(null)

const form = reactive({ symbol: '', date: '', instrument: 'stock' })
const sessions = ref([])
const confirmDeleteId = ref(null)

const orderQuantity = ref(100)
const notes = ref('')
const saving = ref(false)
const saveError = ref(null)
const saveSuccess = ref(false)
const reviewedSession = ref(null)

// Chart layout: timeframe + indicator studies persist as the user's default
// (synced UI preference); drawings belong to a session and save with it.
const CHART_PREFS_KEY = 'backtestChartPreferences'
// VWAP resets at 18:00 ET for a futures Globex session (6h before midnight)
const FUTURES_SESSION_ANCHOR_SECONDS = 6 * 3600
const VALID_TIMEFRAMES = new Set(TIMEFRAMES.map((option) => option.seconds))
const uiPreferencesStore = useUiPreferencesStore()

function defaultStudies() {
  const vwapStudy = createStudy('vwap')
  return [vwapStudy, createStudy('volume', {}, [vwapStudy])]
}

function readChartPrefs() {
  try {
    const raw = localStorage.getItem(CHART_PREFS_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object') {
      return {
        timeframe: VALID_TIMEFRAMES.has(parsed.timeframe) ? parsed.timeframe : 60,
        studies: Array.isArray(parsed.studies) ? normalizeStudies(parsed.studies) : defaultStudies()
      }
    }
  } catch {
    // fall through to defaults
  }
  return { timeframe: 60, studies: defaultStudies() }
}

function writeChartPrefs() {
  const value = { timeframe: timeframe.value, studies: studies.value }
  try {
    localStorage.setItem(CHART_PREFS_KEY, JSON.stringify(value))
  } catch {
    // storage unavailable; preference just won't persist
  }
  uiPreferencesStore.notifyChanged(CHART_PREFS_KEY, value)
}

const initialPrefs = readChartPrefs()
const timeframe = ref(initialPrefs.timeframe)
const studies = ref(initialPrefs.studies)
const drawings = ref([])
const drawingTool = ref('cursor')
const selectedDrawingId = ref(null)
const confirmClearDrawings = ref(false)
const chartRef = ref(null)
const chartDirty = ref(false)
const savingChart = ref(false)
const chartSaveError = ref(null)
let applyingChartState = false

const maxSessionDate = computed(() => {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
  return yesterday.toISOString().split('T')[0]
})

const sessionDateLabel = computed(() =>
  sessionData.value?.session?.date ? formatSessionDate(sessionData.value.session.date) : ''
)

const quotaChip = computed(() => {
  if (!quota.value || quota.value.unlimited) return null
  return `${quota.value.remaining} free ${quota.value.remaining === 1 ? 'session' : 'sessions'} left`
})

const futuresAvailable = computed(() => quota.value?.futures_available === true)

const isFuturesSession = computed(() => sessionData.value?.instrument_type === 'future')

// Minimal trade-shaped object so the chart (tick-size price format) and the
// engine (P&L multiplier) treat futures sessions correctly
const chartTrade = computed(() => {
  if (!sessionData.value) return null
  return {
    instrument_type: sessionData.value.instrument_type || 'stock',
    multiplier: sessionData.value.multiplier || 1,
    tick_size: sessionData.value.tick_size || null
  }
})

// Orders may only be placed with the cursor at or past the last fill; scrubbed
// back in time, the buttons lock so runs stay chronologically honest.
const canTrade = computed(() => {
  if (!currentBar.value) return false
  const lastFill = fills.value[fills.value.length - 1]
  return !lastFill || currentBar.value.time >= lastFill.time
})

function formatSessionDate(dateStr) {
  const [year, month, day] = String(dateStr).split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

function formatSavedAt(value) {
  return value ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''
}

function formatSignedCurrency(value) {
  const num = Number(value) || 0
  const formatted = formatCurrency(Math.abs(num))
  return num < 0 ? `-${formatted}` : `+${formatted}`
}

function pnlClass(value) {
  const num = Number(value) || 0
  if (num > 0) return 'text-green-700 dark:text-green-400'
  if (num < 0) return 'text-red-600 dark:text-red-400'
  return 'text-gray-900 dark:text-white'
}

function winRateLabel(session) {
  const total = session.wins + session.losses
  return total > 0 ? `${Math.round((session.wins / total) * 100)}%` : '--'
}

function startPlayback(payload, savedFills) {
  sessionData.value = payload
  if (payload.quota) quota.value = payload.quota
  engine.load({
    candles: payload.candles,
    fills: savedFills || [],
    trade: {
      instrument_type: payload.instrument_type || 'stock',
      multiplier: payload.multiplier || 1,
      tick_size: payload.tick_size || null
    }
  })
  if (!savedFills || savedFills.length === 0) {
    // Skip most of the overnight/premarket: start a few bars before the
    // 09:30 ET regular open. Equity sessions start 04:00 ET (5.5h earlier);
    // futures Globex sessions start 18:00 ET the prior evening (15.5h earlier).
    const hoursToOpen = payload.instrument_type === 'future' ? 15.5 : 5.5
    const openTs = payload.session.from_ts + hoursToOpen * 3600
    const openIndex = payload.candles.findIndex((bar) => bar.time >= openTs)
    if (openIndex > 0) engine.seek(Math.max(0, openIndex - 5))
  }
}

function buildChartState() {
  return {
    timeframe: timeframe.value,
    studies: studies.value.map(({ id, type, params, color }) => ({ id, type, params, color })),
    drawings: drawings.value
  }
}

// Swap in a layout without it counting as a user edit (dirty / preference)
function applyChartLayout({ timeframe: nextTimeframe, studies: nextStudies, drawings: nextDrawings }) {
  applyingChartState = true
  timeframe.value = nextTimeframe
  studies.value = nextStudies
  drawings.value = nextDrawings
  drawingTool.value = 'cursor'
  selectedDrawingId.value = null
  confirmClearDrawings.value = false
  chartDirty.value = false
  chartSaveError.value = null
  // Pre-flush watchers run before nextTick resolves; release the guard after
  nextTick(() => {
    applyingChartState = false
  })
}

function applySavedChartState(state) {
  if (!state || typeof state !== 'object') {
    applyChartLayout({ ...readChartPrefs(), drawings: [] })
    return
  }
  applyChartLayout({
    timeframe: VALID_TIMEFRAMES.has(state.timeframe) ? state.timeframe : 60,
    studies: normalizeStudies(state.studies),
    drawings: normalizeDrawings(state.drawings)
  })
}

watch([timeframe, studies], () => {
  if (applyingChartState) return
  if (mode.value === 'review') chartDirty.value = true
  else writeChartPrefs()
}, { deep: true })

watch(drawings, () => {
  confirmClearDrawings.value = false
  if (!applyingChartState && mode.value === 'review') chartDirty.value = true
}, { deep: true })

function clearDrawings() {
  drawings.value = []
  selectedDrawingId.value = null
  confirmClearDrawings.value = false
}

async function saveChartState() {
  if (!reviewedSession.value || savingChart.value) return
  savingChart.value = true
  chartSaveError.value = null
  try {
    const response = await api.put(`/backtest/sessions/${reviewedSession.value.id}/chart-state`, {
      chart_state: buildChartState()
    })
    reviewedSession.value = { ...reviewedSession.value, chart_state: response.data.chart_state }
    chartDirty.value = false
  } catch (err) {
    chartSaveError.value = err.response?.data?.error || 'Failed to save chart'
  } finally {
    savingChart.value = false
  }
}

async function loadSessionData() {
  loading.value = true
  error.value = null
  try {
    const response = await api.get('/backtest/session-data', {
      params: {
        symbol: form.symbol.trim().toUpperCase(),
        date: form.date,
        instrument: form.instrument
      }
    })
    notes.value = ''
    saveError.value = null
    saveSuccess.value = false
    mode.value = 'sandbox'
    applyChartLayout({ ...readChartPrefs(), drawings: [] })
    startPlayback(response.data, [])
  } catch (err) {
    if (err.response?.status === 403 && err.response.data?.upgrade_required) {
      upgradeRequired.value = true
    } else if (err.response?.status === 429) {
      error.value = err.response.data?.error || 'Rate limit reached. Please try again shortly.'
    } else {
      error.value = err.response?.data?.error || 'Failed to load session data'
    }
  } finally {
    loading.value = false
  }
}

async function reviewSession(session) {
  loading.value = true
  error.value = null
  try {
    const response = await api.get(`/backtest/sessions/${session.id}`)
    reviewedSession.value = response.data.saved_session
    mode.value = 'review'
    applySavedChartState(response.data.saved_session.chart_state)
    startPlayback(response.data, response.data.saved_session.fills)
  } catch (err) {
    error.value = err.response?.data?.error || 'Failed to load saved session'
  } finally {
    loading.value = false
  }
}

function placeOrder(action) {
  if (!canTrade.value || mode.value !== 'sandbox') return
  const quantity = Math.floor(Math.abs(Number(orderQuantity.value)))
  if (!quantity) return
  saveSuccess.value = false
  fills.value = [
    ...fills.value,
    { time: currentBar.value.time, price: Number(currentBar.value.close), quantity, action }
  ]
}

// Flatten closes the exact open size, so it builds its own fill instead of
// going through the ticket's share quantity
function flattenPosition() {
  if (!canTrade.value || stats.value.position === 0) return
  const action = stats.value.position > 0 ? 'sell' : 'buy'
  fills.value = [
    ...fills.value,
    {
      time: currentBar.value.time,
      price: Number(currentBar.value.close),
      quantity: Math.abs(stats.value.position),
      action
    }
  ]
}

async function saveSession() {
  if (fills.value.length === 0 || saving.value) return
  engine.pause()
  if (stats.value.position !== 0) flattenPosition()

  saving.value = true
  saveError.value = null
  try {
    await api.post('/backtest/sessions', {
      symbol: sessionData.value.symbol,
      session_date: sessionData.value.session.date,
      instrument_type: sessionData.value.instrument_type || 'stock',
      fills: fills.value,
      notes: notes.value.trim() || null,
      chart_state: buildChartState()
    })
    saveSuccess.value = true
    await loadSessions()
  } catch (err) {
    saveError.value = err.response?.data?.error || 'Failed to save session'
  } finally {
    saving.value = false
  }
}

async function deleteSession(session) {
  try {
    await api.delete(`/backtest/sessions/${session.id}`)
    sessions.value = sessions.value.filter((s) => s.id !== session.id)
  } catch (err) {
    error.value = err.response?.data?.error || 'Failed to delete session'
  } finally {
    confirmDeleteId.value = null
  }
}

async function loadSessions() {
  const response = await api.get('/backtest/sessions')
  sessions.value = response.data.sessions || []
}

async function loadQuota() {
  try {
    const response = await api.get('/backtest/quota')
    quota.value = response.data
  } catch {
    quota.value = null
  }
}

function exitSession() {
  engine.pause()
  mode.value = 'setup'
  sessionData.value = null
  reviewedSession.value = null
  saveSuccess.value = false
  saveError.value = null
  error.value = null
  applyChartLayout({ ...readChartPrefs(), drawings: [] })
}

function handleKeydown(event) {
  const target = event.target
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable) return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (mode.value === 'setup') return
  if (event.code === 'Space') {
    event.preventDefault()
    engine.toggle()
  } else if (event.code === 'ArrowRight') {
    event.preventDefault()
    engine.stepForward()
  } else if (event.code === 'ArrowLeft') {
    event.preventDefault()
    engine.stepBack()
  } else if (mode.value === 'sandbox' && event.code === 'KeyB') {
    placeOrder('buy')
  } else if (mode.value === 'sandbox' && event.code === 'KeyS') {
    placeOrder('sell')
  } else if (mode.value === 'sandbox' && event.code === 'KeyF') {
    flattenPosition()
  }
}

onMounted(async () => {
  try {
    await Promise.all([loadSessions(), loadQuota()])
  } catch (err) {
    error.value = err.response?.data?.error || 'Failed to load backtest sessions'
  } finally {
    initialLoading.value = false
  }
  window.addEventListener('keydown', handleKeydown)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
})
</script>
