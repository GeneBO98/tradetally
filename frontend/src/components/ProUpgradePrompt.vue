<template>
  <!-- Only show upgrade prompts if billing is enabled -->
  <div v-if="shouldShowUpgradePrompt">
    <!-- Centered Card Style (for full page replacements) -->
    <div v-if="variant === 'card'" class="card mb-6">
    <div class="card-body text-center py-12">
      <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-primary-100 dark:bg-primary-900/20 mb-4">
        <SparklesIcon class="h-6 w-6 text-primary-700 dark:text-primary-400" />
      </div>
      <h3 class="heading-card mb-2">{{ heading }}</h3>
      <p class="text-gray-600 dark:text-gray-400 mb-6">
        {{ description }}
      </p>
      <router-link :to="pricingLink" class="btn btn-primary" @click="trackClick">
        {{ ctaLabel }}
      </router-link>
    </div>
  </div>

  <!-- Banner Style (for inline notices) -->
  <div v-else-if="variant === 'banner'" class="callout-warning mb-8">
    <div class="flex">
      <div class="flex-shrink-0">
        <ExclamationTriangleIcon class="h-5 w-5 text-yellow-600 dark:text-yellow-400" />
      </div>
      <div class="ml-3">
        <p class="text-sm text-yellow-700">
          <strong>{{ heading }}:</strong> {{ description }}
          <router-link :to="pricingLink" class="font-medium underline" @click="trackClick">{{ ctaLabel }}</router-link>
        </p>
      </div>
    </div>
  </div>

  <!-- Compact Style (for smaller spaces) -->
  <div v-else-if="variant === 'compact'" class="text-center py-8">
    <div class="text-gray-500 dark:text-gray-400 mb-4">
      <SparklesIcon class="mx-auto h-6 w-6 text-primary-700 dark:text-primary-400" />
    </div>
    <p class="text-sm text-gray-600 dark:text-gray-400 mb-4">{{ description }}</p>
    <router-link :to="pricingLink" class="btn btn-sm btn-primary" @click="trackClick">
      {{ ctaLabel }}
    </router-link>
    </div>
  </div>
</template>

<script setup>
import { ExclamationTriangleIcon, SparklesIcon } from '@heroicons/vue/24/outline'
import { computed } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useProUpgradeCta } from '@/composables/useProUpgradeCta'

const props = defineProps({
  // Style variant: 'card', 'banner', or 'compact'
  variant: {
    type: String,
    default: 'card',
    validator: (value) => ['card', 'banner', 'compact'].includes(value)
  },
  // Description of the Pro feature
  description: {
    type: String,
    required: true
  },
  // Feature key for the pricing deep link and upgrade_prompt_* analytics
  // (e.g. 'behavioral_analytics'). Falls back to the route name.
  feature: {
    type: String,
    default: null
  },
  // Human name for the heading: "<featureName> is a Pro feature".
  featureName: {
    type: String,
    default: null
  },
  // Where the prompt sits, reported with the analytics events.
  placement: {
    type: String,
    default: 'feature_gate'
  }
})

const authStore = useAuthStore()

// Only show upgrade prompts if billing is enabled (not self-hosted)
const shouldShowUpgradePrompt = computed(() => {
  // If user data hasn't loaded yet, don't show the prompt
  if (!authStore.user) return false

  // If billing is disabled (self-hosted), don't show upgrade prompts
  return authStore.user.billingEnabled !== false
})

const heading = computed(() => (props.featureName ? `${props.featureName} is a Pro feature` : 'Pro Feature'))

const { ctaLabel, pricingLink, trackClick } = useProUpgradeCta({
  feature: () => props.feature,
  placement: props.placement,
  variant: () => props.variant,
  visible: shouldShowUpgradePrompt
})
</script>
