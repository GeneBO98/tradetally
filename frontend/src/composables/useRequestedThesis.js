import { computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/**
 * A warning about why a position was bought links to ?thesis=SYMBOL, which opens
 * that reason. The link is dropped from the URL once the reason is closed, or
 * when the position is not listed (sold, or hidden by the account filter), so
 * it cannot open later out of nowhere.
 */
export function useRequestedThesis(positions, ready) {
  const route = useRoute()
  const router = useRouter()

  const isRequested = (position) =>
    route.query.thesis === position.symbol &&
    (route.query.contracts === 'true') === (position.hasOwnQuote === false)

  const clearRequest = () => {
    if (!route.query.thesis) return
    const { thesis, contracts, ...query } = route.query
    router.replace({ query })
  }

  const missing = computed(() => Boolean(route.query.thesis) && ready.value && !positions.value.some(isRequested))
  watch(missing, (isMissing) => { if (isMissing) clearRequest() }, { immediate: true })

  return { isRequested, clearRequest }
}
