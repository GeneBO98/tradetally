<template>
  <!-- Pro users, admins, and billing-disabled (self-hosted) instances get the real view. -->
  <slot v-if="hasAccess" />

  <!-- Free users: page title + lock card in place of the view, so none of the
       view's Pro-only API calls run. Nothing renders while the user loads. -->
  <div v-else-if="showLock" class="content-wrapper py-5" data-testid="pro-route-gate">
    <div class="mb-4">
      <h1 class="heading-page">{{ gate.title }}</h1>
      <p v-if="gate.summary" class="mt-1 text-sm text-gray-600 dark:text-gray-400">
        {{ gate.summary }}
      </p>
    </div>
    <ProUpgradePrompt
      variant="card"
      placement="route_gate"
      :feature="gate.feature"
      :feature-name="gate.title"
      :description="gate.description"
    />
  </div>
</template>

<script setup>
import { computed } from 'vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useProAccess } from '@/composables/useProAccess'
import { useRegistrationMode } from '@/composables/useRegistrationMode'

defineProps({
  // { feature, title, summary, description } from constants/proRouteGates.js
  gate: { type: Object, required: true }
})

const { isProUser, isTierResolved } = useProAccess()
const { registrationConfig, isBillingEnabled } = useRegistrationMode()

// Either billing signal turning off unlocks everything: the instance config
// (fetched by the router guard before these routes resolve) or the user's
// own billingEnabled flag (folded into isProUser).
const billingDisabled = computed(() => !!registrationConfig.value && !isBillingEnabled.value)
const hasAccess = computed(() => billingDisabled.value || isProUser.value)
const showLock = computed(() => !hasAccess.value && isTierResolved.value)
</script>
