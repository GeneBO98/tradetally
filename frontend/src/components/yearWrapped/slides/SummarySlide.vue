<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-6 wr-stagger">
      <div class="space-y-1.5">
        <p ref="accentProbe" class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          {{ data.year }} Summary
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white wr-shine">
          Your year at a glance
        </h2>
      </div>

      <!-- Summary Bento Grid -->
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4 wr-cascade">
        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">Total P&amp;L</div>
          <div
            class="text-2xl sm:text-3xl font-black tabular-nums"
            :class="data.totalPnL >= 0 ? 'text-green-400' : 'text-red-400'"
          >
            <AnimatedNumber :value="Number(data.totalPnL) || 0" :duration="1600" :delay="500" :format="formatCurrencyShort" />
          </div>
        </div>

        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">Closed Trades</div>
          <div class="text-2xl sm:text-3xl font-black text-white tabular-nums">
            <AnimatedNumber :value="data.totalTrades || 0" :delay="550" />
          </div>
        </div>

        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">Win Rate</div>
          <div class="text-2xl sm:text-3xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="Number(data.winRate) || 0" :decimals="1" :delay="600" :format="v => formatPercent(v, { digits: 1 })" />
          </div>
        </div>

        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">
            {{ hasR ? 'Net R-Multiple' : 'Profit Factor' }}
          </div>
          <div
            class="text-2xl sm:text-3xl font-black tabular-nums"
            :class="fourthMetricTone"
          >
            {{ fourthMetricValue }}
          </div>
        </div>

        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">Top Symbol</div>
          <div class="text-2xl sm:text-3xl font-black text-white truncate">
            {{ data.topSymbol?.symbol || '-' }}
          </div>
        </div>

        <div class="wr-card rounded-xl p-4 space-y-1">
          <div class="text-xs uppercase tracking-wider text-white/50">Best Win Streak</div>
          <div class="text-2xl sm:text-3xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="data.streaks?.longestWinStreak || 0" :delay="750" />
          </div>
        </div>
      </div>

      <!-- Strengths and focus areas for next year -->
      <div v-if="strengths.length || focusAreas.length" class="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 text-left wr-cascade">
        <div v-if="strengths.length" class="wr-card wr-verdict-strong rounded-xl p-4 space-y-3">
          <div class="text-xs uppercase tracking-wider font-semibold text-green-300">Your strengths</div>
          <ul class="space-y-2.5">
            <li v-for="item in strengths" :key="item.key" class="flex items-start gap-2.5">
              <svg class="w-4 h-4 mt-0.5 flex-shrink-0 text-green-400" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M9.05 2.93c.3-.92 1.6-.92 1.9 0l1.07 3.29a1 1 0 00.95.69h3.46c.97 0 1.37 1.24.59 1.81l-2.8 2.03a1 1 0 00-.36 1.12l1.07 3.29c.3.92-.76 1.69-1.54 1.12l-2.8-2.03a1 1 0 00-1.17 0l-2.8 2.03c-.78.57-1.84-.2-1.54-1.12l1.07-3.29a1 1 0 00-.36-1.12L2.98 8.72c-.78-.57-.38-1.81.59-1.81h3.46a1 1 0 00.95-.69l1.07-3.29z" />
              </svg>
              <div class="min-w-0">
                <div class="text-sm font-semibold text-white">
                  {{ item.title }}
                  <span v-if="item.level === 'elite'" class="ml-1 text-xs font-semibold text-green-300">Elite</span>
                </div>
                <div class="text-xs text-white/65 leading-snug">{{ item.note }}</div>
              </div>
            </li>
          </ul>
        </div>

        <div v-if="focusAreas.length" class="wr-card wr-verdict-focus rounded-xl p-4 space-y-3">
          <div class="text-xs uppercase tracking-wider font-semibold text-yellow-300">Focus for {{ data.year + 1 }}</div>
          <ul class="space-y-2.5">
            <li v-for="item in focusAreas" :key="item.key" class="flex items-start gap-2.5">
              <svg class="w-4 h-4 mt-0.5 flex-shrink-0 text-yellow-300" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M4 21V5m0 0h11l-2 4 2 4H4" />
              </svg>
              <div class="min-w-0">
                <div class="text-sm font-semibold text-white">{{ item.title }}</div>
                <div class="text-xs text-white/65 leading-snug">{{ item.tip }}</div>
              </div>
            </li>
          </ul>
        </div>
      </div>

      <p v-if="assessment.smallSample" class="text-xs text-white/50">
        Based on {{ data.totalTrades }} closed trades. Focus areas show once you have 20 or more.
      </p>

      <!-- Closing Message -->
      <div class="pt-2 space-y-1.5">
        <div class="text-lg sm:text-xl font-semibold text-white">
          {{ closingMessage }}
        </div>
        <div class="text-sm text-white/60">
          Here is to an even sharper {{ data.year + 1 }}.
        </div>
      </div>

      <!-- Share / Download Action -->
      <div class="pt-2 flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          @click="replay"
          class="px-5 py-2.5 bg-primary-700 hover:bg-primary-600 text-white text-sm font-semibold rounded-lg transition-colors inline-flex items-center gap-2"
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          <span>Replay</span>
        </button>
        <button
          type="button"
          @click="downloadSummaryCard"
          :disabled="downloading"
          class="px-5 py-2.5 bg-white/10 hover:bg-white/20 border border-white/15 text-white text-sm font-semibold rounded-lg transition-colors inline-flex items-center gap-2"
        >
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
          </svg>
          <span>{{ downloading ? 'Generating PNG...' : 'Download Summary Card' }}</span>
        </button>
      </div>

      <div class="text-white/40 text-xs">
        TradeTally · {{ data.year }} Year in Review
      </div>
    </div>
  </div>
</template>

<script setup>
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { useYearWrappedStore } from '@/stores/yearWrapped'
import { ref, computed } from 'vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatPercent } from '@/utils/formatters'

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const { formatSignedCurrency } = useCurrencyFormatter()
const { assessment } = useWrappedAssessment()
const strengths = computed(() => (assessment.value?.strengths || []).slice(0, 3))
const focusAreas = computed(() => (assessment.value?.focusAreas || []).slice(0, 3))
const yearWrappedStore = useYearWrappedStore()

function replay() {
  yearWrappedStore.goToSlide(0)
}
const accentProbe = ref(null)
const downloading = ref(false)

function formatCurrencyShort(value) {
  return formatSignedCurrency(value, { minimumFractionDigits: 0, maximumFractionDigits: 0, compact: true })
}

function formatNumber(num) {
  return new Intl.NumberFormat().format(num || 0)
}

const hasR = computed(() => (props.data.rMetrics?.tradesWithR || 0) > 0 && props.data.rMetrics?.totalR !== null)

const fourthMetricValue = computed(() => {
  if (hasR.value) {
    const r = Number(props.data.rMetrics.totalR)
    return `${r >= 0 ? '+' : ''}${r.toFixed(1)}R`
  }
  if (props.data.profitFactor === null) return 'Inf'
  if (props.data.profitFactor === undefined) return '-'
  return Number(props.data.profitFactor).toFixed(2)
})

const fourthMetricTone = computed(() => {
  if (hasR.value) {
    return props.data.rMetrics.totalR >= 0 ? 'text-green-400' : 'text-red-400'
  }
  return 'text-white'
})

const closingMessage = computed(() => {
  const pnl = props.data.totalPnL
  const winRate = props.data.winRate
  const trades = props.data.totalTrades

  if (pnl > 10000 && winRate >= 55) return 'An exceptional year of execution.'
  if (pnl > 0 && winRate >= 50) return 'A profitable, well-executed year.'
  if (pnl > 0) return 'You finished the year in the green.'
  if (trades >= 100) return 'A full year of reps and data to build on.'
  return 'Every trade is data for your edge.'
})

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

async function downloadSummaryCard() {
  if (downloading.value) return
  downloading.value = true

  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1200
    canvas.height = 675
    const ctx = canvas.getContext('2d')

    // Read active theme accent color from DOM so the exported PNG matches the user's theme
    const accentColor = accentProbe.value
      ? getComputedStyle(accentProbe.value).color
      : '#f0812a'

    // Background
    ctx.fillStyle = '#09090b'
    ctx.fillRect(0, 0, canvas.width, canvas.height)

    // Subtle card frame
    drawRoundedRect(ctx, 48, 48, 1104, 579, 24)
    ctx.fillStyle = '#111827'
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
    ctx.lineWidth = 1.5
    ctx.stroke()

    const fontStack = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'

    // Header
    ctx.fillStyle = accentColor
    ctx.font = `700 18px ${fontStack}`
    ctx.fillText(`YEAR IN REVIEW`, 96, 118)

    ctx.fillStyle = '#ffffff'
    ctx.font = `800 48px ${fontStack}`
    ctx.fillText(`${props.data.year} Trading Wrapped`, 96, 174)

    ctx.fillStyle = 'rgba(255, 255, 255, 0.55)'
    ctx.font = `500 20px ${fontStack}`
    ctx.fillText(`${formatNumber(props.data.tradingDays)} active trading days · ${formatNumber(props.data.uniqueSymbolsTraded)} symbols`, 96, 212)

    // Strengths (only strengths go on the shareable card; focus areas stay in-app)
    const shareStrengths = strengths.value
    if (shareStrengths.length) {
      ctx.textAlign = 'right'
      ctx.fillStyle = 'rgba(74, 222, 128, 0.9)'
      ctx.font = `700 14px ${fontStack}`
      ctx.fillText('STRENGTHS', 1104, 104)
      shareStrengths.forEach((item, i) => {
        const text = item.level === 'elite' ? `${item.title} (Elite)` : item.title
        ctx.font = `600 16px ${fontStack}`
        const w = ctx.measureText(text).width + 44
        const y = 118 + i * 42
        drawRoundedRect(ctx, 1104 - w, y, w, 32, 16)
        ctx.fillStyle = 'rgba(74, 222, 128, 0.14)'
        ctx.fill()
        ctx.strokeStyle = 'rgba(74, 222, 128, 0.45)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.beginPath()
        ctx.arc(1104 - w + 18, y + 16, 4, 0, Math.PI * 2)
        ctx.fillStyle = '#4ade80'
        ctx.fill()
        ctx.fillStyle = '#dcfce7'
        ctx.fillText(text, 1104 - 16, y + 22)
      })
      ctx.textAlign = 'left'
    }

    // 6-card Bento Grid
    const metrics = [
      {
        label: 'TOTAL P&L',
        value: formatCurrencyShort(props.data.totalPnL),
        color: props.data.totalPnL >= 0 ? '#4ade80' : '#f87171'
      },
      {
        label: 'CLOSED TRADES',
        value: formatNumber(props.data.totalTrades),
        color: '#ffffff'
      },
      {
        label: 'WIN RATE',
        value: formatPercent(props.data.winRate, { digits: 1 }),
        color: accentColor
      },
      {
        label: hasR.value ? 'NET R-MULTIPLE' : 'PROFIT FACTOR',
        value: fourthMetricValue.value,
        color: hasR.value ? (props.data.rMetrics.totalR >= 0 ? '#4ade80' : '#f87171') : '#ffffff'
      },
      {
        label: 'TOP SYMBOL',
        value: props.data.topSymbol?.symbol || '-',
        color: '#ffffff'
      },
      {
        label: 'BEST WIN STREAK',
        value: `${props.data.streaks?.longestWinStreak || 0}`,
        color: accentColor
      }
    ]

    const startX = 96
    const startY = 252
    const cardW = 316
    const cardH = 132
    const gapX = 30
    const gapY = 24

    metrics.forEach((m, idx) => {
      const col = idx % 3
      const row = Math.floor(idx / 3)
      const x = startX + col * (cardW + gapX)
      const y = startY + row * (cardH + gapY)

      drawRoundedRect(ctx, x, y, cardW, cardH, 16)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)'
      ctx.fill()
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)'
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.fillStyle = 'rgba(255, 255, 255, 0.55)'
      ctx.font = `600 14px ${fontStack}`
      ctx.fillText(m.label, x + 24, y + 40)

      ctx.fillStyle = m.color
      ctx.font = `800 40px ${fontStack}`
      ctx.fillText(String(m.value), x + 24, y + 96)
    })

    // Footer
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)'
    ctx.font = `600 18px ${fontStack}`
    ctx.fillText('TradeTally', 96, 588)

    ctx.textAlign = 'right'
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)'
    ctx.font = `500 16px ${fontStack}`
    ctx.fillText('tradetally.io', 1104, 588)

    const link = document.createElement('a')
    link.download = `tradetally-wrapped-${props.data.year}.png`
    link.href = canvas.toDataURL('image/png')
    link.click()
  } finally {
    downloading.value = false
  }
}
</script>
