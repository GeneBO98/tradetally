<template>
  <label class="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
    MAE/MFE units
    <BaseSelect v-model="excursion_display_unit" size="sm" auto-width :searchable="false" aria-label="Excursion unit"
      title="R requires a stop loss defining positive risk. Points measure price movement per share or contract."
      :options="[
        { value: 'auto', label: 'Default' },
        { value: 'dollars', label: 'Currency' },
        { value: 'points', label: 'Points' },
        { value: 'r', label: 'R multiples' }
      ]" />
  </label>
</template>

<script setup>
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useExcursionDisplay } from '@/composables/useExcursionDisplay'
const { excursion_display_unit } = useExcursionDisplay()
</script>
