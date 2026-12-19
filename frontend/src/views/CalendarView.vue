<template>
  <div class="content-wrapper py-8">
    <!-- Guided onboarding: step 5 of tour -->
    <OnboardingCard
      v-if="authStore.onboardingStep === 5"
      :step="5"
      :total-steps="5"
      :next-step="6"
      title="Performance Calendar"
      description="See your P&L at a glance. Green days, red days, and everything in between."
      cta-label="Review your trades"
      cta-route="trades"
    />

    <div class="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="heading-page">Trading Calendar</h1>
        <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
          View your trading performance by date
        </p>
      </div>
      
      <div class="flex flex-wrap items-center justify-end gap-2 sm:gap-4">
        <button
          v-if="!showRValue"
          type="button"
          data-testid="calendar-pnl-toggle"
          class="inline-flex items-center gap-1.5 rounded-md border border-primary-200 bg-primary-50 px-3 py-1.5 text-xs font-medium text-primary-700 transition-colors hover:bg-primary-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 dark:border-primary-800 dark:bg-primary-900/20 dark:text-primary-300 dark:hover:bg-primary-900/35 dark:focus-visible:ring-offset-gray-900"
          :aria-label="`Currently showing ${pnlTypeLabel}. Switch to ${alternatePnlTypeLabel}.`"
          :title="`Switch to ${alternatePnlTypeLabel}`"
          @click="togglePnlType"
        >
          {{ pnlTypeLabel }}
          <ArrowsRightLeftIcon class="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <!-- R-Value Toggle -->
        <button
          @click="toggleRValue"
          class="px-3 py-1.5 text-xs font-medium rounded-md transition-colors"
          :class="showRValue ? 'bg-primary-700 text-white hover:bg-primary-800' : 'bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'"
        >
          {{ showRValue ? `Show ${pnlTypeLabel} (${currencySymbol})` : 'Show R-Value' }}
        </button>

        <!-- Year Navigation -->
        <button @click="changeYear(-1)" class="btn-icon">
          <ChevronLeftIcon class="h-5 w-5" />
        </button>
        <span class="text-lg font-medium text-gray-900 dark:text-white">{{ currentYear }}</span>
        <button @click="changeYear(1)" class="btn-icon">
          <ChevronRightIcon class="h-5 w-5" />
        </button>
      </div>
    </div>

    <!-- Full page spinner only on initial load -->
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Content with optional refresh indicator -->
    <div v-else class="relative">
      <!-- Subtle refresh indicator -->
      <div v-if="loading" class="absolute top-0 right-0 z-10">
        <div class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700">
          <div class="spinner spinner-xs"></div>
          <span class="text-xs text-gray-600 dark:text-gray-400">Updating...</span>
        </div>
      </div>
      <!-- Expanded Month View -->
      <div v-if="expandedMonth" ref="expandedMonthContainer" class="mb-8">
        <div class="card">
          <div class="card-body">
            <div class="mb-6 flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
              <div class="flex items-center space-x-2">
                <button @click="changeMonth(-1)" class="btn-icon" title="Previous month">
                  <ChevronLeftIcon class="h-5 w-5" />
                </button>
                <h2 class="heading-section min-w-[180px] text-center">
                  {{ format(expandedMonth, 'MMMM yyyy') }}
                </h2>
                <button @click="changeMonth(1)" class="btn-icon" title="Next month">
                  <ChevronRightIcon class="h-5 w-5" />
                </button>
              </div>
              <div class="flex flex-col gap-3 sm:flex-row sm:items-stretch xl:justify-end">
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <component
                    :is="showRValue ? 'div' : 'button'"
                    :type="showRValue ? undefined : 'button'"
                    data-testid="calendar-pnl-card"
                    class="card card-mobile-safe min-w-[210px] w-full bg-primary-50 text-left dark:bg-primary-900/15"
                    :class="showRValue ? 'cursor-default' : 'cursor-pointer transition-all hover:border-primary-300 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 dark:hover:border-primary-700 dark:focus-visible:ring-offset-gray-900'"
                    :aria-label="showRValue ? undefined : `Currently showing ${pnlTypeLabel}. Switch to ${alternatePnlTypeLabel}.`"
                    :title="showRValue ? undefined : `Switch to ${alternatePnlTypeLabel}`"
                    @click="!showRValue && togglePnlType()"
                  >
                    <span class="card-body block">
                      <span class="text-data-secondary block truncate">
                        {{ format(expandedMonth, 'MMMM') }} {{ showRValue ? 'R-Value' : pnlTypeLabel }}
                      </span>
                      <span class="mt-1 block stat-value whitespace-nowrap" :class="pnlClass(monthlyTotal)">
                        {{ showRValue ? formatRValue(monthlyTotal) : formatCurrency(monthlyTotal) }}
                      </span>
                      <span class="mt-2 block text-xs text-gray-500 dark:text-gray-400">
                        {{ showRValue ? 'Performance in R' : pnlTypeDescription }}
                      </span>
                    </span>
                  </component>
                  <div class="card card-mobile-safe min-w-[210px] bg-gray-100 dark:bg-gray-800/60">
                    <div class="card-body">
                      <dt class="text-data-secondary truncate">
                        Avg Initial Risk
                      </dt>
                      <dd class="mt-1 stat-value whitespace-nowrap text-gray-900 dark:text-white">
                        {{ monthlyRiskTradeCount > 0 ? formatCurrency(monthlyAvgRiskAmount) : 'N/A' }}
                      </dd>
                      <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                        {{ monthlyRiskTradeCount > 0
                          ? `${monthlyRiskTradeCount} ${monthlyRiskTradeCount === 1 ? 'trade' : 'trades'} with stop loss`
                          : 'No stop-loss data this month' }}
                      </div>
                    </div>
                  </div>
                  <div class="card card-mobile-safe min-w-[210px] bg-primary-100/60 dark:bg-primary-900/25">
                    <div class="card-body">
                      <dt class="text-data-secondary truncate">
                        Year To Date
                      </dt>
                      <dd class="mt-1 stat-value whitespace-nowrap" :class="pnlClass(ytdTotal)">
                        {{ formatCurrency(ytdTotal) }}
                      </dd>
                      <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                        {{ pnlTypeLabel }} through {{ format(expandedMonth, 'MMMM') }}
                      </div>
                    </div>
                  </div>
                </div>
                <button @click="closeExpandedMonth" class="btn-secondary self-start sm:self-center xl:self-start">
                  Close
                </button>
              </div>
            </div>

            <!-- Calendar Grid. Weekend columns appear only when the month has
                 weekend-dated activity (forex/crypto), so totals always match
                 the visible days. -->
            <div class="grid gap-1 mb-2" :class="expandedMonthShowsWeekends ? 'grid-cols-8' : 'grid-cols-6'">
              <div v-for="day in expandedMonthDayLabels" :key="day"
                class="text-center text-xs font-medium text-gray-500 dark:text-gray-400 py-2">
                {{ day }}
              </div>
              <div class="text-center text-xs font-medium text-gray-500 dark:text-gray-400 py-2">
                {{ showRValue ? 'Week R' : `Week ${pnl_type === 'net' ? 'Net' : 'Gross'} P/L` }}
              </div>
            </div>
            <div v-for="(week, weekIndex) in expandedMonthWeekdays" :key="weekIndex" class="grid gap-1 mb-1" :class="expandedMonthShowsWeekends ? 'grid-cols-8' : 'grid-cols-6'">
              <div v-for="(day, dayIndex) in week.days" :key="dayIndex"
                class="border border-gray-200 dark:border-gray-700 rounded-lg p-2 sm:p-3 min-h-[70px] sm:min-h-[80px] cursor-pointer hover:brightness-95 transition-all"
                :class="getDayClass(day)"
                :style="getDayStyle(day)"
                @click="day.date && day.trades > 0 ? selectDay(day) : null">
                <div v-if="day.date">
                  <div class="text-xs sm:text-sm font-medium" :class="getDayTextColor(day)">
                    {{ day.date.getDate() }}
                  </div>
                  <div v-if="day.pnl !== undefined && day.trades > 0" class="mt-1">
                    <p class="text-xs sm:text-sm font-semibold truncate" :class="getDayPnlTextColor(day)">
                      {{ showRValue ? formatRValue(day.rValue || 0) : formatCurrency(getDayDisplayPnl(day), { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
                    </p>
                    <p class="text-xs" :class="getDaySubTextColor(day)">
                      {{ day.trades }} {{ day.trades === 1 ? 'trade' : 'trades' }}
                    </p>
                  </div>
                </div>
              </div>
              <!-- Week P/L or R-Value Column -->
              <div class="flex items-center justify-center border border-gray-200 dark:border-gray-700 rounded-lg p-2 sm:p-3 bg-gray-50 dark:bg-gray-800">
                <p class="text-xs sm:text-sm font-semibold" :class="pnlClass(getWeekTotal(week))">
                  {{ showRValue ? formatRValue(week.weekRValue || 0) : formatCurrency(getWeekTotal(week), { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Yearly Overview -->
      <div class="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-4 gap-4">
        <div v-for="month in yearlyCalendar" :key="month.key" class="card">
          <div class="card-body p-4">
            <div class="flex justify-between items-center mb-3">
              <h3 class="heading-card">
                {{ format(month.date, 'MMMM') }}
              </h3>
              <button @click="expandMonth(month.date)" class="btn-link">
                Open
              </button>
            </div>

            <!-- Mini Calendar -->
            <div class="grid grid-cols-7 gap-0.5 text-xs">
              <div v-for="day in ['S', 'M', 'T', 'W', 'T', 'F', 'S']" :key="day"
                class="text-center text-gray-400 dark:text-gray-500 pb-1">
                {{ day }}
              </div>
              <div v-for="(day, index) in month.days" :key="index"
                class="aspect-square flex items-center justify-center rounded"
                :class="getMiniDayClass(day)"
                :style="getMiniDayStyle(day)">
                <span v-if="day.date" class="font-medium">{{ day.date.getDate() }}</span>
              </div>
            </div>

          </div>
        </div>
      </div>
    </div>

    <!-- Day Trades Modal -->
    <div v-if="selectedDay" class="modal-overlay overflow-y-auto">
      <div role="dialog" aria-modal="true"
        class="modal-panel mx-auto p-6 duration-300 w-full p-6"
        :class="isModalExpanded ? 'top-4 w-full max-w-6xl h-[calc(100vh-2rem)]' : 'top-20 w-full max-w-2xl'">
        <div class="h-full flex flex-col">
          <div class="flex justify-between items-center mb-4">
            <h3 class="modal-title">
              Trades for {{ format(selectedDay.date, 'MMMM d, yyyy') }}
            </h3>
            <div class="flex items-center space-x-2">
              <button
                @click="isModalExpanded = !isModalExpanded"
                class="btn-ghost btn-sm"
                :title="isModalExpanded ? 'Collapse' : 'Expand'">
                <ArrowsPointingInIcon v-if="isModalExpanded" class="h-5 w-5" />
                <ArrowsPointingOutIcon v-else class="h-5 w-5" />
              </button>
              <button @click="selectedDay = null; isModalExpanded = false" class="btn-ghost btn-sm">
                <XMarkIcon class="h-6 w-6" />
              </button>
            </div>
          </div>

          <div class="space-y-3 overflow-y-auto flex-1" :class="isModalExpanded ? '' : 'max-h-96'">
            <div v-for="(contrib, index) in selectedDayContributions" :key="contrib.trade_id + '-' + index"
              class="p-4 border border-gray-200 dark:border-gray-700 rounded-lg cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              @click="navigateToTrade(contrib.trade_id)">
              <div class="flex justify-between items-start">
                <div>
                  <div class="flex items-center space-x-2 flex-wrap gap-y-1">
                    <h4 class="heading-card">{{ contrib.symbol }}</h4>
                    <span class="badge"
                      :class="[
                        contrib.side === 'long'
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                          : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                      ]">
                      {{ contrib.side }}
                    </span>
                    <span v-if="contrib.is_partial" class="badge-neutral">
                      {{ (contrib.exit_count || 1) > 1 ? `Partial exits (${contrib.exit_count})` : 'Partial exit' }}
                    </span>
                    <span v-else class="badge-neutral">
                      Trade
                    </span>
                  </div>
                  <p v-if="contrib.is_partial && (contrib.exit_count || 1) > 1" class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    {{ contrib.exit_count }} exits from same trade
                  </p>
                </div>
                <div class="text-right">
                  <p class="font-semibold" :class="pnlClass(getContributionDisplayPnl(contrib))">
                    {{ showRValue && contrib.r_value != null ? formatRValue(contrib.r_value) : formatCurrency(getContributionDisplayPnl(contrib)) }}
                  </p>
                  <p v-if="showRValue && contrib.r_value == null && !contrib.is_partial" class="text-xs text-gray-400">
                    No R data
                  </p>
                  <p v-else-if="showRValue && contrib.is_partial" class="text-xs text-gray-400">
                    Partial
                  </p>
                  <p v-if="contrib.risk_amount != null" class="text-xs text-gray-500 dark:text-gray-400">
                    Risk {{ formatCurrency(contrib.risk_amount) }}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700 flex-shrink-0">
            <div class="flex justify-between items-center">
              <span class="font-medium text-gray-900 dark:text-white">{{ showRValue ? 'Total R for day:' : `Total ${pnlTypeLabel} for day:` }}</span>
              <span class="font-bold text-lg" :class="pnlClass(selectedDayTotal)">
                {{ showRValue ? formatRValue(selectedDayTotalRValue) : formatCurrency(selectedDayTotal) }}
              </span>
            </div>
            <div v-if="selectedDayRiskTradeCount > 0" class="mt-2 flex justify-between items-center text-sm text-gray-500 dark:text-gray-400">
              <span>Avg initial risk</span>
              <span>{{ formatCurrency(selectedDayAvgRiskAmount) }} across {{ selectedDayRiskTradeCount }} {{ selectedDayRiskTradeCount === 1 ? 'trade' : 'trades' }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { pnlClass } from '@/utils/metricTone'
import { ref, computed, onMounted, watch, nextTick } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import OnboardingCard from '@/components/onboarding/OnboardingCard.vue'
import { useAuthStore } from '@/stores/auth'

const authStore = useAuthStore()
import { format, startOfYear, endOfYear, eachMonthOfInterval, startOfMonth, endOfMonth, eachDayOfInterval, getDay, isSameMonth, addMonths } from 'date-fns'
import { ChevronLeftIcon, ChevronRightIcon, XMarkIcon, ArrowsPointingOutIcon, ArrowsPointingInIcon, ArrowsRightLeftIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatR } from '@/utils/rFormat'

const { formatCurrency, currencySymbol } = useCurrencyFormatter()

const { selectedAccount } = useGlobalAccountFilter()

const router = useRouter()
const route = useRoute()

const loading = ref(true)
const initialLoading = ref(true) // Track initial load separately to preserve scroll on refresh
const calendarData = ref(new Map()) // Map of date string -> daily net/gross P&L, R, and risk metrics
const dayContributions = ref([]) // Execution-level contributions for selected day (from /analytics/calendar/day)
const expandedMonth = ref(null)
// Initialize year from route query, localStorage, or current year (in that order)
const getInitialYear = () => {
  // First check route query
  if (route.query.year) {
    const queryYear = parseInt(route.query.year)
    if (!isNaN(queryYear) && queryYear >= 1900 && queryYear <= 2100) {
      return queryYear
    }
  }
  // Then check localStorage
  const savedYear = localStorage.getItem('calendar_year')
  if (savedYear) {
    const parsedYear = parseInt(savedYear)
    if (!isNaN(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100) {
      return parsedYear
    }
  }
  // Default to current year
  return new Date().getFullYear()
}
const tourMonth = authStore.onboardingStep === 5 ? startOfMonth(new Date()) : null
const currentYear = ref(tourMonth ? tourMonth.getFullYear() : getInitialYear())
const selectedDay = ref(null)
const expandedMonthContainer = ref(null)
const isModalExpanded = ref(false)
const showRValue = ref(false)
const saved_pnl_type = localStorage.getItem('calendar_pnl_type')
const pnl_type = ref(saved_pnl_type === 'gross' ? 'gross' : 'net')
const pnlTypeLabel = computed(() => pnl_type.value === 'net' ? 'Net P&L' : 'Gross P&L')
const alternatePnlTypeLabel = computed(() => pnl_type.value === 'net' ? 'Gross P&L' : 'Net P&L')
const pnlTypeDescription = computed(() => pnl_type.value === 'net'
  ? 'After commissions and fees'
  : 'Before commissions and fees')

function toggleRValue() {
  showRValue.value = !showRValue.value
}

function togglePnlType() {
  pnl_type.value = pnl_type.value === 'net' ? 'gross' : 'net'
  localStorage.setItem('calendar_pnl_type', pnl_type.value)
}

// Helper to get calendar data for a date
function getCalendarDataForDate(date) {
  if (!date) return { trades: 0, pnl: 0, gross_pnl: 0, rValue: 0, riskAmount: 0, riskTradeCount: 0 }
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const dateKey = `${year}-${month}-${day}`
  return calendarData.value.get(dateKey) || { trades: 0, pnl: 0, gross_pnl: 0, rValue: 0, riskAmount: 0, riskTradeCount: 0 }
}

// Day detail shows execution-level contributions (from API), not getTradesForDate

// Helper to get total P&L for a date
function getPnlForDate(date) {
  return getDayDisplayPnl(getCalendarDataForDate(date))
}

function getDayDisplayPnl(day) {
  return pnl_type.value === 'gross'
    ? (parseFloat(day?.gross_pnl) || 0)
    : (parseFloat(day?.pnl) || 0)
}

function getContributionDisplayPnl(contribution) {
  return pnl_type.value === 'gross'
    ? (parseFloat(contribution?.gross_pnl ?? contribution?.pnl) || 0)
    : (parseFloat(contribution?.pnl) || 0)
}

const yearlyCalendar = computed(() => {
  const start = startOfYear(new Date(currentYear.value, 0, 1))
  const end = endOfYear(new Date(currentYear.value, 0, 1))
  const months = eachMonthOfInterval({ start, end })

  return months.map(monthDate => {
    const monthStart = startOfMonth(monthDate)
    const monthEnd = endOfMonth(monthDate)
    const days = generateMonthDays(monthStart, monthEnd)
    
    return {
      key: format(monthDate, 'yyyy-MM'),
      date: monthDate,
      days
    }
  })
})

const expandedMonthDays = computed(() => {
  if (!expandedMonth.value) return []
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return generateMonthDays(monthStart, monthEnd)
})

const expandedMonthWeeks = computed(() => {
  if (!expandedMonth.value) return []
  const days = expandedMonthDays.value
  const weeks = []
  
  for (let i = 0; i < days.length; i += 7) {
    const weekDays = days.slice(i, i + 7)
    const weekPnl = weekDays.reduce((sum, day) => {
      if (day.pnl !== undefined) {
        return sum + day.pnl
      }
      return sum
    }, 0)
    const week_gross_pnl = weekDays.reduce((sum, day) => {
      if (day.gross_pnl !== undefined) {
        return sum + day.gross_pnl
      }
      return sum
    }, 0)
    
    weeks.push({
      days: weekDays,
      weekPnl,
      week_gross_pnl
    })
  }
  
  return weeks
})

const expandedMonthWeekdays = computed(() => {
  if (!expandedMonth.value) return []
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  const allDays = eachDayOfInterval({ start: monthStart, end: monthEnd })

  const weeks = []
  let currentWeek = { days: [], weekPnl: 0, week_gross_pnl: 0, weekRValue: 0 }

  for (const date of allDays) {
    const dayOfWeek = getDay(date) // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
    const weekLength = expandedMonthShowsWeekends.value ? 7 : 5

    // Skip weekends unless this month has weekend-dated trades
    if (!expandedMonthShowsWeekends.value && (dayOfWeek === 0 || dayOfWeek === 6)) {
      // If we hit Sunday and have accumulated weekdays, finish the week
      if (dayOfWeek === 0 && currentWeek.days.length > 0) {
        // Pad to 5 days if needed (for partial weeks)
        while (currentWeek.days.length < 5) {
          currentWeek.days.push({ date: null })
        }
        weeks.push(currentWeek)
        currentWeek = { days: [], weekPnl: 0, week_gross_pnl: 0, weekRValue: 0 }
      }
      continue
    }

    // Weekend-inclusive weeks run Mon..Sun; Sunday closes the week after it is added.

    // If it's Monday and we already have days, start a new week
    if (dayOfWeek === 1 && currentWeek.days.length > 0) {
      // Pad to the week length if needed (for partial weeks)
      while (currentWeek.days.length < weekLength) {
        currentWeek.days.push({ date: null })
      }
      weeks.push(currentWeek)
      currentWeek = { days: [], weekPnl: 0, week_gross_pnl: 0, weekRValue: 0 }
    }

    // Add padding for the first week if it doesn't start on Monday
    if (weeks.length === 0 && currentWeek.days.length === 0 && dayOfWeek !== 1) {
      const offset = dayOfWeek === 0 ? 6 : dayOfWeek - 1
      for (let i = 0; i < offset; i++) {
        currentWeek.days.push({ date: null })
      }
    }

    // Get calendar data using optimized lookup
    const dayData = getCalendarDataForDate(date)

    currentWeek.days.push({
      date,
      trades: dayData.trades,
      pnl: dayData.trades > 0 ? dayData.pnl : undefined,
      gross_pnl: dayData.trades > 0 ? dayData.gross_pnl : undefined,
      rValue: dayData.trades > 0 ? dayData.rValue : undefined
    })

    if (dayData.trades > 0) {
      currentWeek.weekPnl += dayData.pnl
      currentWeek.week_gross_pnl += dayData.gross_pnl
      currentWeek.weekRValue += dayData.rValue || 0
    }

    if (expandedMonthShowsWeekends.value && dayOfWeek === 0) {
      weeks.push(currentWeek)
      currentWeek = { days: [], weekPnl: 0, week_gross_pnl: 0, weekRValue: 0 }
    }
  }

  // Add any remaining days as the last week
  if (currentWeek.days.length > 0) {
    const weekLength = expandedMonthShowsWeekends.value ? 7 : 5
    while (currentWeek.days.length < weekLength) {
      currentWeek.days.push({ date: null })
    }
    weeks.push(currentWeek)
  }

  return weeks
})

// Forex and crypto close on Saturdays/Sundays. Hiding those days would make the
// month total disagree with the visible cells, so show them when they have trades.
const expandedMonthShowsWeekends = computed(() => {
  if (!expandedMonth.value) return false
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return eachDayOfInterval({ start: monthStart, end: monthEnd }).some(date => {
    const dow = getDay(date)
    return (dow === 0 || dow === 6) && getCalendarDataForDate(date).trades > 0
  })
})

const expandedMonthDayLabels = computed(() =>
  expandedMonthShowsWeekends.value
    ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
)

const selectedDayContributions = computed(() => dayContributions.value)

// Total P&L for selected day = sum of execution contributions (matches calendar)
const selectedDayTotalPnl = computed(() => {
  return selectedDayContributions.value.reduce((sum, c) => sum + (parseFloat(c.pnl) || 0), 0)
})

const selectedDayTotalGrossPnl = computed(() => {
  return selectedDayContributions.value.reduce(
    (sum, c) => sum + (parseFloat(c.gross_pnl ?? c.pnl) || 0),
    0
  )
})

function sumCalendarMetric(startDate, endDate, metric) {
  const days = eachDayOfInterval({ start: startDate, end: endDate })
  return days.reduce((sum, date) => {
    const value = getCalendarDataForDate(date)[metric]
    return sum + (parseFloat(value) || 0)
  }, 0)
}

const expandedMonthTrades = computed(() => {
  if (!expandedMonth.value) return []
  // Calculate monthly P&L from calendar data
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  const monthDays = eachDayOfInterval({ start: monthStart, end: monthEnd })
  return monthDays.map(date => {
    const data = getCalendarDataForDate(date)
    return {
      date: date.toISOString().split('T')[0],
      trades: data.trades,
      pnl: data.pnl,
      gross_pnl: data.gross_pnl
    }
  }).filter(day => day.trades > 0)
})

const monthlyPnl = computed(() => {
  if (!expandedMonth.value) return 0
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(monthStart, monthEnd, 'pnl')
})

const monthlyGrossPnl = computed(() => {
  if (!expandedMonth.value) return 0
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(monthStart, monthEnd, 'gross_pnl')
})

const monthlyRValue = computed(() => {
  if (!expandedMonth.value) return 0
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(monthStart, monthEnd, 'rValue')
})

const monthlyRiskAmount = computed(() => {
  if (!expandedMonth.value) return 0
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(monthStart, monthEnd, 'riskAmount')
})

const monthlyRiskTradeCount = computed(() => {
  if (!expandedMonth.value) return 0
  const monthStart = startOfMonth(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(monthStart, monthEnd, 'riskTradeCount')
})

const monthlyAvgRiskAmount = computed(() => {
  if (!monthlyRiskTradeCount.value) return 0
  return monthlyRiskAmount.value / monthlyRiskTradeCount.value
})

const ytdPnl = computed(() => {
  if (!expandedMonth.value) return 0
  const yearStart = startOfYear(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(yearStart, monthEnd, 'pnl')
})

const ytdGrossPnl = computed(() => {
  if (!expandedMonth.value) return 0
  const yearStart = startOfYear(expandedMonth.value)
  const monthEnd = endOfMonth(expandedMonth.value)
  return sumCalendarMetric(yearStart, monthEnd, 'gross_pnl')
})

const ytdTotal = computed(() => pnl_type.value === 'gross' ? ytdGrossPnl.value : ytdPnl.value)

// Returns P&L or R-value based on toggle
const monthlyTotal = computed(() => {
  if (showRValue.value) return monthlyRValue.value
  return pnl_type.value === 'gross' ? monthlyGrossPnl.value : monthlyPnl.value
})

// Total R-value for selected day
const selectedDayTotalRValue = computed(() => {
  return selectedDayContributions.value.reduce((sum, c) => sum + (parseFloat(c.r_value) || 0), 0)
})

const selectedDayTotalRiskAmount = computed(() => {
  return selectedDayContributions.value.reduce((sum, c) => sum + (parseFloat(c.risk_amount) || 0), 0)
})

const selectedDayRiskTradeCount = computed(() => {
  return selectedDayContributions.value.reduce((count, c) => count + (c.risk_amount != null ? 1 : 0), 0)
})

const selectedDayAvgRiskAmount = computed(() => {
  if (!selectedDayRiskTradeCount.value) return 0
  return selectedDayTotalRiskAmount.value / selectedDayRiskTradeCount.value
})

// Returns P&L or R-value total for selected day based on toggle
const selectedDayTotal = computed(() => {
  if (showRValue.value) return selectedDayTotalRValue.value
  return pnl_type.value === 'gross' ? selectedDayTotalGrossPnl.value : selectedDayTotalPnl.value
})


function generateMonthDays(monthStart, monthEnd) {
  const days = []
  const startPadding = getDay(monthStart)

  // Add padding for days before month starts
  for (let i = 0; i < startPadding; i++) {
    days.push({ date: null })
  }

  // Add all days of the month using optimized lookup
  const monthDays = eachDayOfInterval({ start: monthStart, end: monthEnd })
  for (const date of monthDays) {
    const dayData = getCalendarDataForDate(date)

    days.push({
      date,
      trades: dayData.trades,
      pnl: dayData.trades > 0 ? dayData.pnl : undefined,
      gross_pnl: dayData.trades > 0 ? dayData.gross_pnl : undefined,
      rValue: dayData.trades > 0 ? dayData.rValue : undefined
    })
  }

  return days
}

function getDayClass(day) {
  if (!day.date) return ''
  if (day.pnl === undefined) return 'bg-gray-50 dark:bg-gray-800'
  return '' // Style handled by getDayStyle
}

function getDayStyle(day) {
  if (!day.date || day.pnl === undefined) return {}

  // Flat color scheme - no intensity-based shading
  if (getDayDisplayPnl(day) >= 0) {
    return { backgroundColor: 'rgb(34, 197, 94)' } // green-500
  } else {
    return { backgroundColor: 'rgb(239, 68, 68)' } // red-500
  }
}

function getDayTextColor(day) {
  if (!day.date || day.pnl === undefined) return 'text-gray-900 dark:text-white'
  // White text on colored backgrounds
  return 'text-white'
}

function getDayPnlTextColor(day) {
  if (!day.date || day.pnl === undefined) return pnlClass(getDayDisplayPnl(day))
  // White bold text on colored backgrounds
  return 'text-white font-bold'
}

function getDaySubTextColor(day) {
  if (!day.date || day.pnl === undefined) return 'text-gray-500 dark:text-gray-400'
  // Slightly transparent white on colored backgrounds
  return 'text-white/80'
}

function getMiniDayClass(day) {
  if (!day.date) return ''
  if (day.pnl === undefined) return ''
  return 'text-white' // Color handled by getMiniDayStyle
}

function getMiniDayStyle(day) {
  if (!day.date || day.pnl === undefined) return {}

  // Flat color scheme - no intensity-based shading
  if (getDayDisplayPnl(day) >= 0) {
    return { backgroundColor: 'rgb(34, 197, 94)' } // green-500
  } else {
    return { backgroundColor: 'rgb(239, 68, 68)' } // red-500
  }
}

async function expandMonth(monthDate) {
  expandedMonth.value = monthDate
  // Save to localStorage for persistence across navigation
  try {
    localStorage.setItem('calendar_expanded_month', monthDate.toISOString())
    localStorage.setItem('calendar_expanded_year', currentYear.value.toString())
  } catch (e) {
    console.warn('Failed to save expanded month to localStorage:', e)
  }

  // Scroll to the top of the page after DOM updates
  await nextTick()
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function closeExpandedMonth() {
  expandedMonth.value = null
  // Clear from localStorage
  try {
    localStorage.removeItem('calendar_expanded_month')
    localStorage.removeItem('calendar_expanded_year')
  } catch (e) {
    console.warn('Failed to clear expanded month from localStorage:', e)
  }
}

async function selectDay(day) {
  selectedDay.value = day
  if (day.date) {
    await fetchTradesForDate(day.date)
  }
}

function changeYear(direction) {
  currentYear.value += direction
  // Keep expanded month open if it exists, just update to same month in new year
  if (expandedMonth.value) {
    const currentMonth = expandedMonth.value.getMonth()
    expandedMonth.value = new Date(currentYear.value, currentMonth, 1)
  }
  selectedDay.value = null

  // Save to localStorage and update URL for back button support
  localStorage.setItem('calendar_year', currentYear.value.toString())
  router.replace({ query: { ...route.query, year: currentYear.value } })
  // watch(currentYear) triggers fetchCalendarData() automatically
}

function changeMonth(direction) {
  if (!expandedMonth.value) return
  const newDate = addMonths(expandedMonth.value, direction)
  const newYear = newDate.getFullYear()

  expandedMonth.value = startOfMonth(newDate)
  selectedDay.value = null

  if (newYear !== currentYear.value) {
    currentYear.value = newYear
    localStorage.setItem('calendar_year', currentYear.value.toString())
    router.replace({ query: { ...route.query, year: currentYear.value } })
    // watch(currentYear) triggers fetchCalendarData() automatically
  } else {
    localStorage.setItem('calendar_expanded_month', expandedMonth.value.toISOString())
    localStorage.setItem('calendar_expanded_year', currentYear.value.toString())
  }
}


function formatRValue(num) {
  return formatR(parseFloat(num) || 0)
}

function getWeekTotal(week) {
  if (showRValue.value) return week.weekRValue || 0
  return pnl_type.value === 'gross'
    ? (week.week_gross_pnl || 0)
    : (week.weekPnl || 0)
}

function navigateToTrade(tradeId) {
  // Save current state to localStorage before navigating
  localStorage.setItem('calendar_year', currentYear.value.toString())
  if (expandedMonth.value) {
    localStorage.setItem('calendar_expanded_month', expandedMonth.value.toISOString())
    localStorage.setItem('calendar_expanded_year', currentYear.value.toString())
  }
  router.push(`/trades/${tradeId}`)
}

const CALENDAR_CACHE_TTL_MS = 60 * 1000
const calendarYearCache = new Map()
const calendarDayCache = new Map()
let calendarFetchSeq = 0
let dayFetchSeq = 0

function getCalendarCacheKey(year) {
  const uid = authStore.user?.id
  if (!uid) return null
  return `${uid}|${selectedAccount.value || 'all'}|${year}`
}

function getDayCacheKey(dateKey) {
  const uid = authStore.user?.id
  if (!uid) return null
  return `${uid}|${selectedAccount.value || 'all'}|${dateKey}`
}

async function fetchCalendarData() {
  const seq = ++calendarFetchSeq
  const yearKey = getCalendarCacheKey(currentYear.value)
  const cachedYear = yearKey ? calendarYearCache.get(yearKey) : null
  if (cachedYear && Date.now() - cachedYear.fetchedAt < CALENDAR_CACHE_TTL_MS) {
    calendarData.value = new Map(cachedYear.data)
    initialLoading.value = false
  }

  loading.value = true
  try {
    const params = {
      year: currentYear.value
    }
    // Apply global account filter
    if (selectedAccount.value) {
      params.accounts = selectedAccount.value
    }
    const response = await api.get('/analytics/calendar', { params })
    if (seq !== calendarFetchSeq) return
    
    // Convert array to Map for O(1) lookup
    const dataMap = new Map()
    if (response.data.calendar) {
      for (const day of response.data.calendar) {
        dataMap.set(day.trade_date, {
          trades: parseInt(day.trades) || 0,
          pnl: parseFloat(day.daily_pnl) || 0,
          gross_pnl: parseFloat(day.daily_gross_pnl ?? day.daily_pnl) || 0,
          rValue: parseFloat(day.daily_r_value) || 0,
          riskAmount: parseFloat(day.daily_risk_amount) || 0,
          riskTradeCount: parseInt(day.risk_trade_count) || 0
        })
      }
    }
    calendarData.value = dataMap
    if (yearKey) {
      calendarYearCache.set(yearKey, { data: new Map(dataMap), fetchedAt: Date.now() })
    }

    // First visit with no explicit year choice: an empty current year greets
    // the user with twelve blank months. Anchor to the most recent year that
    // actually has trades instead.
    await anchorToLatestTradeYear()
  } catch (error) {
    console.error('Failed to fetch calendar data:', error)
  } finally {
    if (seq === calendarFetchSeq) {
      loading.value = false
      initialLoading.value = false
    }
  }
}

let attemptedDataAnchor = false
async function anchorToLatestTradeYear() {
  if (attemptedDataAnchor) return
  attemptedDataAnchor = true

  const userChoseYear = Boolean(route.query.year || localStorage.getItem('calendar_year'))
  if (userChoseYear || calendarData.value.size > 0) return

  try {
    const params = { limit: 1 }
    if (selectedAccount.value) {
      params.accounts = selectedAccount.value
    }
    const response = await api.get('/trades', { params })
    const trades = response.data.trades || response.data
    const lastTradeDate = trades?.[0]?.trade_date
    const lastTradeYear = lastTradeDate ? parseInt(String(lastTradeDate).slice(0, 4)) : null

    if (lastTradeYear && lastTradeYear !== currentYear.value) {
      // watch(currentYear) triggers fetchCalendarData() automatically
      currentYear.value = lastTradeYear
    }
  } catch (error) {
    console.error('Failed to anchor calendar to latest trade year:', error)
  }
}

// Fetch trades for a specific date (cached + stale-response guarded)
async function fetchTradesForDate(date) {
  if (!date) return []

  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const dateKey = `${year}-${month}-${day}`
  const seq = ++dayFetchSeq

  const dayKey = getDayCacheKey(dateKey)
  const cachedDay = dayKey ? calendarDayCache.get(dayKey) : null
  if (cachedDay && Date.now() - cachedDay.fetchedAt < CALENDAR_CACHE_TTL_MS) {
    dayContributions.value = cachedDay.contributions
    return dayContributions.value
  }

  // Clear previous day's contributions immediately so stale trades never flash
  dayContributions.value = []

  // Fetch execution-level contributions for this date (matches calendar P&L)
  try {
    const params = { date: dateKey }
    if (selectedAccount.value) {
      params.accounts = selectedAccount.value
    }
    const response = await api.get('/analytics/calendar/day', { params })
    if (seq !== dayFetchSeq) return []
    const contributions = response.data.contributions || []
    dayContributions.value = contributions
    if (dayKey) {
      if (calendarDayCache.size > 100) calendarDayCache.clear()
      calendarDayCache.set(dayKey, { contributions, fetchedAt: Date.now() })
    }
    return dayContributions.value
  } catch (error) {
    if (seq === dayFetchSeq) {
      console.error('Failed to fetch day contributions:', error)
      dayContributions.value = []
    }
    return []
  }
}


onMounted(() => {
  // Sync URL with current year if it came from localStorage (not from route query)
  if (!route.query.year || parseInt(route.query.year) !== currentYear.value) {
    router.replace({ query: { ...route.query, year: currentYear.value } })
  }

  if (tourMonth) {
    expandedMonth.value = tourMonth
    fetchCalendarData()
    return
  }

  // Restore expanded month from localStorage if it exists and matches current year
  try {
    const savedMonth = localStorage.getItem('calendar_expanded_month')
    const savedYear = localStorage.getItem('calendar_expanded_year')

    if (savedMonth && savedYear) {
      const year = parseInt(savedYear)
      // Restore if it matches the current year being viewed
      if (year === currentYear.value) {
        expandedMonth.value = new Date(savedMonth)
      } else {
        // Clear stale expanded month data (but keep calendar_year)
        localStorage.removeItem('calendar_expanded_month')
        localStorage.removeItem('calendar_expanded_year')
      }
    }
  } catch (e) {
    console.warn('Failed to restore expanded month from localStorage:', e)
  }

  fetchCalendarData()
})

watch(currentYear, () => {
  fetchCalendarData()
})

// Watch for route query changes (handles browser back/forward buttons)
watch(() => route.query.year, (newYear) => {
  if (newYear) {
    const parsedYear = parseInt(newYear)
    if (!isNaN(parsedYear) && parsedYear !== currentYear.value) {
      currentYear.value = parsedYear
      localStorage.setItem('calendar_year', parsedYear.toString())
      // Restore expanded month if it matches the new year
      const savedMonth = localStorage.getItem('calendar_expanded_month')
      const savedYear = localStorage.getItem('calendar_expanded_year')
      if (savedMonth && savedYear && parseInt(savedYear) === parsedYear) {
        expandedMonth.value = new Date(savedMonth)
      } else {
        expandedMonth.value = null
      }
      selectedDay.value = null
    }
  }
})

// Watch for global account filter changes
watch(selectedAccount, () => {
  console.log('Calendar: Global account filter changed to:', selectedAccount.value || 'All Accounts')
  fetchCalendarData()
})
</script>
