<template>
  <div class="space-y-4">
    <div class="grid gap-4 sm:grid-cols-2">
      <div>
        <label :for="id + '-style'" class="mb-1 block text-sm font-medium">How do you usually trade?</label>
        <BaseSelect :id="id + '-style'" v-model="style" :options="styleOptions" />
      </div>
      <div>
        <label :for="id + '-focus'" class="mb-1 block text-sm font-medium">What would you like to work on?</label>
        <BaseSelect :id="id + '-focus'" v-model="focus" :options="focusOptions" />
      </div>
    </div>
    <div class="border-l-2 border-primary-500 pl-4">
      <h3 class="heading-sub">{{ template.description }}</h3>
      <ul class="mt-2 list-disc space-y-1 pl-4 text-sm">
        <li v-for="rule in template.rules" :key="rule">{{ rule }}</li>
      </ul>
    </div>
    <slot :template="template" :choice="{ style, focus }" />
  </div>
</template>
<script setup>
import { computed, ref, watch, useId } from 'vue'
import { styles, focuses, starter } from '@/utils/practice'
import BaseSelect from '../common/BaseSelect.vue'

const id = useId()
const options = choices => Object.entries(choices).map(([value, [label]]) => ({ value, label }))
const styleOptions = options(styles)
const focusOptions = options(focuses)
const props = defineProps({ profile: Object })
const style = ref('')
const focus = ref('plan')
watch(() => props.profile, value => {
  if (value && Object.hasOwn(styles,value.style) && Object.hasOwn(focuses,value.focus)) {
    style.value = value.style
    focus.value = value.focus
  }
}, { immediate: true })
const template = computed(() => starter(style.value,focus.value))
</script>
