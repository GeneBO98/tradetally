<template>
  <div
    v-if="show"
    class="modal-overlay flex items-center justify-center overflow-y-auto p-4"
    @click.self="close"
  >
    <div role="dialog" aria-modal="true" class="modal-panel modal-body w-full max-w-md">
      <div class="flex justify-between items-center mb-2">
        <h3 class="modal-title">{{ title }}</h3>
        <button type="button" @click="close" class="btn-icon">
          <XMarkIcon class="h-6 w-6" />
        </button>
      </div>

      <p class="text-xs text-gray-500 dark:text-gray-400 mb-4">
        Hidden items stay on existing trades but are removed from the dropdowns to keep them clean.
        <span v-if="reorderable"> Use the arrows to change dropdown order.</span>
      </p>

      <div class="space-y-2 max-h-72 overflow-y-auto">
        <div
          v-for="(item, index) in items"
          :key="item.name"
          class="flex items-center justify-between p-2 panel"
        >
          <div class="flex items-center gap-2 flex-1 min-w-0">
            <span
              class="text-sm truncate"
              :class="isHidden(item.name) ? 'text-gray-400 dark:text-gray-500 line-through' : 'text-gray-900 dark:text-white'"
            >{{ item.name }}</span>
            <span class="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0">
              {{ item.count }} {{ item.count === 1 ? 'trade' : 'trades' }}
            </span>
          </div>
          <div v-if="reorderable" class="flex flex-col flex-shrink-0 ml-1">
            <button
              type="button"
              class="btn-icon p-0.5"
              :disabled="index === 0"
              title="Move up"
              @click="$emit('move', { name: item.name, direction: 'up' })"
            >
              <ChevronUpIcon class="w-4 h-4" />
            </button>
            <button
              type="button"
              class="btn-icon p-0.5"
              :disabled="index === items.length - 1"
              title="Move down"
              @click="$emit('move', { name: item.name, direction: 'down' })"
            >
              <ChevronDownIcon class="w-4 h-4" />
            </button>
          </div>
          <button
            @click="$emit('toggle', item.name)"
            type="button"
            class="btn-icon p-1 ml-2"
            :class="isHidden(item.name) ? 'text-gray-400 dark:text-gray-500' : 'text-primary-700 dark:text-primary-400'"
            :title="isHidden(item.name) ? 'Show in dropdowns' : 'Hide from dropdowns'"
          >
            <!-- Eye (visible) -->
            <EyeIcon v-if="!isHidden(item.name)" class="w-5 h-5" />
            <!-- Eye-off (hidden) -->
            <EyeSlashIcon v-else class="w-5 h-5" />
          </button>
        </div>

        <div v-if="items.length === 0" class="text-center text-gray-500 dark:text-gray-400 py-8">
          Nothing to manage yet.
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ChevronDownIcon, ChevronUpIcon, EyeIcon, EyeSlashIcon, XMarkIcon } from '@heroicons/vue/24/outline'
const props = defineProps({
  show: { type: Boolean, default: false },
  title: { type: String, default: 'Manage' },
  items: { type: Array, default: () => [] }, // [{ name, count }]
  hidden: { type: Array, default: () => [] }, // hidden names
  reorderable: { type: Boolean, default: false }
})

const emit = defineEmits(['update:show', 'toggle', 'move'])

function isHidden(name) {
  return props.hidden.includes(name)
}

function close() {
  emit('update:show', false)
}
</script>
