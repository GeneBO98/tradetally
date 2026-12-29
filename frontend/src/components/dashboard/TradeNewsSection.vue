<template>
  <div class="card-dense">
      <div class="card-header flex items-center justify-between">
        <h3 class="heading-card">Latest News</h3>
        <button
          @click="refreshNews"
          :disabled="loading"
          class="btn-secondary btn-sm"
        >
          <span v-if="loading" class="spinner spinner-xs spinner-current mr-2"></span><ArrowPathIcon v-else class="w-4 h-4 mr-1.5" />
          Refresh
        </button>
      </div>
    <div class="card-dense-body">
      <div v-if="loading && !newsItems.length" class="flex justify-center py-8">
        <div class="spinner spinner-md"></div>
      </div>

      <div v-else-if="error" class="text-center py-8">
        <div class="text-red-500 dark:text-red-400 mb-2">
          <ExclamationTriangleIcon class="w-6 h-6 mx-auto mb-3" />
          {{ error }}
        </div>
        <button
          @click="fetchNews"
          class="btn-link"
        >
          Try again
        </button>
      </div>

      <div v-else-if="!newsItems.length" class="text-center py-8">
        <p class="text-gray-500 dark:text-gray-400">No news available for your open positions.</p>
      </div>

      <div v-else class="space-y-4">
        <div v-for="(newsGroup, symbol) in groupedNews" :key="symbol">
          <div class="mb-2">
            <h4 class="heading-sub flex items-center">
              <span class="badge-neutral mr-2">{{ symbol }}</span>
              <span class="text-xs text-gray-500 dark:text-gray-400">{{ newsGroup.length }} article{{ newsGroup.length !== 1 ? 's' : '' }}</span>
            </h4>
          </div>
          <div class="divide-y divide-gray-200 dark:divide-gray-700">
            <article
              v-for="(item, index) in newsGroup"
              :key="item.id"
              v-show="expandedSymbols[symbol] || index < 3"
              class="relative -mx-card px-card py-3 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors"
            >
              <div class="flex items-start justify-between">
                <div class="flex-1 min-w-0">
                  <h5 class="text-sm font-medium text-gray-900 dark:text-white mb-1">
                    <a
                      :href="item.url"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="link-cover line-clamp-2"
                    >
                      {{ item.headline }}
                    </a>
                  </h5>
                  <p class="text-xs text-gray-600 dark:text-gray-400 line-clamp-2 mb-1">
                    {{ item.summary }}
                  </p>
                  <div class="flex items-center text-xs text-gray-500 dark:text-gray-400">
                    <span>{{ item.source }}</span>
                    <span class="mx-1">•</span>
                    <time :datetime="item.datetime">{{ formatNewsDate(item.datetime) }}</time>
                  </div>
                </div>
              </div>
            </article>
          </div>
          <button
            v-if="newsGroup.length > 3"
            @click="toggleExpanded(symbol)"
            class="btn-link mt-2"
          >
            {{ expandedSymbols[symbol] ? 'Show less' : `Show ${newsGroup.length - 3} more` }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ArrowPathIcon, ExclamationTriangleIcon } from '@heroicons/vue/24/outline'
import { ref, computed, onMounted, watch } from 'vue'
import api from '@/services/api'

const props = defineProps({
  symbols: {
    type: Array,
    required: true
  }
})

const newsItems = ref([])
const loading = ref(false)
const error = ref(null)
const expandedSymbols = ref({})

const groupedNews = computed(() => {
  const grouped = {}
  newsItems.value.forEach(item => {
    if (!grouped[item.symbol]) {
      grouped[item.symbol] = []
    }
    grouped[item.symbol].push(item)
  })
  return grouped
})

const formatNewsDate = (timestamp) => {
  const date = new Date(timestamp * 1000)
  const now = new Date()
  const diffMs = now - date
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)

  if (diffMins < 60) {
    return `${diffMins}m ago`
  } else if (diffHours < 24) {
    return `${diffHours}h ago`
  } else if (diffDays < 7) {
    return `${diffDays}d ago`
  } else {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }
}

const toggleExpanded = (symbol) => {
  expandedSymbols.value[symbol] = !expandedSymbols.value[symbol]
}

const fetchNews = async () => {
  if (!props.symbols.length) {
    newsItems.value = []
    return
  }

  loading.value = true
  error.value = null

  try {
    const response = await api.get('/trades/news', {
      params: {
        symbols: props.symbols.join(',')
      }
    })

    newsItems.value = response.data
  } catch (err) {
    console.error('Failed to fetch news:', err)
    error.value = err.response?.data?.error || 'Failed to load news. Please try again later.'
  } finally {
    loading.value = false
  }
}

const refreshNews = async () => {
  if (!props.symbols.length) return

  loading.value = true
  error.value = null

  try {
    const response = await api.post('/trades/news/refresh', {
      symbols: props.symbols.join(',')
    })

    newsItems.value = response.data
  } catch (err) {
    console.error('Failed to refresh news:', err)
    error.value = err.response?.data?.error || 'Failed to refresh news. Please try again later.'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  fetchNews()
})

watch(() => props.symbols, () => {
  fetchNews()
}, { deep: true })
</script>

<style scoped>
.line-clamp-2 {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>