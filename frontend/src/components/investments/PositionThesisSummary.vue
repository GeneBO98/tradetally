<template>
    <div>
        <button v-if="!thesis" type="button" class="btn-link" @click="open = true">
            Add why you bought this
        </button>
        <button
            v-else
            type="button"
            class="group flex max-w-full flex-col items-start gap-1 rounded text-left focus:outline-none focus:ring-2 focus:ring-primary-500 sm:flex-row sm:gap-3"
            :aria-label="`Why you bought ${symbol}`"
            @click="open = true"
        >
            <PositionThesisBadge class="shrink-0" :status="thesis.status" :checking="checking" />
            <span class="min-w-0 text-sm text-gray-600 dark:text-gray-300">
                <span class="line-clamp-1 group-hover:underline">
                    <span class="text-gray-500 dark:text-gray-400">I bought this because</span> {{ thesis.reason }}
                </span>
                <span v-if="concern && !checking" class="mt-0.5 line-clamp-2 text-gray-900 dark:text-gray-100">
                    {{ concern }}
                </span>
            </span>
        </button>

        <BaseModal v-if="open" v-model="open" size="2xl" :title="isContract ? `${symbol} contracts` : symbol">
            <PositionThesisPanel :symbol="symbol" :is-contract="isContract" />
        </BaseModal>
    </div>
</template>

<script setup>
import { computed, ref, watch } from "vue";
import { useInvestmentsStore } from "@/stores/investments";
import BaseModal from "@/components/common/BaseModal.vue";
import PositionThesisBadge from "./PositionThesisBadge.vue";
import PositionThesisPanel from "./PositionThesisPanel.vue";

const props = defineProps({
    symbol: { type: String, required: true },
    isContract: { type: Boolean, default: false },
    // Opened from a notification about this reason.
    requested: { type: Boolean, default: false },
});
const emit = defineEmits(["closed"]);

const store = useInvestmentsStore();
const open = ref(false);
watch(() => props.requested, (requested) => { if (requested) open.value = true; }, { immediate: true });
watch(open, (isOpen) => { if (!isOpen) emit("closed"); });
const thesis = computed(() => store.getPositionThesis(props.symbol, props.isContract));
const checking = computed(() => store.isThesisChecking(props.symbol, props.isContract));
// Without a usable sentence, the source headline says what the concern is.
const concern = computed(() => {
    const point = thesis.value?.against?.[0];
    return point ? point.explanation || point.evidence[0]?.title : null;
});
</script>
