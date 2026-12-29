<template>
  <form @submit.prevent="$emit('submit')" class="space-y-4">
    <div>
      <label class="label">Account</label>
      <BaseSelect
        v-model="form.accountId"
        :options="accounts"
        value-key="id"
        label-key="accountName"
        placeholder="Select account"
      />
    </div>

    <div>
      <label class="label">Type</label>
      <BaseSelect
        v-model="form.type"
        :options="[
          { value: 'deposit', label: 'Deposit' },
          { value: 'withdrawal', label: 'Withdrawal' }
        ]"
      />
    </div>

    <div>
      <label class="label">Amount</label>
      <div class="relative">
        <div class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
          <span class="text-gray-500 dark:text-gray-400">{{ currencySymbol }}</span>
        </div>
        <input
          v-model="form.amount"
          type="number"
          step="0.01"
          min="0.01"
          class="input w-full pl-8"
          placeholder="0.00"
          required
        />
      </div>
    </div>

    <div>
      <label class="label">Date</label>
      <BaseDatePicker v-model="form.date" required />
    </div>

    <div>
      <label class="label">Description (Optional)</label>
      <input
        v-model="form.description"
        type="text"
        class="input w-full"
        placeholder="e.g., Monthly deposit"
      />
    </div>

    <button
      type="submit"
      class="btn-primary w-full"
      :disabled="submitting || !form.accountId"
    >
      {{ submitting ? 'Adding...' : 'Add Transaction' }}
    </button>
  </form>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

// { accountId, type, amount, date, description }, owned by the page so the
// sidebar card and the phone dialog edit the same draft.
const form = defineModel({ type: Object, required: true })

defineProps({
  accounts: { type: Array, required: true },
  submitting: { type: Boolean, default: false }
})
defineEmits(['submit'])

const { currencySymbol } = useCurrencyFormatter()
</script>
