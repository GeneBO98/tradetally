<template>
  <div class="flex flex-wrap items-center gap-3">
    <button
      @click="$emit('toggle')"
      class="btn-primary flex items-center"
      :title="playing ? 'Pause (Space)' : 'Play (Space)'"
    >
      <PlayIcon v-if="!playing" class="w-4 h-4 mr-1.5" />
      <PauseIcon v-else class="w-4 h-4 mr-1.5" />
      {{ playing ? 'Pause' : (atEnd ? 'Replay' : 'Play') }}
    </button>

    <div class="flex items-center space-x-1">
      <button
        @click="$emit('step-back')"
        class="btn-secondary btn-sm"
        title="Step back (Left arrow)"
      >
        <ChevronLeftIcon class="w-4 h-4" />
      </button>
      <button
        @click="$emit('step-forward')"
        class="btn-secondary btn-sm"
        title="Step forward (Right arrow)"
      >
        <ChevronRightIcon class="w-4 h-4" />
      </button>
    </div>

    <div class="flex flex-wrap items-center gap-1">
      <button
        v-for="option in speedOptions"
        :key="option"
        @click="$emit('set-speed', option)"
        class="segment"
        :class="speed === option ? 'segment-active' : ''"
        :title="`${option}x speed`"
      >
        {{ option }}x
      </button>
    </div>

    <input
      type="range"
      class="flex-1 min-w-[160px] accent-primary-600"
      :min="0"
      :max="Math.max(0, barCount - 1)"
      :value="cursor"
      @input="$emit('seek', Number($event.target.value))"
    />

    <div class="flex items-center space-x-2">
      <button @click="$emit('jump-to-entry')" class="btn-secondary btn-sm">
        Entry
      </button>
      <button @click="$emit('jump-to-exit')" class="btn-secondary btn-sm">
        Exit
      </button>
    </div>
  </div>
</template>

<script setup>
import { ChevronLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon } from '@heroicons/vue/24/outline'
defineProps({
  playing: { type: Boolean, required: true },
  atEnd: { type: Boolean, default: false },
  speed: { type: Number, required: true },
  speedOptions: { type: Array, required: true },
  cursor: { type: Number, required: true },
  barCount: { type: Number, required: true }
})

defineEmits(['toggle', 'step-back', 'step-forward', 'set-speed', 'seek', 'jump-to-entry', 'jump-to-exit'])
</script>
