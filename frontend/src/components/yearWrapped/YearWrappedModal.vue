<template>
  <Teleport to="body">
    <transition name="fade">
      <div
        v-if="yearWrappedStore.isModalOpen"
        class="fixed inset-0 z-[100] bg-gray-950 text-white flex flex-col"
        role="dialog"
        aria-modal="true"
        :aria-label="`${yearWrappedStore.wrappedData?.year || ''} Trading Wrapped`"
        tabindex="-1"
        ref="modalRef"
        @touchstart.passive="onTouchStart"
        @touchend.passive="onTouchEnd"
      >
        <WrappedBackdrop
          :mood="slideMood"
          :pulse-key="yearWrappedStore.currentSlide"
          :index="yearWrappedStore.currentSlide"
          :direction="slideDirection === 'slide-left' ? 1 : -1"
        />

        <!-- Loading State -->
        <div v-if="yearWrappedStore.loading" class="relative z-10 flex-1 flex flex-col items-center justify-center gap-3">
          <div class="spinner spinner-lg spinner-light"></div>
          <p class="text-sm text-white/60">Preparing your Year in Review...</p>
        </div>

        <!-- Error State -->
        <div v-else-if="yearWrappedStore.error" class="relative z-10 flex-1 flex flex-col items-center justify-center text-white p-8 text-center">
          <div class="w-12 h-12 rounded-full bg-red-500/20 text-red-400 flex items-center justify-center mb-4">
            <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01M10.29 3.86l-7.5 13A1 1 0 003.65 18.5h16.7a1 1 0 00.86-1.64l-7.5-13a1 1 0 00-1.72 0z" />
            </svg>
          </div>
          <h2 class="text-xl font-bold mb-2">Unable to load Year Wrapped</h2>
          <p class="text-white/70 mb-6 max-w-md">{{ yearWrappedStore.error }}</p>
          <button
            @click="handleClose"
            class="px-5 py-2 bg-white/10 hover:bg-white/20 text-white text-sm font-medium rounded-lg transition-colors"
          >
            Close
          </button>
        </div>

        <!-- Slides Container -->
        <div v-else-if="yearWrappedStore.wrappedData" class="relative z-10 flex-1 flex flex-col min-h-0">
          <!-- Top Bar: Year Switcher, Progress Bars, Close -->
          <header class="relative z-20 flex items-center justify-between gap-4 px-4 sm:px-6 pt-4 pb-2">
            <!-- Year Selector (when multiple years exist) -->
            <div class="w-24 sm:w-32 flex items-center">
              <div v-if="availableYears.length > 1" class="flex items-center gap-1" role="group" aria-label="Select year">
                <button
                  type="button" aria-label="Previous year" :disabled="!adjacentYear(-1)" @click="changeYear(adjacentYear(-1))"
                  class="rounded-lg border border-white/15 bg-white/10 px-1.5 py-1.5 text-white hover:bg-white/15 focus:outline-none focus:ring-2 focus:ring-primary-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" /></svg>
                </button>
                <span class="min-w-[2.75rem] text-center text-xs font-semibold tabular-nums text-white sm:text-sm" aria-live="polite">{{ yearWrappedStore.wrappedData.year }}</span>
                <button
                  type="button" aria-label="Next year" :disabled="!adjacentYear(1)" @click="changeYear(adjacentYear(1))"
                  class="rounded-lg border border-white/15 bg-white/10 px-1.5 py-1.5 text-white hover:bg-white/15 focus:outline-none focus:ring-2 focus:ring-primary-400 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" /></svg>
                </button>
              </div>
              <span v-else class="text-xs sm:text-sm font-semibold text-white/60 tabular-nums">
                {{ yearWrappedStore.wrappedData.year }}
              </span>
            </div>

            <!-- Story-style Segmented Progress -->
            <div
              class="flex-1 max-w-md flex items-center gap-1.5"
              role="tablist"
              aria-label="Slide progress"
            >
              <button
                v-for="(slideKey, index) in yearWrappedStore.slideKeys"
                :key="slideKey"
                @click="goTo(index)"
                role="tab"
                :aria-selected="yearWrappedStore.currentSlide === index"
                :aria-label="`Go to slide ${index + 1} of ${yearWrappedStore.totalSlides}`"
                class="flex-1 py-2 group"
              >
                <span class="block h-1 rounded-full overflow-hidden bg-white/20 group-hover:bg-white/35 transition-colors">
                  <span
                    v-if="index < yearWrappedStore.currentSlide"
                    class="block h-full w-full bg-white"
                  />
                  <span
                    v-else-if="index === yearWrappedStore.currentSlide"
                    :key="`fill-${index}-${progressKey}`"
                    class="block h-full bg-white"
                    :class="autoplayActive ? 'wr-progress-fill' : 'w-full'"
                    :style="autoplayActive ? { animationDuration: `${currentDuration}ms`, animationPlayState: isPaused ? 'paused' : 'running' } : null"
                    @animationend="onProgressEnd"
                  />
                </span>
              </button>
            </div>

            <!-- Slide Counter + Close -->
            <div class="w-24 sm:w-32 flex items-center justify-end gap-1">
              <button
                @click="toggleAutoplay"
                :aria-label="autoplay ? 'Pause autoplay' : 'Play autoplay'"
                :aria-pressed="autoplay"
                class="p-2 text-white/70 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
              >
                <svg v-if="autoplay" class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M7 5h3v14H7zM14 5h3v14h-3z" />
                </svg>
                <svg v-else class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 5.14v13.72a1 1 0 001.5.86l11-6.86a1 1 0 000-1.72l-11-6.86A1 1 0 008 5.14z" />
                </svg>
              </button>
              <span class="hidden sm:inline mr-1 text-xs text-white/50 tabular-nums">
                {{ yearWrappedStore.currentSlide + 1 }} / {{ yearWrappedStore.totalSlides }}
              </span>
              <button
                @click="handleClose"
                aria-label="Close Year Wrapped"
                class="p-2 text-white/70 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
              >
                <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </header>

          <!-- Slide Content (scrollable on small viewports so content never clips) -->
          <div
            class="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
            @pointermove="onPointerMove"
            @pointerleave="onPointerLeave"
            @pointerdown="onPointerDown"
            @pointerup="holding = false"
            @pointercancel="holding = false"
          >
            <transition :name="slideDirection" mode="out-in">
              <component
                :is="currentSlideComponent"
                :key="`${yearWrappedStore.wrappedData.year}-${yearWrappedStore.currentSlide}`"
                :data="yearWrappedStore.wrappedData"
              />
            </transition>

            <!-- Desktop Side Arrows -->
            <button
              v-if="yearWrappedStore.currentSlide > 0"
              @click="handlePrev"
              aria-label="Previous slide"
              class="hidden md:flex fixed left-5 top-1/2 -translate-y-1/2 z-20 w-11 h-11 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 text-white/80 hover:text-white transition-colors"
            >
              <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
              </svg>
            </button>

            <button
              v-if="yearWrappedStore.currentSlide < yearWrappedStore.totalSlides - 1"
              @click="handleNext"
              aria-label="Next slide"
              class="hidden md:flex fixed right-5 top-1/2 -translate-y-1/2 z-20 w-11 h-11 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 text-white/80 hover:text-white transition-colors"
            >
              <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>

          <!-- Bottom Navigation Bar -->
          <footer class="relative z-20 flex items-center justify-between px-4 sm:px-6 py-4 border-t border-white/10 bg-gray-950/40 backdrop-blur-md">
            <button
              v-if="yearWrappedStore.currentSlide > 0"
              @click="handlePrev"
              class="px-4 py-2 text-sm font-medium text-white/75 hover:text-white hover:bg-white/10 rounded-lg transition-colors inline-flex items-center gap-1.5"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
              </svg>
              <span>Back</span>
            </button>
            <div v-else class="w-20"></div>

            <span class="sm:hidden text-xs text-white/50 tabular-nums">
              {{ yearWrappedStore.currentSlide + 1 }} / {{ yearWrappedStore.totalSlides }}
            </span>

            <div class="flex items-center gap-2">
              <button
                v-if="yearWrappedStore.currentSlide < yearWrappedStore.totalSlides - 1"
                @click="handleNext"
                class="px-5 py-2 bg-primary-700 hover:bg-primary-600 text-white text-sm font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5"
              >
                <span>Next</span>
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
                </svg>
              </button>
              <button
                v-else
                @click="handleClose"
                class="px-5 py-2 bg-primary-700 hover:bg-primary-600 text-white text-sm font-semibold rounded-lg transition-colors"
              >
                Finish
              </button>
            </div>
          </footer>
        </div>

        <!-- Confetti Canvas -->
        <canvas ref="confettiCanvas" class="fixed inset-0 pointer-events-none z-30" aria-hidden="true" />
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, markRaw, provide } from 'vue'
import { useYearWrappedStore } from '@/stores/yearWrapped'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { assessYearWrapped } from '@/utils/yearWrappedAssessment'

import WrappedBackdrop from './fx/WrappedBackdrop.vue'
import IntroSlide from './slides/IntroSlide.vue'
import TotalTradesSlide from './slides/TotalTradesSlide.vue'
import TotalPnLSlide from './slides/TotalPnLSlide.vue'
import WinRateSlide from './slides/WinRateSlide.vue'
import RMultipleSlide from './slides/RMultipleSlide.vue'
import TopTradeSlide from './slides/TopTradeSlide.vue'
import TopSymbolSlide from './slides/TopSymbolSlide.vue'
import TradingPatternsSlide from './slides/TradingPatternsSlide.vue'
import DisciplineSlide from './slides/DisciplineSlide.vue'
import StreaksSlide from './slides/StreaksSlide.vue'
import YoYComparisonSlide from './slides/YoYComparisonSlide.vue'
import MonthlyProgressionSlide from './slides/MonthlyProgressionSlide.vue'
import SummarySlide from './slides/SummarySlide.vue'

const SLIDE_MAP = {
  intro: markRaw(IntroSlide),
  totalTrades: markRaw(TotalTradesSlide),
  totalPnL: markRaw(TotalPnLSlide),
  winRate: markRaw(WinRateSlide),
  rMultiples: markRaw(RMultipleSlide),
  topTrade: markRaw(TopTradeSlide),
  topSymbol: markRaw(TopSymbolSlide),
  patterns: markRaw(TradingPatternsSlide),
  discipline: markRaw(DisciplineSlide),
  streaks: markRaw(StreaksSlide),
  yoy: markRaw(YoYComparisonSlide),
  monthly: markRaw(MonthlyProgressionSlide),
  summary: markRaw(SummarySlide)
}

// Denser slides get more reading time before autoplay advances
const SLIDE_DURATIONS = {
  intro: 7000,
  patterns: 13000,
  discipline: 13000,
  streaks: 12000,
  monthly: 14000,
  topSymbol: 11000,
  topTrade: 12000
}
const DEFAULT_DURATION = 9000
const AUTOPLAY_STORAGE_KEY = 'yearWrapped.autoplay'

const yearWrappedStore = useYearWrappedStore()
const { formatSignedCurrency } = useCurrencyFormatter()

// Which graded metrics belong to which slide (used to celebrate elite results on arrival)
const SLIDE_VERDICTS = {
  totalPnL: ['totalPnL', 'profitFactor', 'payoffRatio', 'drawdown', 'costs'],
  winRate: ['winRate', 'sides'],
  rMultiples: ['rMultiple'],
  topTrade: ['concentration', 'outsizedLoss'],
  topSymbol: ['instruments'],
  discipline: ['stopLoss', 'planFollowed', 'journaling', 'qualityGrades'],
  streaks: ['winStreak', 'lossStreak'],
  yoy: ['yoyPnL', 'yoyWinRate'],
  monthly: ['consistency']
}

const modalRef = ref(null)
const confettiCanvas = ref(null)
const slideDirection = ref('slide-left')
const reducedMotion = ref(prefersReducedMotion())
const autoplay = ref(readAutoplayPreference())
const holding = ref(false)
const hoveringCard = ref(false)
const pageHidden = ref(false)
const progressKey = ref(0)

let confettiRafId = null
let particles = []
let previousFocus = null
let touchStartX = null
let touchStartY = null
let tiltedCard = null

const data = computed(() => yearWrappedStore.wrappedData)

// Good/bad grading for every metric, shared with the slides
const assessment = computed(() => assessYearWrapped(data.value, {
  money: v => formatSignedCurrency(v, { minimumFractionDigits: 0, maximumFractionDigits: 0 })
}))
provide('wrappedAssessment', assessment)

const availableYears = computed(() => {
  const years = data.value?.availableYears
  if (Array.isArray(years) && years.length > 0) return years
  return data.value?.year ? [data.value.year] : []
})

const currentSlideKey = computed(() => {
  return yearWrappedStore.slideKeys[yearWrappedStore.currentSlide] || 'intro'
})

const currentSlideComponent = computed(() => {
  return SLIDE_MAP[currentSlideKey.value] || IntroSlide
})

const isLastSlide = computed(() => yearWrappedStore.currentSlide >= yearWrappedStore.totalSlides - 1)
const currentDuration = computed(() => SLIDE_DURATIONS[currentSlideKey.value] || DEFAULT_DURATION)
const autoplayActive = computed(() => autoplay.value && !isLastSlide.value)
const isPaused = computed(() => holding.value || hoveringCard.value || pageHidden.value)

// Background colour mood follows the story being told on each slide
const slideMood = computed(() => {
  const d = data.value
  if (!d) return 'brand'
  switch (currentSlideKey.value) {
    case 'totalPnL':
      return d.totalPnL >= 0 ? 'profit' : 'loss'
    case 'winRate':
      return d.winRate >= 50 ? 'profit' : 'brand'
    case 'rMultiples':
      return (d.rMetrics?.totalR || 0) >= 0 ? 'profit' : 'loss'
    case 'topTrade':
    case 'summary':
      return 'gold'
    case 'yoy':
      if (!d.comparison?.hasPreviousYear) return 'brand'
      return d.comparison.currentYearPnL >= d.comparison.previousYearPnL ? 'profit' : 'loss'
    default:
      return 'brand'
  }
})

function readAutoplayPreference() {
  try {
    return localStorage.getItem(AUTOPLAY_STORAGE_KEY) !== 'off'
  } catch {
    return true
  }
}

function toggleAutoplay() {
  autoplay.value = !autoplay.value
  progressKey.value++
  try {
    localStorage.setItem(AUTOPLAY_STORAGE_KEY, autoplay.value ? 'on' : 'off')
  } catch {
    // Preference is a convenience only
  }
}

function onProgressEnd() {
  if (autoplayActive.value && !isPaused.value) handleNext()
}

function handleNext() {
  slideDirection.value = 'slide-left'
  yearWrappedStore.nextSlide()
}

function handlePrev() {
  slideDirection.value = 'slide-right'
  yearWrappedStore.prevSlide()
}

function goTo(index) {
  slideDirection.value = index >= yearWrappedStore.currentSlide ? 'slide-left' : 'slide-right'
  yearWrappedStore.goToSlide(index)
  progressKey.value++
}

function handleClose() {
  stopConfetti()
  yearWrappedStore.closeModal()
}

// The year before (-1) or after (+1) the one on screen, among the years that have data.
function adjacentYear(step) {
  const years = [...availableYears.value].map(Number).sort((a, b) => a - b)
  return years[years.indexOf(Number(data.value?.year)) + step] ?? null
}

async function changeYear(nextYear) {
  if (nextYear != null && nextYear !== data.value?.year) {
    stopConfetti()
    await yearWrappedStore.fetchYearWrapped(nextYear)
  }
}

// Touch swipe handling
function onTouchStart(event) {
  if (event.touches.length !== 1) return
  touchStartX = event.touches[0].clientX
  touchStartY = event.touches[0].clientY
}

function onTouchEnd(event) {
  if (touchStartX === null || event.changedTouches.length !== 1) return
  const dx = event.changedTouches[0].clientX - touchStartX
  const dy = event.changedTouches[0].clientY - touchStartY
  touchStartX = null
  touchStartY = null

  // Only treat horizontal gestures (dx > 48px and more horizontal than vertical) as slide swipes
  if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
    if (dx < 0) handleNext()
    else handlePrev()
  }
}

// Cards tilt toward the pointer and carry a spotlight that follows it.
// Hovering a card also pauses autoplay so people can read it.
function resetTilt(card) {
  if (!card) return
  card.style.removeProperty('--rx')
  card.style.removeProperty('--ry')
  card.classList.remove('is-hovered')
}

function onPointerMove(event) {
  if (event.pointerType === 'touch') return
  const card = event.target.closest?.('.wr-card')
  if (card !== tiltedCard) {
    resetTilt(tiltedCard)
    tiltedCard = card
  }
  hoveringCard.value = !!card
  if (!card || reducedMotion.value) return

  const rect = card.getBoundingClientRect()
  const px = (event.clientX - rect.left) / rect.width
  const py = (event.clientY - rect.top) / rect.height
  card.classList.add('is-hovered')
  card.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`)
  card.style.setProperty('--my', `${(py * 100).toFixed(1)}%`)
  if (card.dataset.noTilt !== undefined) return
  card.style.setProperty('--rx', `${((0.5 - py) * 8).toFixed(2)}deg`)
  card.style.setProperty('--ry', `${((px - 0.5) * 10).toFixed(2)}deg`)
}

function onPointerLeave() {
  resetTilt(tiltedCard)
  tiltedCard = null
  hoveringCard.value = false
  holding.value = false
}

function onPointerDown(event) {
  // Ignore presses on controls; holding anywhere else pauses the story
  if (event.target.closest?.('button, a, select, input')) return
  holding.value = true
}

function prefersReducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

// Confetti in the user's theme accent plus win green, gold and white
function confettiPalette() {
  const probe = document.createElement('span')
  probe.className = 'text-primary-400'
  probe.style.display = 'none'
  document.body.appendChild(probe)
  const accent = getComputedStyle(probe).color || '#f78f2f'
  probe.remove()
  return [accent, accent, '#4ade80', '#ffffff', '#facc15']
}

function stopConfetti() {
  if (confettiRafId) {
    cancelAnimationFrame(confettiRafId)
    confettiRafId = null
  }
  const canvas = confettiCanvas.value
  if (canvas) {
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, canvas.width, canvas.height)
  }
  particles = []
}

/**
 * Fire confetti.
 * mode 'rain' drops it from the top of the screen;
 * mode 'burst' explodes it from a point (defaults to screen centre).
 */
function celebrate({ mode = 'rain', count = 120, x = null, y = null } = {}) {
  if (reducedMotion.value) return
  const canvas = confettiCanvas.value
  if (!canvas) return

  const { innerWidth: w, innerHeight: h } = window
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const palette = confettiPalette()
  const ox = x ?? w / 2
  const oy = y ?? h * 0.45

  const fresh = Array.from({ length: count }).map(() => {
    const base = {
      w: 5 + Math.random() * 6,
      h: 3 + Math.random() * 4,
      c: palette[Math.floor(Math.random() * palette.length)],
      gravity: 0.1,
      friction: 0.985,
      rot: Math.random() * Math.PI * 2,
      vrot: -0.2 + Math.random() * 0.4,
      wobble: Math.random() * Math.PI * 2
    }
    if (mode === 'burst') {
      const angle = Math.random() * Math.PI * 2
      const speed = 4 + Math.random() * 9
      return { ...base, x: ox, y: oy, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 4 }
    }
    return {
      ...base,
      x: Math.random() * w,
      y: -20 - Math.random() * 160,
      vx: -1.8 + Math.random() * 3.6,
      vy: 2 + Math.random() * 3.5
    }
  })
  particles.push(...fresh)

  if (confettiRafId) return
  const ctx = canvas.getContext('2d')
  const tick = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    particles = particles.filter(p => p.y < canvas.height + 40)
    for (const p of particles) {
      p.vx *= p.friction
      p.vy = p.vy * p.friction + p.gravity
      p.x += p.vx + Math.sin(p.wobble) * 0.6
      p.y += p.vy
      p.rot += p.vrot
      p.wobble += 0.08
      ctx.save()
      ctx.translate(p.x, p.y)
      ctx.rotate(p.rot)
      ctx.scale(1, Math.cos(p.wobble))
      ctx.fillStyle = p.c
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h)
      ctx.restore()
    }
    if (particles.length > 0) {
      confettiRafId = requestAnimationFrame(tick)
    } else {
      stopConfetti()
    }
  }
  confettiRafId = requestAnimationFrame(tick)
}

// Kept for callers that used the old API
function startConfetti() {
  celebrate({ mode: 'rain' })
}

provide('wrappedCelebrate', celebrate)
defineExpose({ startConfetti, celebrate })

// Body scroll lock & focus management
watch(() => yearWrappedStore.isModalOpen, (isOpen) => {
  if (isOpen) {
    previousFocus = document.activeElement
    document.body.style.overflow = 'hidden'
    progressKey.value++
    nextTick(() => {
      modalRef.value?.focus()
    })
  } else {
    document.body.style.overflow = ''
    stopConfetti()
    if (previousFocus && typeof previousFocus.focus === 'function') {
      previousFocus.focus()
    }
    previousFocus = null
  }
})

// Celebrate the big moments
watch(currentSlideKey, (key) => {
  hoveringCard.value = false
  tiltedCard = null
  const d = data.value
  if (!d) return
  const hasElite = (SLIDE_VERDICTS[key] || []).some(k => assessment.value.byKey[k]?.level === 'elite')
  if (key === 'totalPnL' && d.totalPnL > 0) {
    setTimeout(() => celebrate({ mode: 'rain', count: hasElite ? 200 : 140 }), 450)
  } else if (hasElite) {
    // An elite result on this slide earns a burst as its badge lands
    setTimeout(() => celebrate({ mode: 'burst', count: 100 }), 1300)
  } else if (key === 'streaks' && (d.streaks?.longestWinStreak || 0) >= 5) {
    setTimeout(() => celebrate({ mode: 'burst', count: 90 }), 700)
  } else if (key === 'summary') {
    setTimeout(() => {
      celebrate({ mode: 'burst', count: 80, x: window.innerWidth * 0.25, y: window.innerHeight * 0.35 })
      celebrate({ mode: 'burst', count: 80, x: window.innerWidth * 0.75, y: window.innerHeight * 0.35 })
    }, 500)
  }
})

function handleKeydown(e) {
  if (!yearWrappedStore.isModalOpen) return
  if (e.target?.tagName === 'SELECT' || e.target?.tagName === 'INPUT') return

  if (e.key === 'ArrowRight') {
    e.preventDefault()
    handleNext()
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    handlePrev()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    handleClose()
  } else if (e.key === ' ' && e.target?.tagName !== 'BUTTON') {
    e.preventDefault()
    toggleAutoplay()
  }
}

function onVisibilityChange() {
  pageHidden.value = document.hidden
}

onMounted(() => {
  document.addEventListener('keydown', handleKeydown)
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', handleKeydown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  document.body.style.overflow = ''
  stopConfetti()
})
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.35s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

/* Subtle page change: outgoing slide drifts away and fades, incoming eases in from the travel direction */
.slide-left-enter-active,
.slide-right-enter-active {
  transition: opacity 0.45s ease-out, transform 0.55s cubic-bezier(0.22, 1, 0.36, 1), filter 0.45s ease-out;
}
.slide-left-leave-active,
.slide-right-leave-active {
  transition: opacity 0.2s ease-in, transform 0.2s ease-in, filter 0.2s ease-in;
}
.slide-left-enter-from {
  opacity: 0;
  transform: translateX(28px) scale(0.99);
  filter: blur(3px);
}
.slide-left-leave-to {
  opacity: 0;
  transform: translateX(-16px) scale(0.995);
  filter: blur(2px);
}
.slide-right-enter-from {
  opacity: 0;
  transform: translateX(-28px) scale(0.99);
  filter: blur(3px);
}
.slide-right-leave-to {
  opacity: 0;
  transform: translateX(16px) scale(0.995);
  filter: blur(2px);
}

.wr-progress-fill {
  width: 0;
  animation-name: wr-progress;
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}
@keyframes wr-progress {
  from { width: 0; }
  to { width: 100%; }
}

/* Reduced motion: pages crossfade in place instead of sliding */
@media (prefers-reduced-motion: reduce) {
  .slide-left-enter-from,
  .slide-left-leave-to,
  .slide-right-enter-from,
  .slide-right-leave-to {
    transform: none;
    filter: none;
  }
}
</style>

<!-- Shared Year Wrapped effects used by every slide (not scoped on purpose) -->
<style>
/* Children of .wr-stagger rise in one after another */
.wr-stagger > * {
  animation: wr-rise 0.75s cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
}
.wr-stagger > *:nth-child(1) { animation-delay: 0.05s; }
.wr-stagger > *:nth-child(2) { animation-delay: 0.2s; }
.wr-stagger > *:nth-child(3) { animation-delay: 0.35s; }
.wr-stagger > *:nth-child(4) { animation-delay: 0.5s; }
.wr-stagger > *:nth-child(5) { animation-delay: 0.65s; }
.wr-stagger > *:nth-child(6) { animation-delay: 0.8s; }
.wr-stagger > *:nth-child(7) { animation-delay: 0.95s; }
.wr-stagger > *:nth-child(n + 8) { animation-delay: 1.1s; }

@keyframes wr-rise {
  from { opacity: 0; transform: translateY(24px) scale(0.98); filter: blur(4px); }
  to { opacity: 1; transform: none; filter: none; }
}

/* Cards graded good or weak get a coloured edge and glow (state, not decoration) */
.wr-card.wr-verdict-elite {
  border-color: rgba(74, 222, 128, 0.55);
  box-shadow: 0 0 32px -8px rgba(74, 222, 128, 0.5);
}
.wr-card.wr-verdict-strong {
  border-color: rgba(74, 222, 128, 0.35);
}
.wr-card.wr-verdict-focus {
  border-color: rgba(250, 204, 21, 0.45);
  box-shadow: 0 0 24px -10px rgba(250, 204, 21, 0.45);
}

/* Grid items pop in one by one */
.wr-cascade > * {
  animation: wr-pop 0.6s cubic-bezier(0.34, 1.56, 0.64, 1) backwards;
}
.wr-cascade > *:nth-child(1) { animation-delay: 0.35s; }
.wr-cascade > *:nth-child(2) { animation-delay: 0.45s; }
.wr-cascade > *:nth-child(3) { animation-delay: 0.55s; }
.wr-cascade > *:nth-child(4) { animation-delay: 0.65s; }
.wr-cascade > *:nth-child(5) { animation-delay: 0.75s; }
.wr-cascade > *:nth-child(6) { animation-delay: 0.85s; }
.wr-cascade > *:nth-child(n + 7) { animation-delay: 0.95s; }

/* Glass card with pointer-follow tilt and spotlight */
.wr-card {
  position: relative;
  background-color: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  transform: perspective(900px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg));
  transition: transform 0.25s ease-out, border-color 0.25s ease, background-color 0.25s ease, box-shadow 0.25s ease;
  overflow: hidden;
  isolation: isolate;
}
.wr-card::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  opacity: 0;
  transition: opacity 0.3s ease;
  background: radial-gradient(260px circle at var(--mx, 50%) var(--my, 50%), rgba(255, 255, 255, 0.14), transparent 70%);
}
.wr-card.is-hovered {
  border-color: rgba(255, 255, 255, 0.28);
  background-color: rgba(255, 255, 255, 0.09);
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.7);
}
.wr-card.is-hovered::before { opacity: 1; }

/* One-off light sweep across a card as it lands */
.wr-card::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  background: linear-gradient(105deg, transparent 35%, rgba(255, 255, 255, 0.14) 50%, transparent 65%);
  transform: translateX(-120%);
  animation: wr-card-sweep 1.4s ease-out 0.6s both;
  pointer-events: none;
}
@keyframes wr-card-sweep {
  to { transform: translateX(120%); }
}

/* Shimmering text: keeps whatever text-* colour it has and sweeps white light across it */
.wr-shine {
  background-image: linear-gradient(110deg, currentColor 35%, #ffffff 50%, currentColor 65%);
  background-size: 250% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: wr-shine 4.5s ease-in-out infinite;
}
@keyframes wr-shine {
  0% { background-position: 120% 0; }
  60%, 100% { background-position: -20% 0; }
}

/* Soft glow behind a hero number in its own colour */
.wr-glow {
  text-shadow: 0 0 40px currentColor, 0 0 80px rgba(255, 255, 255, 0.08);
}

/* Bars that grow into place; set --d for a per-bar delay */
.wr-grow-x {
  transform-origin: left center;
  animation: wr-grow-x 1.1s cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
  animation-delay: var(--d, 0.3s);
}
@keyframes wr-grow-x {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}
.wr-grow-y {
  animation: wr-grow-y 0.9s cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
  animation-delay: var(--d, 0.3s);
}
@keyframes wr-grow-y {
  from { transform: scaleY(0); }
  to { transform: scaleY(1); }
}

/* Pop in with a little overshoot */
.wr-pop {
  animation: wr-pop 0.6s cubic-bezier(0.34, 1.56, 0.64, 1) backwards;
  animation-delay: var(--d, 0.3s);
}
@keyframes wr-pop {
  from { opacity: 0; transform: scale(0.4); }
  to { opacity: 1; transform: scale(1); }
}

/* Gentle idle bob for hero elements */
.wr-float {
  animation: wr-float 5s ease-in-out infinite;
}
@keyframes wr-float {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-8px); }
}

@keyframes wr-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

/*
 * Reduced motion keeps the non-vestibular effects (count-ups, fills, fades,
 * shimmer, colour changes) and swaps movement for simple fades.
 */
@media (prefers-reduced-motion: reduce) {
  .wr-stagger > *,
  .wr-cascade > *,
  .wr-pop {
    animation-name: wr-fade !important;
    animation-timing-function: ease-out !important;
  }
  .wr-float {
    animation: none !important;
  }
  .wr-card { transform: none; }
}
</style>
