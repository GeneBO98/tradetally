<template>
  <div class="min-h-screen bg-gray-100 dark:bg-gray-900">
    <!-- Loading state -->
    <div v-if="initialLoading" class="flex items-center justify-center min-h-screen">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Error state -->
    <div v-else-if="error" class="flex flex-col items-center justify-center min-h-screen p-8 text-center">
      <div class="w-14 h-14 rounded-full bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 flex items-center justify-center mb-4">
        <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01M10.29 3.86l-7.5 13A1 1 0 003.65 18.5h16.7a1 1 0 00.86-1.64l-7.5-13a1 1 0 00-1.72 0z" />
        </svg>
      </div>
      <h1 class="heading-page mb-2">Unable to load Year Wrapped</h1>
      <p class="text-gray-600 dark:text-gray-400 mb-6 max-w-md">{{ error }}</p>
      <button @click="router.push('/dashboard')" class="btn-primary">
        Return to Dashboard
      </button>
    </div>

    <!-- No data state -->
    <div v-else-if="!yearWrappedStore.wrappedData || yearWrappedStore.wrappedData.totalTrades === 0" class="flex flex-col items-center justify-center min-h-screen p-8 text-center">
      <div class="w-14 h-14 rounded-full bg-primary-100 dark:bg-primary-900/30 text-primary-700 dark:text-primary-400 flex items-center justify-center mb-4">
        <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      </div>
      <h1 class="heading-page mb-2">No closed trades for {{ year }}</h1>
      <p class="text-gray-600 dark:text-gray-400 mb-6 max-w-md">
        Import your trades for {{ year }} to generate your Year in Review.
      </p>
      <div class="flex items-center gap-3">
        <button @click="router.push('/trades/import')" class="btn-primary">
          Import Trades
        </button>
        <button @click="router.push('/dashboard')" class="btn-secondary">
          Dashboard
        </button>
      </div>
    </div>

    <!-- Year Wrapped Modal (auto-opens) -->
    <YearWrappedModal v-if="yearWrappedStore.wrappedData && yearWrappedStore.wrappedData.totalTrades > 0" />
  </div>
</template>

<script setup>
import { ref, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useYearWrappedStore } from '@/stores/yearWrapped'
import YearWrappedModal from '@/components/yearWrapped/YearWrappedModal.vue'

const route = useRoute()
const router = useRouter()
const yearWrappedStore = useYearWrappedStore()

const loading = ref(true)
const initialLoading = ref(true)
const error = ref(null)
const year = ref(new Date().getFullYear())

async function loadYear(targetYear) {
  year.value = targetYear
  error.value = null
  loading.value = true

  if (isNaN(year.value) || year.value < 2000 || year.value > new Date().getFullYear()) {
    error.value = 'Invalid year specified'
    loading.value = false
    initialLoading.value = false
    return
  }

  try {
    await yearWrappedStore.fetchYearWrapped(year.value)
    if (yearWrappedStore.error) {
      error.value = yearWrappedStore.error
    } else if (yearWrappedStore.wrappedData && yearWrappedStore.wrappedData.totalTrades > 0) {
      yearWrappedStore.openModal()
    }
  } catch (err) {
    error.value = err.message || 'Failed to load Year Wrapped data'
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

onMounted(() => {
  const paramYear = route.params.year ? parseInt(route.params.year, 10) : new Date().getFullYear()
  loadYear(paramYear)
})

watch(() => route.params.year, (newYear) => {
  if (!newYear) return
  const parsed = parseInt(newYear, 10)
  if (!isNaN(parsed) && parsed !== year.value) {
    loadYear(parsed)
  }
})

// Watch for modal close and redirect to dashboard
watch(() => yearWrappedStore.isModalOpen, (isOpen) => {
  if (!isOpen && yearWrappedStore.wrappedData && !loading.value) {
    router.push('/dashboard')
  }
})
</script>
