<template>
  <div class="space-y-3">
    <div class="flex items-center gap-2">
      <button v-for="label in ['My strategies', 'Community']" :key="label" type="button"
        :class="section === label ? 'btn-tint btn-sm' : 'btn-secondary btn-sm'" :disabled="busy" @click="load(label)">{{ label }}</button>
    </div>
    <p class="text-data-secondary">Review saved rules in the builder, then run them against your selected dates and accounts. Sharing publishes the strategy name and rules to other members.</p>
    <p v-if="busy" role="status">Loading…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!items.length">No strategies here yet.</p>
    <div v-for="item in items" :key="item.id" class="flex flex-wrap items-center gap-2 border-t border-gray-200 pt-3 dark:border-gray-700">
      <div class="mr-auto min-w-0">
        <strong class="break-all">{{ item.rules.name }}</strong>
        <p class="text-data-secondary">{{ summary(item.rules) }}</p>
      </div>
      <button type="button" class="btn-primary btn-sm" :disabled="busy" @click="$emit('review', item.rules)">Review rules</button>
      <template v-if="section === 'My strategies'">
        <button type="button" class="btn-secondary btn-sm" :disabled="busy" @click="change(item, false)">{{ item.shared ? 'Unshare' : 'Share' }}</button>
        <button type="button" class="btn-ghost btn-sm" :disabled="busy" @click="change(item, true)">Delete</button>
      </template>
    </div>
    <button v-if="more" type="button" class="btn-secondary btn-sm" :disabled="busy" @click="load(section, true)">Load more</button>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'
import { signalLabels } from './strategyImport'
defineEmits(['review'])
const path = '/behavioral-analytics/strategies'
const section = ref('My strategies')
const items = ref([])
const more = ref(false)
const busy = ref(false)
const error = ref('')
function summary(r) {
  return [r.entry_side || 'Either side', r.entry_start && `${r.entry_start}–${r.entry_end}`,
    ...((r.signals || []).map(key => signalLabels[key])),
    r.stop_loss_percent && `${r.stop_loss_percent}% stop / ${r.take_profit_percent}% target`,
    r.max_trades_per_day && `${r.max_trades_per_day} trades/day`].filter(Boolean).join(' · ')
}
async function load(label, append = false) {
  section.value = label
  busy.value = true
  error.value = ''
  if (!append) items.value = []
  try {
    const { data } = await api.get(path, { params: { community: label === 'Community', offset: items.value.length } })
    items.value.push(...data.strategies)
    more.value = data.more
  } catch { error.value = 'Could not load the library. Select the tab to retry.' }
  finally { busy.value = false }
}
const { askConfirmation } = useNotification()
async function change(item, remove) {
  const action = remove ? 'Delete this saved strategy?' : 'Share this name and its rules with all members? Others may save a copy.'
  if ((remove || !item.shared) && !(await askConfirmation(action, '', remove ? { danger: true } : { confirmText: 'Share' }))) return
  busy.value = true
  try {
    if (remove) await api.delete(path + '/' + item.id)
    else await api.patch(path + '/' + item.id, { shared: !item.shared })
    await load(section.value)
  } catch { error.value = 'Could not update this strategy.' }
  finally { busy.value = false }
}
onMounted(() => load(section.value))
</script>
