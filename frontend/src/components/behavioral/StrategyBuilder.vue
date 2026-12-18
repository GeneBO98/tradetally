<template>
  <div class="space-y-4">
    <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <label class="sm:col-span-2">Strategy name
        <input v-model.trim="draft.name" maxlength="80" class="input mt-1 w-full" placeholder="My strategy">
      </label>
      <label>Direction
        <select v-model="draft.entry_side" class="input mt-1 w-full">
          <option :value="undefined">Either side</option><option value="long">Long</option><option value="short">Short</option>
        </select>
      </label>
      <div class="flex gap-2">
        <label class="min-w-0">From<input v-model="draft.entry_start" type="time" class="input mt-1 w-full"></label>
        <label class="min-w-0">Until<input v-model="draft.entry_end" type="time" class="input mt-1 w-full"></label>
      </div>
    </div>
    <fieldset>
      <legend class="heading-sub">Entry conditions</legend>
      <p class="text-data-secondary">All selected conditions must hold on the last completed one-minute bar. Times above use your profile timezone. Indicators start at 9:30 a.m. New York time.</p>
      <div class="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label v-for="(label, index) in indicators" :key="label">{{ label }}
          <select v-model="selected[index]" class="input mt-1 w-full">
            <option value="">Off</option>
            <option v-for="key in keys.slice(index * 2, index * 2 + 2)" :key="key" :value="key">{{ signalLabels[key] }}</option>
          </select>
        </label>
      </div>
    </fieldset>
    <fieldset>
      <legend class="heading-sub">Exits and limits</legend>
      <div class="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label>Exit rule
          <select v-model="mode" class="input mt-1 w-full">
            <option value="">Recorded exit</option><option value="paired">Stop and target</option>
            <option value="stop_cap_percent">Position cap</option><option value="stop_cap_multiplier">Typical loss cap</option>
          </select>
        </label>
        <template v-if="mode === 'paired'">
          <label>Stop loss (%)<input v-model.number="draft.stop_loss_percent" type="number" step="any" class="input mt-1 w-full"></label>
          <label>Profit target (%)<input v-model.number="draft.take_profit_percent" type="number" step="any" class="input mt-1 w-full"></label>
          <label class="flex items-center gap-2"><input v-model="draft.candle_replay" class="checkbox" type="checkbox">Check cached candles first</label>
        </template>
        <template v-else-if="mode">
          <label>Cap {{ mode === 'stop_cap_percent' ? '(%)' : '(×)' }}
            <select v-model="draft[mode]" class="input mt-1 w-full">
              <option v-for="n in thresholds[mode]" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <label class="flex items-center gap-2"><input v-model="draft.include_mae_stopouts" class="checkbox" type="checkbox">Count MAE stop-outs</label>
        </template>
        <label v-for="(label, key) in limits" :key="key">{{ label }}
          <select v-model="draft[key]" class="input mt-1 w-full">
            <option :value="undefined">Off</option>
            <option v-for="n in thresholds[key]" :key="n" :value="n">{{ n }}</option>
          </select>
        </label>
      </div>
      <div class="mt-3 flex flex-wrap gap-4">
        <label class="flex items-center gap-2"><input v-model="draft.exclude_one_off_tickers" class="checkbox" type="checkbox">Skip one-off tickers</label>
        <label class="flex items-center gap-2"><input v-model="draft.skip_same_symbol_after_loss" class="checkbox" type="checkbox">Skip same ticker after loss</label>
      </div>
    </fieldset>
    <p v-if="selected.some(Boolean) || draft.candle_replay" class="text-data-secondary">
      Uses cached US stock minutes from Trade Replay. Entries missing indicator history are skipped. Unresolved exits fall back to MAE and MFE.
    </p>
    <div class="flex flex-wrap gap-2">
      <button type="button" class="btn-primary btn-sm" @click="submit('apply')">Run strategy</button>
      <button type="button" class="btn-secondary btn-sm" @click="submit('save')">Save private copy</button>
      <button type="button" class="btn-secondary btn-sm" @click="submit('json')">View JSON</button>
    </div>
  </div>
</template>

<script setup>
import { reactive, ref } from 'vue'
import { signalLabels, thresholds, parseStrategy } from './strategyImport'

const props = defineProps({ initial: { type: Object, required: true } })
const emit = defineEmits(['apply', 'save', 'json', 'error'])
const indicators = ['EMA', 'RSI', 'VWAP', 'MACD (12, 26, 9)']
const keys = Object.keys(signalLabels)
const selected = ref(indicators.map((_, i) => keys.slice(i * 2, i * 2 + 2).find(key => props.initial.signals?.includes(key)) || ''))
const limits = { max_trades_per_day: 'Daily trades', lockout_losses: 'Daily losses', lock_in_big_win_multiplier: 'Lock after win (× median)' }
const mode = ref(props.initial.stop_loss_percent ? 'paired' : props.initial.stop_cap_percent ? 'stop_cap_percent'
  : props.initial.stop_cap_multiplier ? 'stop_cap_multiplier' : '')
const draft = reactive({
  stop_loss_percent: 1, take_profit_percent: 2, stop_cap_percent: 2, stop_cap_multiplier: 3,
  include_mae_stopouts: true, ...props.initial
})

function submit(action) {
  const spec = { ...draft, version: 1, signals: selected.value.filter(Boolean) }
  if (!spec.signals.length) delete spec.signals
  if (!spec.entry_start) delete spec.entry_start
  if (!spec.entry_end) delete spec.entry_end
  for (const key of ['stop_cap_percent', 'stop_cap_multiplier']) if (key !== mode.value) delete spec[key]
  if (!mode.value || mode.value === 'paired') delete spec.include_mae_stopouts
  if (mode.value !== 'paired') {
    delete spec.stop_loss_percent
    delete spec.take_profit_percent
  }
  if (!spec.candle_replay || mode.value !== 'paired') delete spec.candle_replay
  try { emit(action, parseStrategy(JSON.stringify(spec))) }
  catch (err) { emit('error', err.message) }
}
</script>
