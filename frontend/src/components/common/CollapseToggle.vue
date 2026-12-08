<template>
  <button
    type="button"
    class="btn-ghost btn-sm shrink-0"
    :aria-expanded="open ? 'true' : 'false'"
    :aria-controls="controls || undefined"
    :aria-label="`${open ? 'Collapse' : 'Expand'} ${label}`"
    :title="open ? 'Collapse' : 'Expand'"
    @click="$emit('toggle')"
  >
    <ChevronDownIcon
      class="h-5 w-5 transition-transform motion-reduce:transition-none"
      :class="open ? 'rotate-180' : ''"
      aria-hidden="true"
    />
  </button>
</template>

<script setup>
import { ChevronDownIcon } from '@heroicons/vue/24/outline'

defineProps({
  open: { type: Boolean, required: true },
  label: { type: String, required: true },
  controls: { type: String, default: '' }
})

defineEmits(['toggle'])
</script>
