<template>
  <div
    v-if="yearWrappedStore.showBanner && yearWrappedStore.bannerYear"
    class="relative overflow-hidden bg-primary-700 dark:bg-primary-800 rounded-lg p-4 mb-6 shadow-sm border border-primary-600 dark:border-primary-700"
  >
    <div class="relative flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
      <div class="flex items-center gap-3.5">
        <div class="flex-shrink-0 w-10 h-10 rounded-lg bg-white/15 flex items-center justify-center text-white">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
          </svg>
        </div>
        <div>
          <p class="text-xs uppercase tracking-wider font-semibold text-primary-100">
            Year in Review
          </p>
          <h3 class="text-base sm:text-lg font-semibold text-white">
            Your {{ yearWrappedStore.bannerYear }} Trading Wrapped is ready
          </h3>
        </div>
      </div>

      <div class="flex items-center gap-2.5 w-full sm:w-auto">
        <button
          @click="handleViewWrapped"
          :disabled="opening"
          class="flex-1 sm:flex-none px-4 py-2 bg-white text-primary-800 font-semibold text-sm rounded-lg hover:bg-primary-50 transition-colors text-center shadow-sm inline-flex items-center justify-center gap-2"
        >
          <span v-if="opening" class="spinner spinner-xs"></span>
          <span>{{ opening ? 'Loading...' : 'View Wrapped' }}</span>
        </button>
        <button
          @click="handleDismiss"
          class="p-2 text-primary-100 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
          aria-label="Dismiss Year Wrapped banner"
          title="Dismiss"
        >
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useYearWrappedStore } from '@/stores/yearWrapped'

const yearWrappedStore = useYearWrappedStore()
const opening = ref(false)

async function handleViewWrapped() {
  if (opening.value) return
  opening.value = true
  try {
    await yearWrappedStore.fetchYearWrapped(yearWrappedStore.bannerYear)
    yearWrappedStore.openModal()
  } finally {
    opening.value = false
  }
}

function handleDismiss() {
  yearWrappedStore.dismissBannerForSession()
}
</script>
