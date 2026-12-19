<template>
  <!-- Pro users: render the real section -->
  <slot v-if="isProUser" />

  <!-- Everyone else: blurred placeholder (never real data) + upgrade overlay -->
  <div v-else class="relative" data-testid="pro-locked-section">
    <div
      v-if="showProLock"
      class="absolute inset-0 z-10 flex items-center justify-center bg-white/60 dark:bg-gray-900/60 backdrop-blur-sm rounded-lg"
    >
      <section role="region" :aria-label="heading" class="modal-panel text-center p-6 max-w-md mx-4">
        <svg class="mx-auto h-12 w-12 text-primary-700 dark:text-primary-400 mb-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
        </svg>
        <h3 class="modal-title mb-2">{{ heading }}</h3>
        <p class="text-gray-600 dark:text-gray-400 mb-6">{{ description }}</p>
        <router-link
          :to="pricingLink"
          class="btn-primary py-3"
          @click="trackClick"
        >
          {{ ctaLabel }}
        </router-link>
      </section>
    </div>

    <div class="card filter blur-sm pointer-events-none select-none" aria-hidden="true">
      <div class="card-body">
        <h3 class="heading-card mb-4">{{ title }}</h3>
        <div class="space-y-3" :class="minHeightClass">
          <div v-for="n in 6" :key="n" class="h-6 rounded bg-gray-100 dark:bg-gray-800" :style="{ width: `${95 - n * 9}%` }"></div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useProAccess } from '@/composables/useProAccess'
import { useProUpgradeCta } from '@/composables/useProUpgradeCta'

const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, required: true },
  // Feature key for the pricing deep link and upgrade_prompt_* analytics.
  // Without it the events report the route name (e.g. "dashboard").
  feature: { type: String, default: null },
  // Optional human name for the heading: "<featureName> is a Pro feature".
  featureName: { type: String, default: null },
  minHeightClass: { type: String, default: 'min-h-[18rem]' }
})

const { isProUser, showProLock } = useProAccess()

const heading = computed(() => (props.featureName ? `${props.featureName} is a Pro feature` : 'Pro Feature'))

const { ctaLabel, pricingLink, trackClick } = useProUpgradeCta({
  feature: () => props.feature,
  placement: 'locked_section',
  variant: 'blur_overlay',
  visible: showProLock
})
</script>
