<template>
    <div class="content-wrapper py-5">
        <StickyFilterBar
            v-if="hasAccess"
            v-model:overlay-open="filterOverlayOpen"
            :filters="filters"
            :anchor="filterCardRef"
            overlay
            keep-mounted
        >
            <TradeFilters :dialog-open="filterOverlayOpen" v-if="!initialLoading" @filter="handleFilter" />
        </StickyFilterBar>

        <!-- Back Button and Title -->
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
                <button type="button" @click="goBack" class="btn-icon" aria-label="Back" title="Back">
                    <ChevronLeftIcon class="h-5 w-5" aria-hidden="true" />
                </button>
                <h1 class="heading-page">Behavioral Analytics</h1>
            </div>
            <div v-if="hasAccess && !initialLoading" ref="filterCardRef" class="ml-auto flex items-center gap-2">
                <span class="text-data-secondary">{{ dateRangeLabel }}</span>
                <FilterButton class="btn-sm" :open="filterOverlayOpen" :filters="filters" @click="filterOverlayOpen = true" />
            </div>
        </div>

        <!-- Pro onboarding: step 1 -->
        <OnboardingCard
            v-if="authStore.proOnboardingStep === 1"
            :step="1"
            :total-steps="3"
            :next-step="2"
            tour-type="pro"
            title="Behavioral Analytics"
            description="Detect revenge trading, overtrading, and FOMO patterns. Understand your psychological edge."
            cta-label="Next: Watchlists"
            cta-route="markets"
        />

        <!-- Initial Loading State - only shows on first load -->
        <div v-if="initialLoading" class="flex justify-center py-12">
            <div
                class="spinner spinner-lg"
            ></div>
        </div>

        <!-- Main Content - stays mounted after initial load to prevent infinite loop -->
        <div v-else class="space-y-4 relative">
            <!-- Subtle refresh indicator -->
            <div v-if="loading" class="absolute top-0 right-0 z-10">
                <div
                    class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700"
                >
                    <div
                        class="spinner spinner-xs"
                    ></div>
                    <span class="text-xs text-gray-600 dark:text-gray-400"
                        >Updating...</span
                    >
                </div>
            </div>
            <!-- Section Tabs -->
            <div class="border-b border-gray-200 dark:border-gray-700">
                <nav class="-mb-px flex space-x-3 overflow-x-auto sm:space-x-8" aria-label="Behavioral analytics sections">
                    <button
                        v-for="tab in behavioralTabs"
                        :key="tab.id"
                        @click="openTab(tab.id)"
                        :aria-current="activeBehavioralTab === tab.id ? 'page' : undefined"
                        :class="[ 'tab', activeBehavioralTab === tab.id ? 'tab-active' : 'tab-inactive' ]"
                    >
                        {{ tab.label }}
                    </button>
                </nav>
            </div>

            <ProUpgradePrompt
                v-if="!hasAccess"
                variant="card"
                feature="behavioral_analytics"
                feature-name="Behavioral Analytics"
                :description="activeBehavioralTab === 'simulator'
                    ? 'Upgrade to Pro to replay your trades with different risk rules in the What-If Discipline Simulator.'
                    : 'Spot emotional trading patterns like revenge trading, overtrading, and FOMO in your own trades.'"
            />
        </div>

        <div v-if="hasAccess && !initialLoading" class="mt-4 space-y-6">
            <DisciplineSimulator v-if="activeBehavioralTab === 'simulator'" :filters="filters" />

            <!-- Active Alerts -->
            <div v-if="activeBehavioralTab === 'overview' && activeAlerts.length > 0" class="space-y-4">
                <h2 class="heading-section">Active Alerts</h2>
                <div class="grid gap-4">
                    <div
                        v-for="alert in activeAlerts"
                        :key="alert.id"
                        class="card"
                        :class="{ 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/10': alert.alert_type === 'warning', 'border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/10': alert.alert_type === 'recommendation', 'border-red-300 dark:border-red-700 bg-red-100 dark:bg-red-900/20': alert.alert_type === 'blocking', }"
                    >
                        <div class="card-body">
                            <div class="flex items-start justify-between">
                                <div class="flex-1">
                                    <h3 class="heading-card">
                                        {{ alert.title }}
                                    </h3>
                                    <p
                                        class="text-gray-600 dark:text-gray-400 mt-1"
                                    >
                                        {{ alert.message }}
                                    </p>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-500 mt-2"
                                    >
                                        {{ formatDate(alert.created_at) }}
                                    </p>
                                </div>
                                <button
                                    @click="acknowledgeAlert(alert.id)"
                                    class="btn-secondary btn-sm ml-4"
                                >
                                    Acknowledge
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <BehaviorOverview
                v-if="activeBehavioralTab === 'overview'"
                :filters="behaviorScope"
                @open-patterns="openTab('patterns')"
                @open-settings="openTab('settings')"
            />

            <BehaviorPatterns
                v-if="activeBehavioralTab === 'patterns'"
                :filters="behaviorScope"
                @open-settings="openTab('settings')"
                @open-simulator="openTab('simulator')"
            />

            <!-- Settings -->
            <div v-if="activeBehavioralTab === 'settings'" class="card">
                <div class="card-body">
                    <h3
                        class="heading-card mb-6"
                    >
                        Behavioral Settings
                    </h3>
                    <div class="space-y-6">
                        <!-- Revenge Trading Detection -->
                        <div>
                            <div class="flex items-center justify-between">
                                <div>
                                    <h4
                                        class="heading-sub"
                                    >
                                        Revenge Trading Detection
                                    </h4>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-400"
                                    >
                                        Monitor for revenge trading patterns
                                    </p>
                                </div>
                                <button
                                    @click="
                                        toggleSetting(
                                            'revengeTrading',
                                            'enabled',
                                        )
                                    "
                                    class="switch"
                                    :class="settings.revengeTrading?.enabled ? 'switch-on' : ''"
                                >
                                    <span
                                        class="switch-knob"
                                        :class="settings.revengeTrading?.enabled ? 'translate-x-5' : 'translate-x-0'"
                                    ></span>
                                </button>
                            </div>

                            <div
                                v-if="settings.revengeTrading?.enabled"
                                class="mt-4"
                            >
                                <label
                                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
                                >
                                    Detection Sensitivity
                                </label>
                                <BaseSelect
                                    v-model="settings.revengeTrading.sensitivity"
                                    :options="sensitivityOptions"
                                    @change="onSensitivityChange"
                                />
                            </div>
                        </div>

                        <!-- Cooling Period -->
                        <div>
                            <div class="flex items-center justify-between">
                                <div>
                                    <h4
                                        class="heading-sub"
                                    >
                                        Cooling Period
                                    </h4>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-400"
                                    >
                                        Recommended break time after losses
                                    </p>
                                </div>
                            </div>
                            <div class="mt-4">
                                <label
                                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
                                >
                                    Duration (minutes)
                                </label>
                                <input
                                    v-model.number="
                                        settings.coolingPeriod.minutes
                                    "
                                    @change="updateSettings"
                                    type="number"
                                    min="0"
                                    max="1440"
                                    class="input"
                                />
                            </div>
                        </div>

                        <!-- Trade Blocking -->
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import { ChevronLeftIcon } from '@heroicons/vue/24/outline'
import { formatDateRange } from '@/utils/filterSummary'
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import { ref, onMounted, computed, watch } from "vue";
import { useRouter, useRoute } from "vue-router";
import api from "@/services/api";
import { useAnalytics } from "@/composables/useAnalytics";
import { useNotification } from "@/composables/useNotification";
import { useAuthStore } from "@/stores/auth";
import { useUiPreferencesStore } from "@/stores/uiPreferences";
import OnboardingCard from "@/components/onboarding/OnboardingCard.vue";
import { useGlobalAccountFilter } from "@/composables/useGlobalAccountFilter";
import ProUpgradePrompt from "@/components/ProUpgradePrompt.vue";
import TradeFilters from "@/components/trades/TradeFilters.vue";
import FilterButton from "@/components/common/FilterButton.vue";
import StickyFilterBar from "@/components/common/StickyFilterBar.vue";
import BaseSelect from "@/components/common/BaseSelect.vue";
import BehaviorOverview from "@/components/behavioral/BehaviorOverview.vue";
import BehaviorPatterns from "@/components/behavioral/BehaviorPatterns.vue";
import DisciplineSimulator from "@/components/behavioral/DisciplineSimulator.vue";
import { formatDate } from "@/utils/behavioralFormatters";

const { showSuccess, showError } = useNotification();
const { track } = useAnalytics();
const authStore = useAuthStore();
const uiPreferencesStore = useUiPreferencesStore();
const { selectedAccount } = useGlobalAccountFilter();
const router = useRouter();
const route = useRoute();

const behavioralTabs = [
    { id: "overview", label: "Overview" },
    { id: "simulator", label: "What-If Simulator" },
    { id: "patterns", label: "Patterns" },
    { id: "settings", label: "Settings" },
];
const activeBehavioralTab = ref("overview");
const openTab = tab => router.replace({ query: { ...route.query, tab } });
watch(
    () => route.query.tab,
    (tab) => {
        activeBehavioralTab.value = behavioralTabs.some(item => item.id === tab) ? tab : "overview";
    },
    { immediate: true },
);

const loading = ref(true);
const initialLoading = ref(true); // Track initial load separately to preserve scroll position and prevent TradeFilters remount
const hasAccess = ref(false);
// Wait for access resolution on direct links as well as in-page tab switches.
watch(
    () => !initialLoading.value && activeBehavioralTab.value === "simulator",
    (selected) => {
        if (selected) track("discipline_simulator_tab_selected", { has_access: Boolean(hasAccess.value) });
    },
);
const activeAlerts = ref([]);
const settings = ref({
    revengeTrading: { enabled: true, sensitivity: "medium" },
    coolingPeriod: { minutes: 30 },
    alertPreferences: { email: false, push: true, toast: true },
});

const filters = ref({
    symbol: "",
    startDate: "",
    endDate: "",
    strategies: [],
    sectors: [],
    tags: [],
    status: "",
    side: "",
    instrumentTypes: [],
    optionTypes: [],
    qualityGrades: [],
    daysOfWeek: [],
    brokers: [],
    hasNews: null,
    pnlType: "",
    minPrice: null,
    maxPrice: null,
    minQuantity: null,
    maxQuantity: null,
    minPnl: null,
    maxPnl: null,
});

// Labels come from the backend rule table (revengeRule.js) so the picker
// describes exactly what each level counts.
const sensitivityOptions = computed(() => {
    const rules = settings.value?.revengeRules || {};
    return [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
    ].map(option => ({
        value: option.value,
        label: rules[option.value] ? `${option.label} - ${rules[option.value]}` : option.label,
    }));
});

// Check if user has access to behavioral analytics
const checkAccess = async () => {
    try {
        const response = await api.get("/features/check/behavioral_analytics");
        hasAccess.value = response.data.hasAccess;
    } catch (error) {
        hasAccess.value = false;
    }
};

const getAccountFilterParam = () => {
    if (selectedAccount.value) return selectedAccount.value;
    if (Array.isArray(filters.value.accounts)) {
        return filters.value.accounts.join(",");
    }
    return filters.value.accounts || "";
};

// Load alerts and settings. The Overview, Patterns and simulator tabs load their own data.
const loadData = async () => {
    if (!hasAccess.value) return;

    try {
        loading.value = true;

        const [alertsRes, settingsRes] = await Promise.all([
            api.get("/behavioral-analytics/alerts"),
            api.get("/behavioral-analytics/settings"),
        ]);

        activeAlerts.value = alertsRes.data.data;
        settings.value = { ...settings.value, ...settingsRes.data.data };
    } catch (error) {
        if (error.response?.status === 403) {
            hasAccess.value = false;
        } else {
            showError("Error", "Failed to load behavioral analytics data");
        }
    } finally {
        loading.value = false;
        initialLoading.value = false;
    }
};

// Handle filter changes from TradeFilters component
const filterOverlayOpen = ref(false);
const filterCardRef = ref(null);
// The Overview and Patterns tabs load their own data for this period and these accounts.
const behaviorScope = computed(() => {
    const { startDate, endDate } = resolveMonthlyFilterParams(filters.value);
    return { startDate: startDate || "", endDate: endDate || "", accounts: getAccountFilterParam() };
});
const dateRangeLabel = computed(() => {
    const { startDate, endDate } = resolveMonthlyFilterParams(filters.value);
    return formatDateRange(startDate, endDate) || "All time";
});

const handleFilter = (newFilters) => {
    filterOverlayOpen.value = false;
    // Directly apply the filters from TradeFilters component
    filters.value = { ...newFilters };

    saveFilters();
};

// Save filters to localStorage
const saveFilters = () => {
    localStorage.setItem(
        "behavioralAnalyticsFilters",
        JSON.stringify(filters.value),
    );
    uiPreferencesStore.notifyChanged("behavioralAnalyticsFilters", filters.value);
};

// Load filters from localStorage
const loadFilters = () => {
    const savedFilters = localStorage.getItem("behavioralAnalyticsFilters");
    if (savedFilters) {
        try {
            const parsed = JSON.parse(savedFilters);
            filters.value = parsed;
        } catch (e) {
            console.error("Error loading saved filters:", e);
            setDefaultDateRange();
        }
    } else {
        setDefaultDateRange();
    }
};

// Set default date range
const setDefaultDateRange = () => {
    // Match the filter panel's All Time selection for accounts without saved dates.
    filters.value.endDate = "";
    filters.value.startDate = "";
};

// Acknowledge an alert
const acknowledgeAlert = async (alertId) => {
    try {
        await api.post(`/behavioral-analytics/alerts/${alertId}/acknowledge`);
        activeAlerts.value = activeAlerts.value.filter(
            (alert) => alert.id !== alertId,
        );
        showSuccess("Success", "Alert acknowledged");
    } catch (error) {
        showError("Error", "Failed to acknowledge alert");
    }
};

// Toggle a setting
const toggleSetting = (category, key) => {
    if (!settings.value[category]) {
        settings.value[category] = {};
    }
    settings.value[category][key] = !settings.value[category][key];
    updateSettings();
};

// Update settings
const updateSettings = async () => {
    try {
        await api.put("/behavioral-analytics/settings", settings.value);
        showSuccess("Success", "Settings updated");
    } catch (error) {
        showError("Error", "Failed to update settings");
    }
};

// Handle sensitivity change with immediate data reload
const onSensitivityChange = async () => {
    try {
        await updateSettings();
        await loadData();
        showSuccess(
            "Updated",
            "Detection sensitivity updated and data refreshed",
        );
    } catch (error) {
        showError("Error", "Failed to update sensitivity");
    }
};

// Go back to previous page
const goBack = () => {
    // Use Vue Router's go method to go back one step in history
    if (window.history.length > 1) {
        router.go(-1);
    } else {
        // If no history, go to metrics page since this is a sub-page of metrics
        router.push("/metrics");
    }
};

watch(selectedAccount, () => {
    filters.value.accounts = selectedAccount.value || "";
    if (hasAccess.value) saveFilters();
});

onMounted(async () => {
    loadFilters();
    // Initialize account filter from global state
    if (selectedAccount.value) {
        filters.value.accounts = selectedAccount.value;
    }
    await checkAccess();
    if (hasAccess.value) {
        await loadData();
    } else {
        loading.value = false;
        initialLoading.value = false;
    }
});
</script>
