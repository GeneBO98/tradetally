<template>
  <!-- The one way back from a sub-page. Sits above `.page-header`, so the title
       keeps its left edge, and names the place it leads to. -->
  <component :is="to ? 'router-link' : 'button'" v-bind="to ? { to } : { type: 'button' }" class="page-back">
    <ChevronLeftIcon class="h-4 w-4 shrink-0" aria-hidden="true" />
    {{ label }}
  </component>
</template>

<script setup>
import { ChevronLeftIcon } from '@heroicons/vue/24/outline'

defineProps({
  // Destination name ("Watchlists"), or plain "Back" when it returns to
  // wherever the user came from.
  label: { type: String, default: 'Back' },
  // Route location. Omit it and handle @click when the way back is computed.
  to: { type: [String, Object], default: null }
})
</script>
