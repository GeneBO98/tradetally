<template>
  <div :class="TONES[tone].box">
    <div class="flex items-center justify-between">
      <span class="text-sm font-semibold text-gray-900 dark:text-white">{{ label }}</span>
      <span :class="TONES[tone].badge">{{ TONES[tone].text }}</span>
    </div>
    <ul class="mt-2 list-disc pl-4 space-y-0.5 text-xs text-gray-700 dark:text-gray-300">
      <li v-for="r in h.reasons" :key="r">{{ r }}</li>
    </ul>
  </div>
</template>

<script setup>
// One hour's verdict card: hour label, verdict badge and the plain-English reasons.
defineProps({
  h: { type: Object, required: true },
  label: { type: String, required: true },
  tone: { type: String, required: true }
})

const TONES = {
  avoid: {
    text: 'Avoid',
    box: 'callout-danger',
    badge: 'badge-danger'
  },
  caution: {
    text: 'Caution',
    box: 'callout-warning',
    badge: 'badge-warning'
  },
  focus: {
    text: 'Focus',
    box: 'callout-success',
    badge: 'badge-success'
  },
  promising: {
    text: 'Promising',
    box: 'card-dense card-dense-body border-green-200 dark:border-green-500/30',
    badge: 'badge-success'
  },
  unclear: {
    text: 'Unclear',
    box: 'card-dense card-dense-body',
    badge: 'badge-neutral'
  }
}
</script>
