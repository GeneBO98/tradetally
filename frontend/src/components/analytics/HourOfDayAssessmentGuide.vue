<template>
  <div>
    <button
      type="button"
      class="btn-link"
      :aria-expanded="show"
      :aria-controls="id"
      @click="show = !show"
    >
      {{ show ? 'Hide explanation' : 'How this works' }}
      <svg class="h-3.5 w-3.5 transition-transform" :class="{ 'rotate-180': show }" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
      </svg>
    </button>
    <div v-if="show" :id="id" class="mt-2 space-y-1 text-xs leading-5 text-gray-500 dark:text-gray-400">
      <p>
        We reshuffle your trades in each hour thousands of times and count how often that hour still loses (or makes) money.
        We look at the typical trade, so one or two huge trades can't decide an hour.
        Because many hours are checked at once, a few would look good or bad by pure chance, so we raise the bar to account for that.
        An hour is only marked Avoid or Focus if it also held up in both the first and the second half of your period.
      </p>
      <p>
        Hours with fewer than {{ minSample }} trades aren't judged. This is based only on your past trades and can't promise how future trades will go.
      </p>
      <p>
        Methods, if you want to look them up: bootstrap resampling (Efron), 20% trimmed mean (Wilcox), Benjamini–Hochberg false discovery rate, split-half stability check.
      </p>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'

defineProps({
  minSample: { type: Number, default: 10 }
})

const show = ref(false)
const id = `hour-assessment-guide-${Math.random().toString(36).slice(2, 8)}`
</script>
