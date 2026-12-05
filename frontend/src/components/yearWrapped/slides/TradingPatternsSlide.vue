<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-2">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Trading Rhythm
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white">
          Your {{ data.year }} patterns
        </h2>
      </div>

      <div v-if="hasPatternData" class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-left wr-cascade">
        <!-- Most Profitable Day -->
        <div v-if="data.patterns?.bestDayOfWeek" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Best Day of Week</div>
          <div class="text-2xl sm:text-3xl font-bold text-white">
            {{ data.patterns.bestDayOfWeek.day }}
          </div>
          <div class="text-sm text-white/60 tabular-nums">
            <span :class="data.patterns.bestDayOfWeek.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'" class="font-semibold">
              {{ formatSignedCurrency(data.patterns.bestDayOfWeek.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
            across {{ data.patterns.bestDayOfWeek.count }} trades
          </div>
        </div>

        <!-- Most Traded Day (only show if different from best day, or as fallback) -->
        <div
          v-if="data.patterns?.mostTradedDay && data.patterns.mostTradedDay.day !== data.patterns?.bestDayOfWeek?.day"
          class="wr-card rounded-xl p-5 space-y-1.5"
        >
          <div class="text-xs uppercase tracking-wider text-white/55">Busiest Day</div>
          <div class="text-2xl sm:text-3xl font-bold text-white">
            {{ data.patterns.mostTradedDay.day }}
          </div>
          <div class="text-sm text-white/60 tabular-nums">
            {{ data.patterns.mostTradedDay.count }} trades logged
          </div>
        </div>

        <!-- Most Active Hour (in user's timezone) -->
        <div v-if="data.patterns?.mostTradedHour" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Peak Trading Hour</div>
          <div class="text-2xl sm:text-3xl font-bold text-primary-400 tabular-nums">
            {{ formatHour(data.patterns.mostTradedHour.hour) }}
          </div>
          <div class="text-sm text-white/60 tabular-nums">
            {{ data.patterns.mostTradedHour.count }} entries
            <span v-if="timezoneLabel" class="text-white/40">({{ timezoneLabel }})</span>
          </div>
        </div>

        <!-- Favorite Strategy -->
        <div v-if="data.patterns?.favoriteStrategy" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Go-To Strategy</div>
          <div class="text-xl sm:text-2xl font-bold text-white truncate">
            {{ data.patterns.favoriteStrategy.name }}
          </div>
          <div class="text-sm text-white/60 tabular-nums">
            {{ data.patterns.favoriteStrategy.count }} trades
            <span
              :class="data.patterns.favoriteStrategy.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
              class="font-semibold ml-1"
            >
              {{ formatSignedCurrency(data.patterns.favoriteStrategy.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
          </div>
        </div>

        <!-- Best Setup -->
        <div v-if="data.patterns?.bestSetup" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Top Setup</div>
          <div class="text-xl sm:text-2xl font-bold text-white truncate">
            {{ data.patterns.bestSetup.name }}
          </div>
          <div class="text-sm text-white/60 tabular-nums">
            {{ data.patterns.bestSetup.count }} trades
            <span
              :class="data.patterns.bestSetup.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
              class="font-semibold ml-1"
            >
              {{ formatSignedCurrency(data.patterns.bestSetup.totalPnL, { minimumFractionDigits: 0, maximumFractionDigits: 0 }) }}
            </span>
          </div>
        </div>

        <!-- Average Hold Time -->
        <div v-if="data.patterns?.avgHoldTimeHours !== null && data.patterns?.avgHoldTimeHours !== undefined" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Average Hold Time</div>
          <div class="text-2xl sm:text-3xl font-bold text-primary-400 tabular-nums">
            {{ formatHoldTime(data.patterns.avgHoldTimeHours) }}
          </div>
          <div class="text-sm text-white/60">per closed trade</div>
        </div>
      </div>

      <div v-else class="text-white/50">
        Not enough data to show patterns
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()

const hasPatternData = computed(() => {
  const p = props.data.patterns
  return p?.mostTradedDay || p?.bestDayOfWeek || p?.mostTradedHour || p?.favoriteStrategy || p?.bestSetup || p?.avgHoldTimeHours !== null
})

const timezoneLabel = computed(() => {
  const tz = props.data.patterns?.timezone
  if (!tz) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date())
    return parts.find(p => p.type === 'timeZoneName')?.value || tz
  } catch {
    return tz
  }
})

function formatHour(hour) {
  if (hour === 0) return '12 AM'
  if (hour === 12) return '12 PM'
  if (hour < 12) return `${hour} AM`
  return `${hour - 12} PM`
}

function formatHoldTime(hours) {
  if (hours < 1) {
    const minutes = Math.max(1, Math.round(hours * 60))
    return `${minutes}m`
  }
  if (hours < 24) {
    const h = Math.floor(hours)
    const m = Math.round((hours - h) * 60)
    return m === 0 ? `${h}h` : `${h}h ${m}m`
  }
  const days = (hours / 24).toFixed(1).replace(/\.0$/, '')
  return `${days}d`
}
</script>
