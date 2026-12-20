<template>
  <div>
    <div v-if="error" class="callout-danger" role="alert">
      <p>{{ error }}</p>
      <button type="button" class="btn-link mt-2" @click="$emit('retry')">Try again</button>
    </div>
    <p v-else-if="loading || !ready" class="py-6 text-center text-sm text-gray-500 dark:text-gray-400" role="status">
      Crunching your trades…
    </p>
    <slot v-else />
  </div>
</template>

<script setup>
// Shared loading / error wrapper for the views driven by /analytics/hours/assessment.
defineProps({
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
  ready: { type: Boolean, default: false }
})
defineEmits(['retry'])
</script>
