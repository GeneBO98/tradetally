<template>
  <details v-if="hasSessions" class="card" :open="expanded" @toggle="open = $event.target.open">
    <summary class="cursor-pointer p-5 font-semibold">Start with a template or draft a playbook with AI</summary>
    <div v-if="open" class="px-5 pb-5">
      <PracticeSetup :profile="profile" v-slot="{template, choice}">
        <button type="button" class="btn-secondary" :disabled="busy" @click="preview = { ...template, source: 'template' }; message = ''">Preview template</button>
        <div class="border-t border-gray-200 pt-4 dark:border-gray-700">
          <p class="mb-3 max-w-2xl text-sm">AI uses your chosen style and focus plus counts of closed trades, winners, recorded stops, later entries and short holds across all accounts for up to 21 trading dates. Requires five real closed trades. Your AI provider receives these summaries.</p>
          <button type="button" :disabled="busy" class="btn-primary" @click="generate(choice)">{{ busy ? 'Drafting…' : 'Analyze my trades and draft rules' }}</button>
          <p role="status" class="mt-2 text-sm">{{ message }}</p>
        </div>
      </PracticeSetup>
      <article v-if="preview" class="ph-no-capture ph-mask mt-4 rounded-lg bg-gray-50 p-4 dark:bg-gray-800">
        <h3 class="heading-sub">{{ preview.name }}</h3>
        <p>{{ preview.description }}</p>
        <p v-if="preview.requireStopLoss">Grading rule · Require a recorded stop</p>
        <ul class="my-3 list-disc pl-5"><li v-for="(rule,i) in preview.rules" :key="i">{{ rule }}</li></ul>
        <p class="mb-3 text-sm">Check each suggestion. This replaces any unsaved form edits and starts a new profile. Your saved profiles stay unchanged.</p>
        <button class="btn-primary" @click="$emit('use',preview)">Edit in profile form</button>
      </article>
    </div>
  </details>
</template>
<script setup>
import { ref, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import api from '@/services/api'
import PracticeSetup from './PracticeSetup.vue'
defineEmits(['use'])
const expanded = useRoute()?.query?.starter === '1'
const open = ref(expanded)
const hasSessions = ref(false)
const profile = ref(null)
const preview = ref(null)
const busy = ref(false)
const message = ref('')
onMounted(async () => {
  try {
    const { data } = await api.get('/playbooks/practice')
    profile.value = data.profile
    hasSessions.value = !!data.sessions?.length
  } catch { /* Wait until closed sessions can be verified. */ }
})
async function generate(choice) {
  busy.value = true
  message.value = ''
  preview.value = null
  try {
    const { data } = await api.post('/playbooks/practice/suggest', { ...choice, consent: true }, { timeout: 120000 })
    message.value = (data.draft ? 'Draft based on ' + data.days + ' trading dates. ' : 'Could not read the draft. Try the template. ')
    if (data.draft) preview.value = { ...data.draft, timeframe: choice.style, source: 'ai' }
  } catch (e) { message.value = e.response?.data?.message || 'Draft unavailable. Try the template.' }
  finally { busy.value = false }
}
</script>
