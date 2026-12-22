<template>
  <span
    v-if="warnings.length > 0"
    :class="badgeClass"
    :title="title"
    :aria-label="title"
  >
    <ExclamationTriangleIcon class="h-3 w-3" aria-hidden="true" />
    <span>{{ needsTradeReview(warnings) ? 'Check' : 'Import' }}</span>
  </span>
</template>

<script setup>
import { computed } from 'vue'
import { ExclamationTriangleIcon } from '@heroicons/vue/24/outline'
import { tradeBadgeClass } from '@/utils/tradeBadges'
import { getTradeImportWarnings, importWarningsTitle, needsTradeReview } from '@/utils/importWarnings'

const props = defineProps({
  trade: {
    type: Object,
    required: true,
  },
})

const warnings = computed(() => getTradeImportWarnings(props.trade))
const title = computed(() => importWarningsTitle(warnings.value))
const badgeClass = tradeBadgeClass('warning')
</script>
