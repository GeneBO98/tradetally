<template>
  <button type="button" class="btn-secondary relative gap-2" aria-haspopup="dialog"
    :aria-expanded="open" :aria-label="active ? 'Filters (active)' : 'Filters'">
    <FunnelIcon class="h-4 w-4" aria-hidden="true" />
    <span :class="{ 'hidden sm:inline': iconOnMobile }">Filters</span>
    <span v-if="count" aria-hidden="true"
      class="absolute -right-1 -top-1 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary-700 px-1 text-xs font-semibold text-white ring-2 ring-white dark:ring-gray-900"
    >{{ count }}</span>
    <span v-else-if="active" aria-hidden="true"
      class="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-primary-500 ring-2 ring-white dark:ring-gray-900"></span>
  </button>
</template>

<script setup>
import { FunnelIcon } from '@heroicons/vue/24/outline'
import { computed } from 'vue'
import { describeTradeFilters } from '@/utils/filterSummary'

const props = defineProps({
  open: Boolean,
  filters: Object,
  count: Number,
  iconOnMobile: Boolean,
  hasActiveFilters: Boolean
})
const active = computed(() => props.hasActiveFilters || describeTradeFilters(props.filters).length > 0)
</script>
