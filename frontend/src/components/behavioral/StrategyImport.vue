<template>
  <details ref="panel" class="border-y border-gray-200 dark:border-gray-700 py-3">
    <summary class="cursor-pointer font-medium text-primary-700 dark:text-primary-400">Build or import a strategy</summary>
    <div class="my-3 flex flex-wrap gap-2">
      <button v-for="tab in tabs" :key="tab" type="button" :disabled="busy || reading"
        :class="tab === active ? 'btn-tint btn-sm' : 'btn-secondary btn-sm'" :aria-pressed="tab === active"
        @click="active = tab; error = ''">{{ tab }}</button>
    </div>
    <p v-if="error" role="alert" class="mb-2 break-words text-red-600 dark:text-red-400">{{ error }}</p>
    <div v-show="active === 'Builder'">
      <div class="mb-3 flex flex-wrap gap-2">
        <button type="button" class="btn-secondary btn-sm" @click="releaseDraft(); review({ name: '' })">New strategy</button>
        <button v-if="current" type="button" class="btn-secondary btn-sm" @click="review(current)">Edit active rules</button>
      </div>
      <p v-if="message" role="status" class="mb-2 text-data-secondary">{{ message }}</p>
      <fieldset :disabled="busy">
        <StrategyBuilder :key="revision" :initial="initial" @error="error = $event" @apply="releaseDraft(); run($event)" @save="save" @json="showJson" />
      </fieldset>
    </div>
    <StrategyLibrary v-if="active === 'Library'" @review="review" />
    <div v-if="active === 'AI draft'" class="space-y-3">
      <label class="block">Strategy description or transcript excerpt
        <textarea v-model="description" rows="5" class="input mt-1 w-full" maxlength="6000" :disabled="busy"
          placeholder="Long trades with EMA 9 above EMA 21 on the one-minute chart, 1% stop and 2% target"></textarea>
      </label>
      <p class="text-data-secondary">Only this text goes to your configured AI provider. Leave out personal information. A valid draft uses one AI credit where applicable. Review the rules before running them.</p>
      <button type="button" class="btn-primary btn-sm" :disabled="busy || !description.trim()" @click="generate">{{ drafting ? 'Drafting…' : 'Send description to AI' }}</button>
      <p v-if="drafting" role="status" class="text-data-secondary">You can leave this page. The draft will be here when you come back.</p>
    </div>
    <form v-show="active === 'Import JSON'" class="mt-3 grid gap-4 md:grid-cols-2" @submit.prevent="apply(false)">
      <div class="space-y-3">
        <p>Choose a TradeTally JSON file or paste its rules. Applying replaces all simulator rules for the selected dates and accounts.</p>
        <p class="text-data-secondary">Only recorded entries are replayed. Times use your profile timezone, including the start and excluding the end. Missing entry times are skipped when a window is set. Stops are estimates. Use supported one-minute signals only. Scripts cannot run.</p>
        <input :disabled="reading" type="file" class="block w-full text-xs" accept=".json,application/json" aria-label="Strategy JSON file" @change="readFile">
        <button :disabled="reading" type="button" class="btn-secondary btn-sm" @click="source = example; error = ''">Load example</button>
        <button :disabled="reading" type="button" class="btn-secondary btn-sm" @click="source = paired; error = ''">Try 1% stop and 2% target</button>
        <details class="text-xs">
          <summary class="cursor-pointer">Supported fields</summary>
          <p class="my-2">Use version 1 and a name. Omit unused rules. Choose one stop type at most.</p>
          <p>entry_side (long or short), entry_start and entry_end (HH:mm)</p>
          <p>For stock exits, pair stop_loss_percent with take_profit_percent (0.01 to under 100). Omit stop caps and include_mae_stopouts.</p>
          <p>signals (array, one direction per indicator). Use candle_replay set to true with paired exits to check the cache.</p>
          <p v-for="(label, key) in signalLabels" :key="key">{{ key }} ({{ label }})</p>
          <p v-for="(values, key) in thresholds" :key="key">{{ key }} ({{ values.join(', ') }})</p>
          <p>exclude_one_off_tickers, skip_same_symbol_after_loss and include_mae_stopouts (true or false). MAE stop-outs default to true.</p>
        </details>
      </div>
      <div class="space-y-2">
        <textarea :disabled="reading" v-model="source" aria-label="Strategy JSON" rows="10" spellcheck="false" class="w-full rounded-md border-gray-300 bg-gray-50 p-3 font-mono text-xs dark:border-gray-600 dark:bg-gray-900" @input="error = ''"></textarea>
        <button type="button" class="btn-secondary btn-sm" :disabled="!source.trim() || reading" @click="apply(true)">Review in builder</button>
        <button class="btn-primary btn-sm" :disabled="!source.trim() || reading">Apply strategy</button>
      </div>
    </form>
  </details>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import api from '@/services/api'
import { useBackgroundTask } from '@/composables/useBackgroundTask'
import StrategyBuilder from './StrategyBuilder.vue'
import StrategyLibrary from './StrategyLibrary.vue'
import paired from './paired-exits.json?raw'
import example from './morning-longs.json?raw'
import { parseStrategy, thresholds, signalLabels } from './strategyImport'

defineProps({ current: Object })
const tabs = ['Builder', 'Import JSON', 'AI draft', 'Library']
const active = ref('Builder')
const initial = ref({ name: '' })
const revision = ref(0)
const saving = ref(false)
const busy = computed(() => saving.value || drafting.value)
// The builder holds the AI draft, which is kept until it is used or discarded.
const holdsDraft = ref(false)
const message = ref('')
const description = ref('')
const path = '/behavioral-analytics/strategies'
const emit = defineEmits(['apply'])
const panel = ref(null)
const source = ref('')
const error = ref('')
const reading = ref(false)

async function readFile(event) {
  const file = event.target.files[0]
  if (!file) return
  event.target.value = ''
  source.value = ''
  error.value = ''
  if (file.size > 16384) {
    error.value = 'Choose a JSON file up to 16 KB.'
    return
  }
  reading.value = true
  try {
    source.value = await file.text()
  } catch {
    error.value = 'Could not read the file. Paste the rules instead.'
  } finally {
    reading.value = false
  }
}

function run(spec) {
  error.value = ''
  emit('apply', spec)
  panel.value.open = false
}

function releaseDraft() {
  if (holdsDraft.value) clear()
  holdsDraft.value = false
}

function review(spec, note = '', draft = false) {
  holdsDraft.value = draft
  initial.value = spec
  revision.value++
  message.value = note
  error.value = ''
  active.value = 'Builder'
}

function showJson(spec) {
  error.value = ''
  source.value = JSON.stringify(spec, null, 2)
  active.value = 'Import JSON'
}

async function save(rules) {
  saving.value = true
  error.value = ''
  try {
    await api.post(path, { rules })
    releaseDraft()
    active.value = 'Library'
  } catch { error.value = 'Could not save the strategy. Your draft is still here.' }
  finally { saving.value = false }
}

const { running: drafting, input: draftingFrom, start, resume, clear } = useBackgroundTask('strategy_draft', {
  // A draft is not saved anywhere until the user saves it, so it waits here.
  keep: true,
  onDone(data, { resumed, input }) {
    if (resumed) returnTo(input)
    try {
      review(parseStrategy(JSON.stringify(data.rules)), 'AI draft. Check each rule against your description before applying.', true)
    } catch (err) {
      clear()
      error.value = err.message
    }
  },
  onFailed(err, { resumed, input }) {
    if (resumed) returnTo(input)
    error.value = err.response?.data?.error || 'Could not draft a strategy. Check your AI settings or enter rules manually.'
  }
})
// The page was left while a draft was being written: open on it again.
function returnTo(input) {
  description.value = input || description.value
  active.value = 'AI draft'
  panel.value.open = true
}
watch(draftingFrom, input => { if (input && drafting.value) returnTo(input) })
onMounted(() => resume())

function generate() {
  error.value = ''
  start(path + '/draft', { text: description.value, consent: true })
}

function apply(edit) {
  try {
    const spec = parseStrategy(source.value)
    if (edit) review(spec)
    else run(spec)
  } catch (err) { error.value = err.message }
}
</script>
