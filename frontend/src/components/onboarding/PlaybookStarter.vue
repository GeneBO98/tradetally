<template>
  <details v-if="hasSessions" class="card" :open="open" @toggle="open = $event.target.open">
    <summary class="cursor-pointer p-5 font-semibold">Start with a template or draft a playbook with AI</summary>
    <div v-if="open" class="px-5 pb-5">
      <PracticeSetup :profile="profile" v-slot="{template, choice}">
        <button type="button" class="btn-secondary" :disabled="busy" @click="preview = { ...template, source: 'template' }; message = ''">Preview template</button>
        <div class="border-t border-gray-200 pt-4 dark:border-gray-700">
          <p class="mb-3 max-w-2xl text-sm">AI uses your chosen style and focus plus counts of closed trades, winners, recorded stops, later entries and short holds across all accounts for up to 21 trading dates. Requires five real closed trades. Your AI provider receives these summaries.</p>
          <button type="button" :disabled="busy" class="btn-primary" @click="generate(choice)">{{ busy ? 'Drafting…' : 'Analyze my trades and draft rules' }}</button>
          <p role="status" class="mt-2 text-sm">{{ busy ? 'You can leave this page. The draft will be here when you come back.' : message }}</p>
        </div>
      </PracticeSetup>
      <article v-if="preview" class="ph-no-capture ph-mask mt-4 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
        <h3 class="heading-sub">{{ preview.name }}</h3>
        <p>{{ preview.description }}</p>
        <p v-if="preview.requireStopLoss">Grading rule · Require a recorded stop</p>
        <ul class="my-3 list-disc pl-5"><li v-for="(rule,i) in preview.rules" :key="i">{{ rule }}</li></ul>
        <p class="mb-3 text-sm">Check each suggestion. This replaces any unsaved form edits and starts a new profile. Your saved profiles stay unchanged.</p>
        <button class="btn-primary" @click="use">Edit in profile form</button>
      </article>
    </div>
  </details>
</template>
<script setup>
import { ref, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import api from '@/services/api'
import { useBackgroundTask } from '@/composables/useBackgroundTask'
import PracticeSetup from './PracticeSetup.vue'
const emit = defineEmits(['use'])
const expanded = useRoute()?.query?.starter === '1'
const open = ref(expanded)
const hasSessions = ref(false)
const profile = ref(null)
const preview = ref(null)
const message = ref('')
onMounted(async () => {
  resume()
  try {
    const { data } = await api.get('/playbooks/practice')
    profile.value = data.profile
    hasSessions.value = !!data.sessions?.length
  } catch { /* Wait until closed sessions can be verified. */ }
})
const { running: busy, start, resume, clear } = useBackgroundTask('playbook_draft', {
  // A draft is not saved anywhere until it is used, so it waits here.
  keep: true,
  onDone(data, { resumed }) {
    message.value = (data.draft ? 'Draft based on ' + data.days + ' trading dates. ' : 'Could not read the draft. Try the template. ')
    if (data.draft) preview.value = { ...data.draft, timeframe: data.style, source: 'ai' }
    else clear()
    if (resumed) open.value = true
  },
  onFailed(e, { resumed }) {
    message.value = e.response?.data?.message || 'Draft unavailable. Try the template.'
    if (resumed) open.value = true
  }
})
watch(busy, value => { if (value) open.value = true })
function generate(choice) {
  message.value = ''
  preview.value = null
  start('/playbooks/practice/suggest', { ...choice, consent: true })
}
function use() {
  if (preview.value.source === 'ai') clear()
  emit('use', preview.value)
}
</script>
