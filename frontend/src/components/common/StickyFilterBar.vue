<template>
  <!--
    Zero-height sticky anchor: the bar floats over the content instead of
    taking space in the flow, so showing it never shifts the page. It sits
    below the 3.5rem mobile top bar and near the top on desktop.
  -->
  <div class="sticky top-16 z-20 h-0 lg:top-3">
    <Transition
      enter-active-class="transition duration-150 ease-out motion-reduce:transition-none"
      enter-from-class="-translate-y-2 opacity-0"
      leave-active-class="transition duration-100 ease-in motion-reduce:transition-none"
      leave-to-class="-translate-y-2 opacity-0"
    >
      <div
        v-show="visible"
        class="flex items-center gap-2 rounded-lg border border-gray-200 bg-white/95 px-3 py-1.5 shadow-sm backdrop-blur-sm dark:border-gray-700 dark:bg-gray-800/95"
        data-testid="sticky-filter-bar"
        data-tour="sticky-trade-filters"
      >
        <FunnelIcon class="h-4 w-4 shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />
        <div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto whitespace-nowrap py-0.5">
          <span v-if="chips.length === 0" class="text-sm text-gray-600 dark:text-gray-400">{{ emptyLabel }}</span>
          <span
            v-for="chip in chips"
            :key="chip.key"
            class="inline-flex shrink-0 items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700 dark:bg-gray-700 dark:text-gray-200"
          >{{ chip.label }}</span>
        </div>
        <button
          type="button"
          class="btn-secondary btn-sm shrink-0"
          :aria-expanded="overlay ? (overlayOpen ? 'true' : 'false') : undefined"
          @click="openFilters"
        >
          Filters
          <span
            v-if="chips.length > 0"
            class="ml-1.5 inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-primary-700 px-1.5 text-xs font-semibold text-white"
          >{{ chips.length }}</span>
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm hidden shrink-0 sm:inline-flex"
          title="Back to top"
          aria-label="Back to top"
          @click="scrollToTop"
        >
          <ArrowUpIcon class="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </Transition>
  </div>

  <!--
    Overlay for pages whose filter panel lives inline: the page teleports its
    own TradeFilters instance into #FILTER_OVERLAY_TARGET while this is open,
    so there is one filter state and the reader keeps their scroll position.
    No inner max-height: it would clip TradeFilters' absolutely positioned
    dropdowns, so the overlay itself scrolls.
  -->
  <Teleport v-if="overlay" to="body">
    <div
      v-show="overlayOpen"
      class="modal-overlay overflow-y-auto px-4 py-8"
      @click.self="closeOverlay"
    >
      <div
        class="modal-panel mx-auto w-full"
        :class="compactOverlay ? 'max-w-lg' : 'max-w-5xl'"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sticky-filter-overlay-title"
      >
        <div class="flex items-center justify-between border-b border-gray-200 px-5 py-3 dark:border-gray-700">
          <h2 id="sticky-filter-overlay-title" class="modal-title">Filters</h2>
          <button type="button" class="btn-icon p-1" aria-label="Close filters" @click="closeOverlay">
            <XMarkIcon class="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div :id="FILTER_OVERLAY_TARGET" class="p-5"></div>
      </div>
    </div>
  </Teleport>
</template>

<script>
// Pages wrap their inline TradeFilters in
// <Teleport defer :to="`#${FILTER_OVERLAY_TARGET}`" :disabled="!overlayOpen">
export const FILTER_OVERLAY_TARGET = 'sticky-filter-overlay-target'
</script>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { FunnelIcon, ArrowUpIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { describeTradeFilters } from '@/utils/filterSummary'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'

const props = defineProps({
  // Applied filters (TradeFilters' clean shape or a page superset of it)
  filters: { type: Object, default: () => ({}) },
  // The page's filter card (element or component); the bar shows once it
  // has scrolled above the viewport
  anchor: { type: [Object, null], default: null },
  // Extra leading chips for page-specific controls (e.g. dashboard range)
  extraChips: { type: Array, default: () => [] },
  // Pages with their own date control pass false
  includeDates: { type: Boolean, default: true },
  // true: the bar hosts the filter overlay (v-model:overlay-open);
  // false: clicking Filters emits `open` and the page shows its own modal
  overlay: { type: Boolean, default: false },
  overlayOpen: { type: Boolean, default: false },
  compactOverlay: { type: Boolean, default: false },
  emptyLabel: { type: String, default: 'All trades' }
})

const emit = defineEmits(['open', 'update:overlayOpen'])

const { selectedAccount, selectedAccountLabel } = useGlobalAccountFilter()

const scrolledPast = ref(false)
const visible = computed(() => scrolledPast.value && !props.overlayOpen)

const chips = computed(() => {
  // Several pages keep the global account outside their filter object and
  // add it at request time; show it either way.
  const own = props.filters?.accounts
  const ownAccounts = Array.isArray(own) ? own.join(',') : (own || '')
  const effective = {
    ...(props.filters || {}),
    accounts: ownAccounts || selectedAccount.value || ''
  }
  const extras = props.extraChips
    .filter(Boolean)
    .map((label, index) => ({ key: `extra-${index}`, label }))
  return [
    ...extras,
    ...describeTradeFilters(effective, {
      accountLabel: effective.accounts === selectedAccount.value ? selectedAccountLabel.value : '',
      includeDates: props.includeDates
    })
  ]
})

function openFilters() {
  if (props.overlay) {
    emit('update:overlayOpen', true)
  } else {
    emit('open')
  }
}

function closeOverlay() {
  emit('update:overlayOpen', false)
}

function scrollToTop() {
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
}

function onKeydown(event) {
  if (event.key === 'Escape' && props.overlayOpen) closeOverlay()
}

// Lock page scroll behind the overlay; the overlay scrolls on its own
watch(() => props.overlayOpen, (open) => {
  if (!props.overlay) return
  document.body.style.overflow = open ? 'hidden' : ''
  if (open) {
    document.addEventListener('keydown', onKeydown)
  } else {
    document.removeEventListener('keydown', onKeydown)
  }
})

let observer = null

function anchorElement() {
  const anchor = props.anchor
  if (!anchor) return null
  if (anchor instanceof Element) return anchor
  return anchor.$el instanceof Element ? anchor.$el : null
}

function observe() {
  observer?.disconnect()
  observer = null
  const element = anchorElement()
  if (!element || typeof IntersectionObserver === 'undefined') return
  observer = new IntersectionObserver(([entry]) => {
    // Only once the card is ABOVE the viewport, not while it is still below
    scrolledPast.value = !entry.isIntersecting && entry.boundingClientRect.top < 0
  }, { threshold: 0 })
  observer.observe(element)
}

watch(() => props.anchor, observe)
onMounted(observe)

onBeforeUnmount(() => {
  observer?.disconnect()
  document.removeEventListener('keydown', onKeydown)
  if (props.overlay && props.overlayOpen) document.body.style.overflow = ''
})
</script>
