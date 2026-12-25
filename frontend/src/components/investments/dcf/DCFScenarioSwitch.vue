<template>
  <div class="segmented shrink-0 self-start overflow-visible" role="group" aria-label="Scenario">
    <button
      v-for="option in DCF_SCENARIOS"
      :key="option.key"
      type="button"
      class="segment disabled:cursor-not-allowed disabled:opacity-40"
      :class="{ 'segment-active': option.key === activeKey }"
      :aria-pressed="option.key === activeKey"
      :disabled="!results[`projection_${option.key}`]"
      @click="scenario = option.key"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { DCF_SCENARIOS, resolveScenario } from '@/utils/dcfProjection'

const props = defineProps({
  results: {
    type: Object,
    required: true
  }
})

const scenario = defineModel({ type: String, required: true })
const activeKey = computed(() => resolveScenario(props.results, scenario.value))
</script>
