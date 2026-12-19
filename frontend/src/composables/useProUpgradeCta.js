import { computed, ref, toValue, watch } from 'vue'
import { useRoute } from 'vue-router'
import api from '@/services/api'
import { useAuthStore } from '@/stores/auth'
import { useAnalytics } from '@/composables/useAnalytics'

// Shared call to action for every Pro gate (route locks, locked sections,
// inline prompts, the Weekly Edge Report setting) so they all say the same
// thing, link to the same place and report the same analytics.

export const TRIAL_CTA_LABEL = 'Start 14-day free trial'
export const PLANS_CTA_LABEL = 'See Pro plans'

/**
 * Pricing deep link: `feature` tells the pricing page which feature the reader
 * was blocked on, `redirect` returns them here after checkout.
 */
export function buildPricingLink(feature, redirect) {
  const params = new URLSearchParams()
  if (feature) params.set('feature', feature)
  params.set('redirect', redirect || '/')
  return `/pricing?${params.toString()}`
}

/**
 * Trial eligibility from GET /billing/subscription. Anyone with a subscription
 * record, a running trial, or a trial on file is not eligible; unknown means
 * not eligible so the CTA never promises a trial the server will refuse.
 */
export function isTrialEligible(data) {
  if (!data || typeof data !== 'object') return false
  if (data.subscription) return false
  if (data.isOnTrial === true) return false
  return data.has_used_trial === false
}

// One lookup per signed-in user, shared by every gate on the page.
const trialStatus = ref({ userId: null, eligible: null })
let pendingLookup = null

export function loadTrialEligibility(userId) {
  if (!userId) return Promise.resolve(false)
  if (trialStatus.value.userId === userId && trialStatus.value.eligible !== null) {
    return Promise.resolve(trialStatus.value.eligible)
  }
  if (pendingLookup && pendingLookup.userId === userId) return pendingLookup.promise

  const promise = Promise.resolve()
    .then(() => api.get('/billing/subscription'))
    .then(response => isTrialEligible(response?.data?.data))
    .catch(() => false)
    .then(eligible => {
      trialStatus.value = { userId, eligible }
      return eligible
    })
    .finally(() => {
      if (pendingLookup?.promise === promise) pendingLookup = null
    })
  pendingLookup = { userId, promise }
  return promise
}

export function resetTrialEligibility() {
  trialStatus.value = { userId: null, eligible: null }
  pendingLookup = null
}

/**
 * @param {object} options
 * @param {string|import('vue').Ref|Function} options.feature  feature key sent to /pricing and analytics
 * @param {string} options.placement  where the prompt sits (route_gate, locked_section, ...)
 * @param {string|import('vue').Ref|Function} [options.variant]
 * @param {import('vue').Ref<boolean>|Function} options.visible  true while the prompt is on screen
 */
export function useProUpgradeCta(options = {}) {
  const route = useRoute()
  const authStore = useAuthStore()
  const analytics = useAnalytics()

  const featureKey = computed(() => toValue(options.feature) || null)
  const trialEligible = computed(() => (
    !!authStore.user?.id &&
    trialStatus.value.userId === authStore.user.id &&
    trialStatus.value.eligible === true
  ))
  const ctaLabel = computed(() => (trialEligible.value ? TRIAL_CTA_LABEL : PLANS_CTA_LABEL))
  const pricingLink = computed(() => buildPricingLink(featureKey.value, route?.fullPath))

  function eventProps() {
    return {
      feature: featureKey.value || route?.name || route?.path || 'unknown',
      placement: options.placement || 'feature_gate',
      variant: toValue(options.variant) || null,
      path: route?.path || null,
      cta: trialEligible.value ? 'trial' : 'plans'
    }
  }

  function trackClick() {
    analytics.track('upgrade_prompt_clicked', eventProps())
  }

  let impressionTracked = false
  watch(
    () => !!toValue(options.visible),
    (visible) => {
      if (!visible || impressionTracked) return
      impressionTracked = true
      // Report the impression once the label is settled so `cta` is accurate.
      loadTrialEligibility(authStore.user?.id).then(() => {
        analytics.track('upgrade_prompt_shown', eventProps())
      })
    },
    { immediate: true }
  )

  return { ctaLabel, pricingLink, trackClick, trialEligible, featureKey }
}

export default useProUpgradeCta
