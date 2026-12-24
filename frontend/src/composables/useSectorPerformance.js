import { computed, onScopeDispose, ref, watch } from 'vue'
import api from '@/services/api'
import { useVisibilityPolling } from './useVisibilityPolling'

const MAX_STALLED_CHECKS = 6

// A null query means the sector chart is not in use. Own the request and its
// progress timer together so a late response can never restart polling.
export function useSectorPerformance(query) {
  const result = ref({})
  const loadingSectors = ref(false)
  const loadingSectorRefresh = ref(false)
  const showCompletionMessage = ref(false)
  const stalled = ref(0)
  const paused = computed(() => stalled.value >= MAX_STALLED_CHECKS)
  const pending = computed(() => result.value.uncategorizedSymbols || 0)
  const allSectorData = computed(() => result.value.sectors || [])
  const categorizationProgress = computed(() => {
    const { totalSymbols: total = 0, processedSymbols: completed = 0 } = result.value
    return { total, completed, percentage: total ? Math.round(completed / total * 100) : 0 }
  })
  let controller
  let completionTimer

  async function load(refresh) {
    if (!query.value || controller) return
    const request = new AbortController()
    controller = request
    const loading = refresh ? loadingSectorRefresh : loadingSectors
    loading.value = true
    try {
      const path = refresh ? '/analytics/sectors/refresh' : '/analytics/sectors'
      const { data } = await api.get(path, { params: query.value, signal: request.signal })
      if (request.signal.aborted) return
      const previous = pending.value
      result.value = data
      if (!refresh) return
      stalled.value = pending.value < previous ? 0 : stalled.value + 1
      if (previous && !pending.value && data.totalSymbols > 0) {
        showCompletionMessage.value = true
        completionTimer = setTimeout(() => { showCompletionMessage.value = false }, 3000)
      }
    } catch (error) {
      if (request.signal.aborted) return
      stalled.value = error.response?.status === 429 ? MAX_STALLED_CHECKS : stalled.value + 1
      console.error('Failed to load sector performance', error)
    } finally {
      if (controller === request) {
        loading.value = false
        controller = null
      }
    }
  }

  function cancel() {
    controller?.abort()
    controller = null
    clearTimeout(completionTimer)
  }

  watch(query, params => {
    cancel()
    loadingSectors.value = loadingSectorRefresh.value = showCompletionMessage.value = false
    result.value = {}
    stalled.value = 0
    if (params) load(false)
  }, { immediate: true })
  onScopeDispose(cancel)

  useVisibilityPolling(() => load(true), 15000, {
    enabled: computed(() => Boolean(query.value) && pending.value > 0 && !paused.value)
  })

  function refreshSectorData() {
    stalled.value = 0
    return load(true)
  }

  return {
    allSectorData, sectorStats: result, categorizationProgress, loadingSectors, loadingSectorRefresh,
    showCompletionMessage, paused, refreshSectorData
  }
}
