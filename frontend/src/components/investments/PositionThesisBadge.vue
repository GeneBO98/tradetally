<template>
    <span :class="view.tone">
        <span v-if="checking" class="spinner spinner-current h-3 w-3" aria-hidden="true"></span>
        {{ view.label }}
    </span>
</template>

<script setup>
import { computed } from "vue";

const props = defineProps({
    status: { type: String, default: null },
    checking: { type: Boolean, default: false },
});

const VIEWS = {
    against: { label: "Going against your reason", tone: "badge-danger" },
    watch: { label: "Worth watching", tone: "badge-warning" },
    no_conflict: { label: "Nothing found against it", tone: "badge-neutral" },
    insufficient_data: { label: "Not enough to check", tone: "badge-neutral" },
};

const view = computed(() => {
    if (props.checking) return { label: "Checking", tone: "badge-neutral" };
    return VIEWS[props.status] || { label: "Not checked yet", tone: "badge-neutral" };
});
</script>
