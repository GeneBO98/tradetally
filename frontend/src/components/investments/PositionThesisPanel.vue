<template>
    <div>
        <form @submit.prevent="save">
            <label :for="fieldId" class="block text-sm font-medium text-gray-900 dark:text-white">
                I bought this because
            </label>
            <textarea
                :id="fieldId"
                v-model="draft"
                rows="3"
                maxlength="2000"
                class="input mt-2 w-full"
                placeholder="Margins are growing and the dividend looks safe"
                :disabled="!store.positionThesesLoaded"
            ></textarea>
            <div class="mt-2 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <p class="text-sm text-gray-500 dark:text-gray-400">{{ help }}</p>
                <div class="flex shrink-0 items-center gap-3">
                    <button v-if="thesis" type="button" class="btn-link" :disabled="saving" @click="remove">Remove</button>
                    <button type="submit" class="btn-primary" :disabled="saving || !changed || !draft.trim()">
                        {{ saving ? "Saving..." : "Save" }}
                    </button>
                </div>
            </div>
            <p v-if="saveError" class="mt-2 text-sm text-red-600 dark:text-red-400" role="alert">{{ saveError }}</p>
        </form>

        <section v-if="thesis" class="mt-5 border-t border-gray-200 pt-5 dark:border-gray-700" aria-live="polite">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <PositionThesisBadge :status="thesis.status" :checking="checking" />
                <button
                    v-if="!checking && canCheck"
                    type="button"
                    class="btn-link"
                    @click="check"
                >
                    {{ thesis.status ? "Check again" : "Check now" }}{{ costLabel }}
                </button>
            </div>

            <p v-if="checking" class="mt-3 text-sm text-gray-600 dark:text-gray-300">
                Reading recent news and company figures. You can close this and come back.
            </p>
            <p v-else-if="checkError" class="mt-3 text-sm text-red-600 dark:text-red-400" role="alert">{{ checkError }}</p>

            <template v-if="thesis.status && !checking">
                <p v-if="summary" class="mt-3 text-sm text-gray-700 dark:text-gray-200">{{ summary }}</p>

                <ul v-if="thesis.against.length" class="mt-4 space-y-5">
                    <li v-for="(point, index) in thesis.against" :key="index">
                        <p class="text-sm text-gray-500 dark:text-gray-400">
                            You said "{{ point.claim }}"
                        </p>
                        <p v-if="point.explanation" class="mt-1 text-sm text-gray-900 dark:text-white">{{ point.explanation }}</p>
                        <PositionThesisSources :items="point.evidence" />
                    </li>
                </ul>

                <div v-if="thesis.supports.length" class="mt-5">
                    <h4 class="heading-sub">In line with your reason</h4>
                    <ul class="mt-2 space-y-4">
                        <li v-for="(point, index) in thesis.supports" :key="index">
                            <p class="text-sm text-gray-700 dark:text-gray-200">{{ point.explanation }}</p>
                            <PositionThesisSources :items="point.evidence" />
                        </li>
                    </ul>
                </div>

                <p class="mt-5 text-xs text-gray-500 dark:text-gray-400">{{ footnote }}</p>
            </template>
        </section>
    </div>
</template>

<script setup>
import { computed, onMounted, ref, useId, watch } from "vue";
import { format, parseISO } from "date-fns";
import { useInvestmentsStore } from "@/stores/investments";
import PositionThesisBadge from "./PositionThesisBadge.vue";
import PositionThesisSources from "./PositionThesisSources.vue";

const props = defineProps({
    symbol: { type: String, required: true },
    isContract: { type: Boolean, default: false },
});

const store = useInvestmentsStore();
const fieldId = useId();
const draft = ref("");
const saving = ref(false);
const saveError = ref("");

const position = computed(() => ({ symbol: props.symbol, is_contract: props.isContract }));
const thesis = computed(() => store.getPositionThesis(props.symbol, props.isContract));
const checking = computed(() => store.isThesisChecking(props.symbol, props.isContract));
const checkError = computed(() => store.getThesisError(props.symbol, props.isContract));
const changed = computed(() => draft.value.trim() !== (thesis.value?.reason || ""));
const canCheck = computed(() => Boolean(store.thesisAi?.available));
const credits = computed(() => {
    const cost = store.thesisAi?.cost || 0;
    return cost > 0 ? `${cost} AI ${cost === 1 ? "credit" : "credits"}` : "";
});
const costLabel = computed(() => (credits.value ? ` (${credits.value})` : ""));

const help = computed(() => {
    const ai = store.thesisAi;
    if (!ai) return "";
    if (ai.reason === "no_provider") return "Set up an AI provider in Settings to have this checked against the news.";
    if (ai.reason) return "You're out of AI credits this month. You can still save your reason.";
    const price = credits.value ? ` Uses ${credits.value}.` : "";
    const later = ai.rechecks ? ` It is checked again about once a week${credits.value ? " at no cost" : ""}.` : "";
    return `Saving checks this against recent news and company figures.${price}${later}`;
});

const NOTES = {
    not_checkable: "This reason does not name anything news or company figures could confirm or contradict. Try adding what you expect the company to do.",
    unsupported: "News and company figures are only available for shares and stock options.",
    no_data: "No recent news or company figures were found for this symbol.",
    news_failed: "Recent news could not be loaded, so this check is incomplete. Try again later.",
};
const summary = computed(() => {
    if (thesis.value.note) return NOTES[thesis.value.note] || "";
    if (thesis.value.status === "no_conflict") return "Nothing in the recent news or company figures goes against what you wrote.";
    return "";
});
const footnote = computed(() => {
    const { checked_at, news_count, figure_count } = thesis.value;
    const checked = `Checked ${format(parseISO(checked_at), "MMM d, yyyy")}`;
    if (!news_count && !figure_count) return `${checked}.`;
    const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    return `${checked} by AI against ${count(news_count, "article")} from the last 30 days and ${count(figure_count, "company figure")}. AI can misread news, so open the sources before acting on this.`;
});

// Follow the saved reason until the user starts typing.
watch(() => thesis.value?.reason, (reason, previous) => {
    if (draft.value === (previous || "")) draft.value = reason || "";
}, { immediate: true });
watch(position, () => {
    draft.value = thesis.value?.reason || "";
    saveError.value = "";
});

onMounted(() => {
    if (!store.positionThesesLoaded) {
        store.fetchPositionTheses().catch(() => {
            saveError.value = "Your reason could not be loaded. Refresh the page to try again.";
        });
    }
});

const check = () => store.checkPositionThesis(position.value);

async function storeReason(reason) {
    saving.value = true;
    saveError.value = "";
    try {
        await store.savePositionThesis({ ...position.value, reason });
        return true;
    } catch (error) {
        saveError.value = error.response?.data?.error || "Your reason could not be saved. Try again.";
        return false;
    } finally {
        saving.value = false;
    }
}

async function save() {
    if (saving.value || !changed.value) return;
    draft.value = draft.value.trim();
    if (await storeReason(draft.value) && canCheck.value) check();
}

async function remove() {
    if (await storeReason("")) draft.value = "";
}
</script>
