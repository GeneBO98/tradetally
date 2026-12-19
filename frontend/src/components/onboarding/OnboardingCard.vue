<template>
  <div
    v-if="!closed"
    class="card border-primary-200 dark:border-primary-800 bg-primary-50/50 dark:bg-primary-900/20 mb-6"
    role="region"
    aria-labelledby="onboarding-card-title"
  >
    <div class="card-body">
      <div class="flex items-start gap-3">
        <div class="flex-1 min-w-0">
          <!-- Step indicator -->
          <div v-if="step && totalSteps" class="flex items-center gap-3 mb-2">
            <span class="text-xs font-medium text-primary-700 dark:text-primary-400">
              Step {{ step }} of {{ totalSteps }}
            </span>
            <div class="flex-1 max-w-[200px] h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
              <div
                class="h-full bg-primary-600 dark:bg-primary-500 rounded-full transition-all duration-300"
                :style="{ width: `${(step / totalSteps) * 100}%` }"
              ></div>
            </div>
          </div>

          <h2 id="onboarding-card-title" class="heading-card">
            {{ title }}
          </h2>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            {{ description }}
          </p>
          <slot />
          <div class="mt-4 flex flex-wrap gap-2">
            <button
              v-if="ctaRoute"
              type="button"
              class="btn-primary"
              :disabled="busy"
              @click="goToRoute"
            >
              {{ ctaLabel }}
            </button>
            <button
              v-else
              type="button"
              class="btn-primary"
              :disabled="busy"
              @click="handleDone"
            >
              {{ ctaLabel }}
            </button>
            <button
              type="button"
              class="btn-ghost btn-sm"
              :disabled="busy"
              @click="handleSkip"
            >
              Skip tour
            </button>
          </div>
        </div>
        <button
          type="button"
          class="btn-icon p-1"
          aria-label="Dismiss"
          :disabled="busy"
          @click="handleSkip"
        >
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useNotification } from '@/composables/useNotification'

const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, required: true },
  ctaLabel: { type: String, required: true },
  ctaRoute: { type: String, default: null },
  step: { type: Number, default: null },
  totalSteps: { type: Number, default: null },
  nextStep: { type: Number, default: null },
  tourType: { type: String, default: 'free' } // 'free' or 'pro'
})

const router = useRouter()
const authStore = useAuthStore()
const { showSuccess } = useNotification()

// One click per action: the buttons lock while the step is saved, and Skip
// hides the card at once instead of waiting for the request.
const busy = ref(false)
const closed = ref(false)

const finishesTour = () => !!(props.nextStep && props.totalSteps && props.nextStep > props.totalSteps)

function showWrapUp() {
  showSuccess("You're set up", 'Next: import the rest of your history so every stat reflects all of your trading.', {
    duration: 15000,
    actions: [
      { label: 'Import trades', style: 'primary', onClick: () => router.push({ name: 'import' }) },
      { label: 'Connect a broker', onClick: () => router.push({ name: 'broker-sync' }) }
    ]
  })
}

async function goToRoute() {
  if (busy.value) return
  busy.value = true
  try {
    // Advance to next step before navigating
    if (props.nextStep) {
      await authStore.advanceOnboardingStep(props.nextStep, props.tourType)
    }
    if (props.ctaRoute) {
      await router.push({ name: props.ctaRoute })
    }
    // The last step lands on another page; close the tour with a next step.
    if (finishesTour() && props.tourType === 'free') showWrapUp()
  } finally {
    busy.value = false
  }
}

async function handleDone() {
  if (busy.value) return
  busy.value = true
  try {
    if (props.nextStep) {
      await authStore.advanceOnboardingStep(props.nextStep, props.tourType)
      if (finishesTour() && props.tourType === 'free') showWrapUp()
    } else {
      await authStore.skipOnboarding(props.tourType)
    }
  } finally {
    busy.value = false
  }
}

async function handleSkip() {
  if (busy.value) return
  busy.value = true
  closed.value = true
  try {
    await authStore.skipOnboarding(props.tourType)
  } finally {
    busy.value = false
  }
}
</script>
