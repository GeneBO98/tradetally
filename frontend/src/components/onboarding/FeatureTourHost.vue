<template>
  <!-- "What's new" prompt: offers the next unseen feature tour -->
  <section
    v-if="showPrompt"
    class="popover feature-tour-enter fixed bottom-4 right-4 z-40 w-[min(22rem,calc(100vw-2rem))] p-4"
    :style="dockStyle"
    role="region"
    aria-labelledby="feature-tour-prompt-title"
    data-testid="feature-tour-prompt"
  >
    <div class="flex items-start gap-3">
      <SparklesIcon class="mt-0.5 h-5 w-5 flex-shrink-0 text-primary-700 dark:text-primary-400" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <p class="text-xs font-medium text-primary-700 dark:text-primary-400">What's new</p>
        <h2 id="feature-tour-prompt-title" class="heading-card mt-0.5">{{ pendingTour.title }}</h2>
        <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">{{ pendingTour.summary }}</p>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" class="btn-primary btn-sm" @click="startPending">
            Show me ({{ pendingStepCount }} {{ pendingStepCount === 1 ? 'stop' : 'stops' }})
          </button>
          <button type="button" class="btn-ghost btn-sm" @click="dismissPending">
            Dismiss
          </button>
        </div>
      </div>
      <button
        type="button"
        class="-mr-1 -mt-1 flex-shrink-0 rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
        aria-label="Dismiss what's new"
        @click="dismissPending"
      >
        <XMarkIcon class="h-4 w-4" />
      </button>
    </div>
  </section>

  <!-- Active tour: spotlight on the feature plus the step card -->
  <template v-if="activeTour && currentStep">
    <div
      v-if="targetRect"
      class="feature-tour-spotlight pointer-events-none fixed z-40 rounded-lg outline outline-2 outline-primary-500"
      :style="spotlightStyle"
      aria-hidden="true"
      data-testid="feature-tour-spotlight"
    ></div>

    <section
      ref="cardEl"
      class="popover fixed z-40 p-4"
      :class="cardPlacement.className"
      :style="cardPlacement.style"
      role="dialog"
      aria-modal="false"
      aria-labelledby="feature-tour-step-title"
      data-testid="feature-tour-step"
    >
      <div class="flex items-center gap-2">
        <p class="text-xs font-medium text-gray-500 dark:text-gray-400">
          What's new &middot; {{ stepIndex + 1 }} of {{ steps.length }}
        </p>
        <button
          type="button"
          class="-mr-1 ml-auto rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          aria-label="Close tour"
          @click="dismissActive"
        >
          <XMarkIcon class="h-4 w-4" />
        </button>
      </div>

      <h2 id="feature-tour-step-title" ref="titleEl" tabindex="-1" class="heading-card mt-1 focus:outline-none">
        {{ currentStep.title }}
      </h2>

      <div v-if="locating" class="mt-3 flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <span class="spinner spinner-xs"></span>
        Finding it…
      </div>
      <p v-else class="mt-1 text-sm leading-relaxed text-gray-600 dark:text-gray-400">
        {{ stepBody }}
      </p>

      <div class="mt-4 flex flex-wrap items-center gap-2">
        <button
          v-if="stepIndex > 0"
          type="button"
          class="btn-ghost btn-sm"
          @click="goTo(stepIndex - 1)"
        >
          Back
        </button>
        <button
          v-if="canReturnToStepPage"
          type="button"
          class="btn-secondary btn-sm"
          @click="locateStep"
        >
          Take me there
        </button>
        <button
          type="button"
          class="btn-primary btn-sm ml-auto"
          @click="isLastStep ? completeActive() : goTo(stepIndex + 1)"
        >
          {{ isLastStep ? 'Done' : 'Next' }}
        </button>
      </div>
      <button
        v-if="!isLastStep"
        type="button"
        class="btn-link mt-2 text-xs"
        @click="dismissActive"
      >
        Skip tour
      </button>
    </section>
  </template>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { SparklesIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import { useFeatureTourStore } from '@/stores/featureTour'
import { useTradesStore } from '@/stores/trades'
import { useProAccess } from '@/composables/useProAccess'
import { useAnalytics } from '@/composables/useAnalytics'
import { findFeatureTour, stepsForUser } from '@/constants/featureTours'

const TARGET_WAIT_MS = 4500
const TARGET_IDLE_WAIT_MS = 350
const TARGET_CHECK_INTERVAL_MS = 250
const SPOTLIGHT_PADDING = 6
const VIEWPORT_MARGIN = 16
const CARD_GAP = 12
const CARD_WIDTH = 352
const MIN_CARD_HEIGHT = 144
const NARROW_VIEWPORT = 640
const MOBILE_HEADER_OFFSET = 72

const route = useRoute()
const router = useRouter()
const tourStore = useFeatureTourStore()
const tradesStore = useTradesStore()
const { isProUser } = useProAccess()
const { track } = useAnalytics()

const targetRect = ref(null)
const locating = ref(false)
// Height of a bottom-docked bar (the cookie notice pads <body> by its height).
// Docked cards sit above it; otherwise the bar covers their buttons and
// clicks on Dismiss land on the bar instead.
const bottomInset = ref(0)
let bodyStyleObserver = null
const stepRouteLocation = ref(null)
const stepUnavailable = ref(false)
const viewport = ref({ width: window.innerWidth, height: window.innerHeight })
const cardEl = ref(null)
const titleEl = ref(null)
let targetEl = null
let locateSeq = 0
let resizeObserver = null
let passiveObserver = null
let frame = 0
const prefetchedRouteLocations = new Map()
const prefetchedChunks = new Set()

const emit = defineEmits(['busy'])
const pendingTour = computed(() => tourStore.pendingTour)
const pendingStepCount = computed(() => stepsForUser(pendingTour.value, { isPro: isProUser.value }).length)
// Keep unsolicited prompts away from editors. Handle one offer per app visit.
const offerHandled = ref(false)
const showPrompt = computed(() => route.name === 'dashboard' && !offerHandled.value &&
  !!pendingTour.value && pendingStepCount.value > 0 && !tourStore.active)

watch(() => showPrompt.value || !!tourStore.active, busy => emit('busy', busy), { immediate: true })
onBeforeUnmount(() => emit('busy', false))

const activeTour = computed(() => tourStore.activeTour)
const steps = computed(() => stepsForUser(activeTour.value, { isPro: isProUser.value }))
const stepIndex = computed(() => Math.min(tourStore.active?.stepIndex || 0, Math.max(0, steps.value.length - 1)))
const currentStep = computed(() => steps.value[stepIndex.value] || null)
const isLastStep = computed(() => stepIndex.value >= steps.value.length - 1)

const stepBody = computed(() => {
  const step = currentStep.value
  if (!step) return ''
  if ((stepUnavailable.value || (step.target && !targetRect.value)) && step.fallbackBody) {
    return step.fallbackBody
  }
  return step.body
})

function isOnLocation(location) {
  if (!location) return true
  try {
    const resolved = router.resolve(location)
    if (resolved.path !== route.path) return false
    if (location.query) {
      for (const [key, value] of Object.entries(location.query)) {
        if (String(route.query?.[key] ?? '') !== String(value ?? '')) return false
      }
    }
    return true
  } catch (_) {
    return false
  }
}

// Offer to go back when the user wandered off the step's page mid-tour.
const canReturnToStepPage = computed(() => {
  if (locating.value || targetRect.value || !stepRouteLocation.value) return false
  return !isOnLocation(stepRouteLocation.value)
})

const spotlightStyle = computed(() => {
  const r = targetRect.value
  if (!r) return {}
  return {
    top: `${r.top - SPOTLIGHT_PADDING}px`,
    left: `${r.left - SPOTLIGHT_PADDING}px`,
    width: `${r.width + SPOTLIGHT_PADDING * 2}px`,
    height: `${r.height + SPOTLIGHT_PADDING * 2}px`
  }
})

const dockStyle = computed(() => (bottomInset.value > 0 ? { bottom: `${VIEWPORT_MARGIN + bottomInset.value}px` } : {}))

function readBottomInset() {
  const inset = parseFloat(document.body?.style.paddingBottom || '0')
  bottomInset.value = Number.isFinite(inset) && inset > 0 ? inset : 0
}

const cardPlacement = computed(() => {
  const { width: vw, height: vh } = viewport.value
  const r = targetRect.value
  const narrow = vw < NARROW_VIEWPORT
  const docked = {
    className: 'bottom-4 left-4 right-4 sm:left-auto sm:w-[22rem]',
    style: dockStyle.value
  }
  if (!r || r.top >= vh || r.top + r.height <= 0) return docked

  // Scrolling can stop short near the page end. Use the room on either
  // side of the actual target, including the gap and any bottom notice.
  const gap = SPOTLIGHT_PADDING + CARD_GAP
  const bottom = Math.max(vh - r.top + gap, VIEWPORT_MARGIN + bottomInset.value)
  const above = vh - bottom - VIEWPORT_MARGIN
  const below = vh - bottomInset.value - VIEWPORT_MARGIN - (r.top + r.height + gap)
  if (Math.max(above, below) < MIN_CARD_HEIGHT) return docked

  const width = Math.min(CARD_WIDTH, vw - VIEWPORT_MARGIN * 2)
  const left = Math.min(Math.max(r.left, VIEWPORT_MARGIN), vw - width - VIEWPORT_MARGIN)
  const style = narrow ? {} : { width: `${width}px`, left: `${left}px` }
  const className = narrow ? 'left-4 right-4 overflow-y-auto' : 'overflow-y-auto'
  if (above >= below) {
    style.bottom = `${bottom}px`
    style.maxHeight = `${above}px`
  } else {
    if (narrow) style.bottom = `${VIEWPORT_MARGIN + bottomInset.value}px`
    else style.top = `${r.top + r.height + gap}px`
    style.maxHeight = `${below}px`
  }
  return { className, style }
})

function isVisible(el) {
  if (!el || !el.isConnected || el.dataset.tourEmpty === 'true') return false
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function findTarget(name) {
  // Registry targets are validated as [a-z0-9-] in featureTours.test.js.
  const matches = document.querySelectorAll(`[data-tour="${name}"]`)
  for (const el of matches) {
    if (isVisible(el)) return el
  }
  return null
}

function measure() {
  if (!targetEl || !isVisible(targetEl)) {
    targetRect.value = null
    return
  }
  const rect = targetEl.getBoundingClientRect()
  targetRect.value = { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
}

function scheduleMeasure() {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    viewport.value = { width: window.innerWidth, height: window.innerHeight }
    measure()
  })
}

function disconnectPassiveObserver() {
  if (passiveObserver) {
    passiveObserver.disconnect()
    passiveObserver = null
  }
}

function releaseTarget() {
  targetEl = null
  targetRect.value = null
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  disconnectPassiveObserver()
}

function attachTarget(el, { scroll = true } = {}) {
  targetEl = el
  if (scroll) {
    if (window.innerWidth < NARROW_VIEWPORT) {
      // Aim for the top, clear of the sticky mobile header.
      el.scrollIntoView({ block: 'start', behavior: 'auto' })
      window.scrollBy(0, -MOBILE_HEADER_OFFSET)
    } else {
      el.scrollIntoView({ block: 'center', behavior: 'auto' })
    }
  }
  measure()
  if (typeof ResizeObserver !== 'undefined') {
    if (resizeObserver) resizeObserver.disconnect()
    resizeObserver = new ResizeObserver(scheduleMeasure)
    resizeObserver.observe(el)
  }
}

function isPageLoading() {
  const indicators = document.querySelectorAll('.spinner, [aria-busy="true"]')
  for (const el of indicators) {
    if (el.closest('[data-testid="feature-tour-step"]')) continue
    if (isVisible(el)) return true
  }
  return false
}

function watchForTargetPassively(name, seq) {
  disconnectPassiveObserver()
  if (!name || typeof MutationObserver === 'undefined' || !document.body) return
  passiveObserver = new MutationObserver(() => {
    if (seq !== locateSeq) {
      disconnectPassiveObserver()
      return
    }
    const el = findTarget(name)
    if (el) {
      disconnectPassiveObserver()
      attachTarget(el, { scroll: false })
    }
  })
  passiveObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 'class', 'hidden']
  })
}

function waitForTarget(name, seq, { passiveOnly = false } = {}) {
  const immediate = findTarget(name)
  if (immediate) return Promise.resolve(immediate)
  if (passiveOnly) return Promise.resolve(null)

  return new Promise((resolve) => {
    let settled = false
    let observer = null
    let idleTimer = null
    let hardTimer = null
    let checkInterval = null

    const finish = (el) => {
      if (settled) return
      settled = true
      if (observer) observer.disconnect()
      if (idleTimer) clearTimeout(idleTimer)
      if (hardTimer) clearTimeout(hardTimer)
      if (checkInterval) clearInterval(checkInterval)
      resolve(el)
    }

    const scheduleIdleCheck = () => {
      if (settled) return
      if (isPageLoading()) {
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        return
      }
      if (!idleTimer) {
        idleTimer = setTimeout(() => {
          if (seq !== locateSeq) {
            finish(null)
            return
          }
          const el = findTarget(name)
          if (el) {
            finish(el)
          } else if (isPageLoading()) {
            idleTimer = null
          } else {
            finish(null)
          }
        }, TARGET_IDLE_WAIT_MS)
      }
    }

    const check = () => {
      if (seq !== locateSeq) {
        finish(null)
        return
      }
      const el = findTarget(name)
      if (el) {
        finish(el)
        return
      }
      scheduleIdleCheck()
    }

    if (typeof MutationObserver !== 'undefined' && document.body) {
      observer = new MutationObserver(check)
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden']
      })
    }

    hardTimer = setTimeout(() => finish(seq === locateSeq ? findTarget(name) : null), TARGET_WAIT_MS)
    checkInterval = setInterval(check, TARGET_CHECK_INTERVAL_MS)
    scheduleIdleCheck()
  })
}

function preloadRouteComponents(location) {
  if (!location) return
  try {
    const resolved = router.resolve(location)
    for (const record of resolved.matched || []) {
      if (prefetchedChunks.has(record.path)) continue
      prefetchedChunks.add(record.path)
      const comps = record.components || {}
      for (const comp of Object.values(comps)) {
        if (typeof comp === 'function' && comp.length === 0 && !comp.render && !comp.setup) {
          Promise.resolve().then(() => comp()).catch(() => {})
        }
      }
    }
  } catch (_) {
    // Ignore unresolvable prefetch locations.
  }
}

function resolveStepLocation(tourId, step) {
  if (step.route) return Promise.resolve(step.route)
  if (typeof step.resolveRoute === 'function') {
    const key = `${tourId || ''}:${step.id}`
    let pending = prefetchedRouteLocations.get(key)
    if (!pending) {
      pending = Promise.resolve()
        .then(() => step.resolveRoute({ api, tradesStore }))
        .catch((error) => {
          console.error('Feature tour step could not resolve its page:', error)
          return null
        })
      prefetchedRouteLocations.set(key, pending)
    }
    return pending
  }
  return Promise.resolve(null)
}

function prefetchStep(tourId, step) {
  if (!tourId || !step) return
  if (step.route) {
    preloadRouteComponents(step.route)
  } else if (typeof step.resolveRoute === 'function') {
    resolveStepLocation(tourId, step).then(preloadRouteComponents)
  }
}

async function locateStep() {
  const step = currentStep.value
  const tourId = activeTour.value?.id
  if (!step) return
  const seq = ++locateSeq
  releaseTarget()
  locating.value = true
  stepUnavailable.value = false

  // Warm the next step's route chunk and async route resolver while this step runs.
  prefetchStep(tourId, steps.value[stepIndex.value + 1])

  const location = await resolveStepLocation(tourId, step)
  if (seq !== locateSeq) return
  stepRouteLocation.value = location
  if (!location && (step.route || step.resolveRoute)) {
    stepUnavailable.value = true
  }

  if (location) {
    try {
      if (!isOnLocation(location)) {
        await router.push(location)
      }
    } catch (error) {
      console.error('Feature tour navigation failed:', error)
    }
  }
  if (seq !== locateSeq) return

  if (step.target && !stepUnavailable.value) {
    await nextTick()
    if (seq !== locateSeq) return
    const el = await waitForTarget(step.target, seq, { passiveOnly: !!step.targetRequiresInteraction })
    if (seq !== locateSeq) return
    if (el) {
      attachTarget(el, { scroll: true })
      await nextTick()
      measure()
    } else {
      // Keep watching passively so if the user opens the relevant panel or
      // scrolls to reveal the target, the spotlight snaps onto it live.
      watchForTargetPassively(step.target, seq)
    }
  }

  locating.value = false
  track('feature_tour_step_viewed', {
    tour_id: activeTour.value?.id,
    step_id: step.id,
    step_index: stepIndex.value,
    anchored: !!targetRect.value
  })
  await nextTick()
  titleEl.value?.focus({ preventScroll: true })
}

function goTo(index) {
  tourStore.goToStep(index)
}

function startPending() {
  const tour = pendingTour.value
  if (!tour) return
  track('feature_tour_started', { tour_id: tour.id })
  offerHandled.value = true
  tourStore.start(tour.id)
}

function dismissPending() {
  const tour = pendingTour.value
  if (!tour) return
  track('feature_tour_dismissed', { tour_id: tour.id, step_index: null, from: 'prompt' })
  offerHandled.value = true
  tourStore.finish(tour.id, 'dismissed', null)
}

function dismissActive() {
  const tour = activeTour.value
  if (!tour) return
  track('feature_tour_dismissed', { tour_id: tour.id, step_index: stepIndex.value, from: 'tour' })
  // Closing a tour also answers this visit's offer: do not pop the next one.
  offerHandled.value = true
  locateSeq++
  prefetchedRouteLocations.clear()
  releaseTarget()
  tourStore.finish(tour.id, 'dismissed', stepIndex.value)
}

function completeActive() {
  const tour = activeTour.value
  if (!tour) return
  track('feature_tour_completed', { tour_id: tour.id })
  offerHandled.value = true
  locateSeq++
  prefetchedRouteLocations.clear()
  releaseTarget()
  tourStore.finish(tour.id, 'completed', stepIndex.value)
}

function onKeydown(event) {
  if (event.key === 'Escape' && activeTour.value && !document.querySelector('.modal-overlay, .modal-backdrop')) {
    dismissActive()
  }
}

// Re-locate whenever the tour or step changes.
watch(
  () => [tourStore.active?.tourId, stepIndex.value, steps.value.length],
  ([tourId]) => {
    if (tourId && currentStep.value) {
      locateStep()
    } else {
      locateSeq++
      releaseTarget()
      locating.value = false
    }
  },
  { immediate: true }
)

// The user navigated somewhere else mid-step: drop the stale spotlight and
// look for the target again on the new page.
watch(
  () => route.fullPath,
  () => {
    if (activeTour.value && currentStep.value && !locating.value) {
      releaseTarget()
      const step = currentStep.value
      if (step.target) {
        const seq = ++locateSeq
        waitForTarget(step.target, seq, { passiveOnly: !!step.targetRequiresInteraction }).then(el => {
          if (seq !== locateSeq) return
          if (el) {
            attachTarget(el, { scroll: false })
          } else {
            watchForTargetPassively(step.target, seq)
          }
        })
      }
    }
  }
)

// ?tour=<id> replays a tour (clears the user's record first).
watch(
  () => route.query.tour,
  async (tourId) => {
    if (typeof tourId !== 'string' || !findFeatureTour(tourId)) return
    prefetchedRouteLocations.clear()
    const { tour: _tour, ...query } = route.query
    await router.replace({ path: route.path, query, hash: route.hash })
    await tourStore.replay(tourId)
  },
  { immediate: true }
)

watch(showPrompt, (visible) => {
  if (visible) {
    const tour = pendingTour.value
    track('feature_tour_prompt_shown', { tour_id: tour?.id })
    const firstStep = stepsForUser(tour, { isPro: isProUser.value })[0]
    prefetchStep(tour?.id, firstStep)
  }
}, { immediate: true })

onMounted(() => {
  readBottomInset()
  if (typeof MutationObserver !== 'undefined' && document.body) {
    bodyStyleObserver = new MutationObserver(readBottomInset)
    bodyStyleObserver.observe(document.body, { attributes: true, attributeFilter: ['style'] })
  }
  window.addEventListener('scroll', scheduleMeasure, { passive: true, capture: true })
  window.addEventListener('resize', scheduleMeasure, { passive: true })
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('scroll', scheduleMeasure, { capture: true })
  window.removeEventListener('resize', scheduleMeasure)
  document.removeEventListener('keydown', onKeydown)
  bodyStyleObserver?.disconnect()
  bodyStyleObserver = null
  if (frame) cancelAnimationFrame(frame)
  locateSeq++
  releaseTarget()
})
</script>

<style scoped>
.feature-tour-spotlight {
  /* Dims everything except the feature; clicks still pass through. */
  box-shadow: 0 0 0 9999px rgba(17, 24, 39, 0.45);
  transition: top 160ms ease-out, left 160ms ease-out, width 160ms ease-out, height 160ms ease-out;
}

.feature-tour-enter {
  animation: feature-tour-in 220ms ease-out both;
}

@keyframes feature-tour-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .feature-tour-spotlight {
    transition: none;
  }
  .feature-tour-enter {
    animation: none;
  }
}
</style>
