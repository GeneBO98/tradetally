import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '@/services/api'

export const useYearWrappedStore = defineStore('yearWrapped', () => {
  // State
  const wrappedData = ref(null)
  const loading = ref(false)
  const error = ref(null)
  const showBanner = ref(false)
  const bannerYear = ref(null)
  const isModalOpen = ref(false)
  const currentSlide = ref(0)
  let bannerCheckedAt = 0
  let bannerCheckInFlight = null
  let bannerUserId = null
  const BANNER_CHECK_TTL_MS = 5 * 60 * 1000
  const snapshotKey = userId => `tt-wrapped-banner:${userId}`

  // The last answer for this user, so the dashboard can lay the banner out on
  // first paint instead of inserting it after the status request returns.
  function seedBannerStatus(userId) {
    if (!userId) return false
    if (bannerUserId !== userId) {
      bannerUserId = userId
      bannerCheckedAt = 0
      showBanner.value = false
      bannerYear.value = null
    }
    try {
      const saved = JSON.parse(localStorage.getItem(snapshotKey(userId)) || 'null')
      if (saved && typeof saved.show === 'boolean') {
        showBanner.value = saved.show && Number.isInteger(saved.year)
        bannerYear.value = showBanner.value ? saved.year : null
        return true
      }
    } catch {
      // Storage unavailable or corrupt: wait for the request.
    }
    return false
  }

  function saveBannerSnapshot() {
    if (!bannerUserId) return
    try {
      localStorage.setItem(snapshotKey(bannerUserId), JSON.stringify({ show: showBanner.value, year: bannerYear.value }))
    } catch {
      // Storage unavailable: the banner still works for this page view.
    }
  }

  function hasDisciplineData(data) {
    const d = data?.discipline
    if (!d) return false
    return (
      (d.diaryEntries || 0) > 0 ||
      (d.qualityGrades?.gradedTrades || 0) > 0 ||
      (d.stopLossUsagePercent || 0) > 0 ||
      (d.achievementsEarned || 0) > 0
    )
  }

  // Ordered slide keys matching YearWrappedModal.vue
  const slideKeys = computed(() => {
    const data = wrappedData.value
    if (!data) return []

    const keys = [
      'intro',
      'totalTrades',
      'totalPnL',
      'winRate'
    ]

    if ((data.rMetrics?.tradesWithR || 0) > 0) {
      keys.push('rMultiples')
    }

    keys.push('topTrade', 'topSymbol', 'patterns')

    if (hasDisciplineData(data)) {
      keys.push('discipline')
    }

    keys.push('streaks')

    if (data.comparison?.hasPreviousYear) {
      keys.push('yoy')
    }

    if (data.monthlyBreakdown?.some(m => m.trades > 0)) {
      keys.push('monthly')
    }

    keys.push('summary')
    return keys
  })

  const totalSlides = computed(() => slideKeys.value.length)

  // Check if banner should be shown (cached 5 min + in-flight dedup)
  async function checkBannerStatus({ force = false } = {}) {
    if (!force && bannerCheckedAt > 0 && Date.now() - bannerCheckedAt < BANNER_CHECK_TTL_MS) {
      return
    }
    if (bannerCheckInFlight) return bannerCheckInFlight

    bannerCheckInFlight = (async () => {
      try {
        const response = await api.get('/year-wrapped/banner-status')
        if (response.data.success) {
          showBanner.value = response.data.data.show
          bannerYear.value = response.data.data.year
          saveBannerSnapshot()
        }
        bannerCheckedAt = Date.now()
      } catch (err) {
        console.warn('[YEAR_WRAPPED] Failed to check banner status:', err.message)
        showBanner.value = false
      } finally {
        bannerCheckInFlight = null
      }
    })()

    return bannerCheckInFlight
  }

  // Fetch Year Wrapped data for a specific year
  async function fetchYearWrapped(year, forceRegenerate = false) {
    loading.value = true
    error.value = null

    try {
      const endpoint = forceRegenerate
        ? `/year-wrapped/${year}/regenerate`
        : `/year-wrapped/${year}`
      const method = forceRegenerate ? 'post' : 'get'

      const response = await api[method](endpoint)
      if (response.data.success) {
        wrappedData.value = response.data.data
        currentSlide.value = 0
      }
    } catch (err) {
      console.error('[YEAR_WRAPPED] Failed to fetch data:', err)
      error.value = err.response?.data?.error || 'Failed to load Year Wrapped data'
    } finally {
      loading.value = false
    }
  }

  async function regenerateYearWrapped(year) {
    return fetchYearWrapped(year, true)
  }

  function dismissBannerForSession() {
    showBanner.value = false
  }

  async function markAsViewed(year) {
    try {
      await api.post(`/year-wrapped/${year}/viewed`)
    } catch (err) {
      console.warn('[YEAR_WRAPPED] Failed to mark as viewed:', err.message)
    }
  }

  function openModal() {
    currentSlide.value = 0
    isModalOpen.value = true
  }

  function closeModal() {
    isModalOpen.value = false
    if (wrappedData.value?.year) {
      markAsViewed(wrappedData.value.year)
    }
  }

  function nextSlide() {
    if (currentSlide.value < totalSlides.value - 1) {
      currentSlide.value++
    }
  }

  function prevSlide() {
    if (currentSlide.value > 0) {
      currentSlide.value--
    }
  }

  function goToSlide(index) {
    if (index >= 0 && index < totalSlides.value) {
      currentSlide.value = index
    }
  }

  function reset() {
    wrappedData.value = null
    loading.value = false
    error.value = null
    currentSlide.value = 0
    isModalOpen.value = false
    bannerCheckedAt = 0
    bannerCheckInFlight = null
  }

  return {
    wrappedData,
    loading,
    error,
    showBanner,
    bannerYear,
    isModalOpen,
    currentSlide,
    slideKeys,
    totalSlides,
    checkBannerStatus,
    seedBannerStatus,
    fetchYearWrapped,
    regenerateYearWrapped,
    dismissBannerForSession,
    markAsViewed,
    openModal,
    closeModal,
    nextSlide,
    prevSlide,
    goToSlide,
    reset
  }
})
