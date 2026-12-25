<template>
  <div class="card card-body">
    <!-- Header -->
    <div class="flex items-center justify-between mb-6">
      <div>
        <h3 class="heading-card flex items-center">
          <SparklesIcon class="w-5 h-5 mr-2 text-primary-700" />
          AI Journal Analysis
        </h3>
        <p class="text-sm text-gray-600 dark:text-gray-400 mt-1">
          Get AI-powered insights and recommendations from your journal entries
        </p>
      </div>
      <button
        v-if="!showAnalysisForm && !analysis"
        @click="showAnalysisForm = true"
        class="btn-primary flex items-center"
      >
        <SparklesIcon class="w-4 h-4 mr-2" />
        Analyze Journal
      </button>
    </div>

    <!-- Date Range Selection Form -->
    <div v-if="showAnalysisForm && !analyzing" class="mb-6">
      <div class="bg-gray-50 dark:bg-gray-700 p-4 rounded-lg">
        <h4 class="heading-card mb-4">Select Analysis Period</h4>
        
        <!-- Quick Date Presets -->
        <div class="mb-4">
          <p class="text-sm text-gray-600 dark:text-gray-400 mb-2">Quick Select:</p>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="preset in datePresets"
              :key="preset.label"
              @click="selectDatePreset(preset)"
              class="btn-secondary btn-sm dark:bg-gray-600 dark:border-gray-500 dark:hover:bg-gray-500 dark:text-gray-200"
            >
              {{ preset.label }}
            </button>
          </div>
        </div>

        <!-- Custom Date Range -->
        <div class="grid grid-cols-2 gap-4 mb-4">
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Start Date
            </label>
            <BaseDatePicker
              v-model="startDate"
              @change="selected_preset = ''"
              :max="endDate" />
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              End Date
            </label>
            <BaseDatePicker
              v-model="endDate"
              @change="selected_preset = ''"
              :min="startDate"
              :max="today" />
          </div>
        </div>

        <!-- Action Buttons -->
        <div class="flex justify-end space-x-3">
          <button
            @click="cancelAnalysis"
            class="btn-secondary"
          >
            Cancel
          </button>
          <button
            @click="startAnalysis"
            :disabled="!startDate || !endDate"
            class="btn-primary flex items-center"
            :class="{ 'opacity-50 cursor-not-allowed': !startDate || !endDate }" > <SparklesIcon class="w-4 h-4 mr-2" /> Start Analysis </button> </div> </div> </div> <!-- Loading State --> <div v-if="analyzing" class="text-center py-8"> <div class="spinner spinner-lg mx-auto mb-4"></div> <h3 class="heading-card mb-2">Analyzing Your Journal</h3> <p class="text-gray-600 dark:text-gray-400"> AI is reviewing your entries from {{ startDate }} to {{ endDate }}... </p> <div class="mt-4 text-sm text-gray-500 dark:text-gray-400"> Complex analyses can take several minutes. You can leave this page and come back to it. </div> </div> <!-- Analysis Results --> <div v-if="analysis && !analyzing" class="space-y-6"> <!-- Analysis Header --> <div class="flex items-center justify-between"> <div> <h4 class="heading-card"> Analysis Results </h4> <p class="text-sm text-gray-600 dark:text-gray-400"> Period: {{ formatDate(startDate) }} - {{ formatDate(endDate) }} ({{ entriesAnalyzed }} entries analyzed) </p> </div> <button @click="startNewAnalysis" class="btn-secondary" > New Analysis </button> </div> <!-- Analysis Content --> <AIReportRenderer :content="analysis" /> <!-- Actions --> <div class="flex justify-end space-x-3 pt-4 border-t border-gray-200 dark:border-gray-600"> <button @click="shareAnalysis" class="btn-secondary flex items-center" > <ShareIcon class="w-4 h-4 mr-2" /> Share </button> <button @click="saveAnalysis" class="btn-primary flex items-center" > <BookmarkIcon class="w-4 h-4 mr-2" /> Save Analysis </button> </div> </div> <!-- Error State --> <div v-if="error" class="callout-danger"> <div class="flex items-start"> <ExclamationTriangleIcon class="w-5 h-5 text-red-600 dark:text-red-400 mt-0.5 mr-3 flex-shrink-0" /> <div> <h3 class="heading-sub text-red-600 dark:text-red-200"> Analysis Failed </h3> <p class="text-sm text-red-600 dark:text-red-400 mt-1"> {{ error }} </p> <button @click="clearError" class="text-sm text-red-600 dark:text-red-400 underline mt-2" > Try Again </button> </div> </div> </div> </div> </template> <script setup> 
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { resolveDatePreset, monthPresetOptions } from'@/utils/datePresets'
import { formatLocalDate } from '@/utils/date'
import { ref, computed, onMounted, watch } from 'vue'
import { subDays, subWeeks, startOfWeek } from 'date-fns'
import { formatTradeDate } from '@/utils/date'
import { useDiaryStore } from '@/stores/diary'
import AIReportRenderer from '@/components/ai/AIReportRenderer.vue'
import {
  SparklesIcon,
  ExclamationTriangleIcon,
  ShareIcon,
  BookmarkIcon
} from '@heroicons/vue/24/outline'

const diaryStore = useDiaryStore()

// Component state
const showAnalysisForm = ref(false)
const analyzing = computed(() => diaryStore.journalAnalysis?.status === 'processing')
const analysis = computed(() => diaryStore.journalAnalysis?.analysis || null)
const error = computed(() => diaryStore.journalAnalysis?.error || null)
const entriesAnalyzed = computed(() => diaryStore.journalAnalysis?.entriesAnalyzed || 0)

// Date range
const today = resolveDatePreset('today').end_date
const selected_preset = ref('')
const startDate = ref('')
const endDate = ref(today)

// Date presets
const datePresets = ref([
  {
    label: 'Last 7 days',
    start: () => subDays(new Date(), 7),
    end: () => new Date()
  },
  {
    label: 'Last 2 weeks',
    start: () => subWeeks(new Date(), 2),
    end: () => new Date()
  },
  {
    label: 'This week',
    start: () => startOfWeek(new Date()),
    end: () => new Date()
  },
  ...monthPresetOptions.map(option => ({ ...option }))
])

// Methods
const selectDatePreset = (preset) => {
  selected_preset.value = preset.value || ''
  if (selected_preset.value) {
    const range = resolveDatePreset(selected_preset.value)
    startDate.value = range.start_date
    endDate.value = range.end_date
  } else {
    startDate.value = formatLocalDate(preset.start())
    endDate.value = formatLocalDate(preset.end())
  }
}

const startAnalysis = async () => {
  if (selected_preset.value) selectDatePreset({ value: selected_preset.value })
  showAnalysisForm.value = false
  await diaryStore.startJournalAnalysis(startDate.value, endDate.value)
}

const cancelAnalysis = () => {
  showAnalysisForm.value = false
  startDate.value = ''
  endDate.value = today
}

const clearError = () => {
  diaryStore.dismissJournalAnalysis()
  showAnalysisForm.value = true
}

const startNewAnalysis = () => {
  diaryStore.dismissJournalAnalysis()
  showAnalysisForm.value = true
}

const formatDate = (dateString) => {
  return formatTradeDate(dateString, 'MMM d, yyyy')
}

const shareAnalysis = () => {
  if (navigator.share) {
    navigator.share({
      title: 'Trading Journal Analysis',
      text: `Journal Analysis (${formatDate(startDate.value)} - ${formatDate(endDate.value)}):\n\n${analysis.value}`
    })
  } else {
    // Fallback: copy to clipboard
    navigator.clipboard.writeText(analysis.value)
    // You could add a toast notification here
  }
}

const saveAnalysis = () => {
  // Create a downloadable text file
  const blob = new Blob([
    `Trading Journal Analysis\n` +
    `Period: ${formatDate(startDate.value)} - ${formatDate(endDate.value)}\n` +
    `Entries Analyzed: ${entriesAnalyzed.value}\n\n` +
    `${analysis.value}`
  ], { type: 'text/plain' })
  
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `journal-analysis-${startDate.value}-to-${endDate.value}.txt`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// Initialize with last week as default
selectDatePreset(datePresets.value[0])

// An analysis started earlier shows the period it was run for.
watch(() => diaryStore.journalAnalysis, current => {
  if (!current) return
  startDate.value = current.startDate
  endDate.value = current.endDate
}, { immediate: true })

onMounted(() => diaryStore.resumeJournalAnalysis())
</script>
