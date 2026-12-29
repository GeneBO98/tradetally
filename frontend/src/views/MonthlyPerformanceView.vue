<template>
    <div class="content-wrapper py-8">
        <!-- Header -->
        <div class="mb-6">
            <div class="page-header">
                <div>
                    <h1 class="heading-page">Monthly Performance</h1>
                    <p class="page-subtitle">
                        Compare your trading performance month-by-month
                    </p>
                </div>

                <div class="flex items-center gap-3">
                    <label
                        class="text-sm font-medium text-gray-700 dark:text-gray-300"
                        >Year:</label
                    >
                    <div class="text-sm">
                        <BaseSelect
                            v-model="selectedYear"
                            :options="availableYears"
                            @change="loadMonthlyData"
                        />
                    </div>
                </div>
            </div>

            <!-- Filter bar: tags + strategy (no time filter — the page is
                 organized by month, so a date range would compete with the
                 axis). -->
            <div
                class="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end"
            >
                <div class="w-full sm:w-64">
                    <label class="label">Tags</label>
                    <TagManagement v-model="selectedTags" />
                </div>

                <div
                    class="w-full sm:w-64"
                    data-monthly-dropdown="strategies"
                >
                    <label class="label">Strategy / Setup</label>
                    <div class="relative">
                        <button
                            type="button"
                            @click.stop="toggleDropdown('strategies')"
                            class="input w-full text-left flex items-center justify-between"
                        >
                            <span class="truncate">{{
                                strategiesButtonLabel
                            }}</span>
                            <ChevronDownIcon class="h-4 w-4 text-gray-400" />
                        </button>
                        <div
                            v-if="openDropdown === 'strategies'"
                            class="dropdown-menu absolute z-20 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                        >
                            <div class="p-1">
                                <label
                                    class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer"
                                >
                                    <input
                                        type="checkbox"
                                        :checked="selectedStrategies.length === 0"
                                        @change="selectedStrategies = []"
                                        class="checkbox"
                                    />
                                    <span
                                        class="ml-3 text-sm text-gray-900 dark:text-white"
                                        >All Strategies</span
                                    >
                                </label>
                            </div>
                            <div
                                v-if="availableStrategies.length > 0"
                                class="border-t border-gray-200 dark:border-gray-700"
                            >
                                <div
                                    v-for="strategy in availableStrategies"
                                    :key="strategy"
                                    class="p-1"
                                >
                                    <label
                                        class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer"
                                    >
                                        <input
                                            type="checkbox"
                                            :value="strategy"
                                            v-model="selectedStrategies"
                                            class="checkbox"
                                        />
                                        <span
                                            class="ml-3 text-sm text-gray-900 dark:text-white"
                                            >{{ strategy }}</span
                                        >
                                    </label>
                                </div>
                            </div>
                            <div
                                v-else
                                class="px-3 py-2 text-xs text-gray-500 dark:text-gray-400 border-t border-gray-200 dark:border-gray-700"
                            >
                                No strategies yet
                            </div>
                        </div>
                    </div>
                </div>

                <div
                    v-if="hasActiveFilters"
                    class="flex items-center sm:pb-2"
                >
                    <button
                        type="button"
                        @click="clearFilters"
                        class="btn-link"
                    >
                        Clear filters
                    </button>
                </div>
            </div>
        </div>

        <!-- Full page spinner only on initial load -->
        <div v-if="initialLoading" class="flex justify-center py-12">
            <div
                class="spinner spinner-lg"
            ></div>
        </div>

        <div v-else-if="error" class="card card-body text-center">
            <p class="text-red-600 dark:text-red-400 mb-4">{{ error }}</p>
            <button @click="loadMonthlyData" class="btn-primary">Retry</button>
        </div>

        <!-- Content with optional refresh indicator -->
        <div v-else class="space-y-6 relative">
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
            <!-- Year Summary -->
            <div class="card">
                <div class="card-header">
                    <h2 class="heading-card">{{ selectedYear }} Year Summary</h2>
                </div>
                <div class="card-body">
                    <div
                        class="grid grid-cols-2 md:grid-cols-3 min-[1800px]:grid-cols-6 gap-4"
                    >
                        <div class="well p-4">
                            <div class="text-label">Total Trades</div>
                            <div
                                class="stat-value mt-1 text-gray-900 dark:text-white"
                            >
                                {{ yearTotals.trades.total.toLocaleString() }}
                            </div>
                        </div>

                        <div class="well p-4">
                            <div class="text-label">Win Rate</div>
                            <div
                                class="stat-value mt-1"
                                :class="yearTotals.metrics.winRate >= 50 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'"
                            >
                                {{
                                    formatPercentage(yearTotals.metrics.winRate)
                                }}
                                <span class="text-xs font-medium tracking-normal text-gray-500 dark:text-gray-400">incl. BE</span>
                            </div>
                            <div
                                v-if="yearTotals.trades.breakeven > 0"
                                class="text-xs font-medium text-gray-700 dark:text-gray-300 mt-0.5"
                            >
                                {{ formatPercentage(yearTotals.metrics.winRateExcludingBreakeven) }} excl. BE
                            </div>
                        </div>

                        <div class="well p-4">
                            <div class="text-label">Total P&L</div>
                            <div
                                class="stat-value mt-1"
                                :class="getPnLClass(yearTotals.pnl.total)"
                            >
                                {{ formatCurrency(yearTotals.pnl.total) }}
                            </div>
                        </div>

                        <div class="well p-4">
                            <div class="text-label">Total R</div>
                            <div
                                class="stat-value mt-1"
                                :class="getRValueClass( yearTotals.metrics.totalRValue, )"
                            >
                                {{
                                    formatR(yearTotals.metrics.totalRValue)
                                }}
                            </div>
                        </div>

                        <div class="well p-4">
                            <div class="text-label">Best Trade</div>
                            <div
                                class="stat-value mt-1"
                                :class="yearTotals.trades.total > 0 ? getPnLClass(yearTotals.pnl.best) : 'text-gray-500'"
                                data-testid="year-best-trade"
                            >
                                {{ yearTotals.trades.total > 0 ? formatCurrency(yearTotals.pnl.best) : "—" }}
                            </div>
                        </div>

                        <div class="well p-4">
                            <div class="text-label">Worst Trade</div>
                            <!-- Worst = lowest-P&L trade, which is still a
                                 win in an all-winning year: colour by sign. -->
                            <div
                                class="stat-value mt-1"
                                :class="yearTotals.trades.total > 0 ? getPnLClass(yearTotals.pnl.worst) : 'text-gray-500'"
                                data-testid="year-worst-trade"
                            >
                                {{ yearTotals.trades.total > 0 ? formatCurrency(yearTotals.pnl.worst) : "—" }}
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Monthly Performance Table -->
            <div class="card">
                <div class="card-header">
                    <div class="flex items-center justify-between">
                        <h2
                            class="heading-card"
                        >
                            Month-by-Month Breakdown
                        </h2>
                        <button
                            @click="toggleRValue"
                            class="btn-sm"
                            :class="showRValue ? 'btn-primary' : 'btn-secondary'"
                            :title="showRValue ? 'Showing R-multiples (dollar columns hidden)' : 'Show R-multiples and hide dollar columns'"
                        >
                            {{ showRValue ? "Showing R" : "Show R" }}
                        </button>
                    </div>
                </div>
                <div class="card-body-table">
                    <div class="h-scroll-fade -mx-card">
                        <table
                            class="card-table min-w-full divide-y divide-gray-200 dark:divide-gray-700"
                        >
                            <thead class="table-head">
                                <tr>
                                    <th
                                        class="text-left table-th px-4 py-2"
                                    >
                                        Month
                                    </th>
                                    <th
                                        class="hidden sm:table-cell text-center table-th px-4 py-2"
                                    >
                                        Trades
                                    </th>
                                    <th
                                        class="hidden lg:table-cell text-center table-th px-4 py-2"
                                    >
                                        Wins
                                    </th>
                                    <th
                                        class="hidden lg:table-cell text-center table-th px-4 py-2"
                                    >
                                        Losses
                                    </th>
                                    <th
                                        class="hidden lg:table-cell text-center table-th px-4 py-2"
                                    >
                                        Breakeven
                                    </th>
                                    <th
                                        class="text-center table-th px-4 py-2"
                                    >
                                        Win Rate
                                    </th>
                                    <th
                                        v-if="!showRValue"
                                        class="text-right table-th px-4 py-2"
                                    >
                                        Total P&L
                                    </th>
                                    <th
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell text-right table-th px-4 py-2"
                                    >
                                        Avg P&L
                                    </th>
                                    <th
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell text-right table-th px-4 py-2"
                                    >
                                        Avg Win
                                    </th>
                                    <th
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell text-right table-th px-4 py-2"
                                    >
                                        Avg Loss
                                    </th>
                                    <th
                                        class="hidden lg:table-cell text-center table-th px-4 py-2"
                                    >
                                        Avg R
                                    </th>
                                    <th
                                        class="text-center table-th px-4 py-2"
                                        :class="showRValue ? '' : 'hidden lg:table-cell'"
                                    >
                                        Total R
                                    </th>
                                    <th
                                        class="hidden lg:table-cell text-center table-th px-4 py-2"
                                    >
                                        Days
                                    </th>
                                </tr>
                            </thead>
                            <tbody
                                class="divide-y divide-gray-200 dark:divide-gray-700"
                            >
                                <template v-for="month in monthlyData" :key="month.month">
                                <tr
                                    :class="month.trades.total === 0 ? 'opacity-40' : 'hover:bg-gray-50 dark:hover:bg-gray-700'"
                                >
                                    <td class="whitespace-nowrap px-4 py-3">
                                        <!-- Below lg only the headline columns fit; the
                                             month opens the rest underneath. -->
                                        <button
                                            v-if="month.trades.total > 0"
                                            type="button"
                                            class="flex items-center gap-2 rounded text-sm font-medium text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:text-white lg:hidden"
                                            :aria-expanded="expandedMonth === month.month"
                                            @click="toggleMonth(month.month)"
                                        >
                                            <ChevronRightIcon
                                                class="h-4 w-4 text-gray-400 transition-transform"
                                                :class="{ 'rotate-90': expandedMonth === month.month }"
                                            />
                                            <span class="sm:hidden">{{ month.monthName.slice(0, 3) }}</span>
                                            <span class="hidden sm:inline">{{ month.monthName }}</span>
                                        </button>
                                        <span
                                            class="text-sm font-medium text-gray-900 dark:text-white"
                                            :class="month.trades.total > 0 ? 'hidden lg:inline' : 'pl-6 lg:pl-0'"
                                        >
                                            <span class="sm:hidden">{{ month.monthName.slice(0, 3) }}</span>
                                            <span class="hidden sm:inline">{{ month.monthName }}</span>
                                        </span>
                                    </td>
                                    <td
                                        class="hidden sm:table-cell whitespace-nowrap text-center text-sm font-medium text-gray-900 dark:text-white px-4 py-3"
                                    >
                                        {{ month.trades.total || "-" }}
                                    </td>
                                    <td
                                        class="hidden lg:table-cell whitespace-nowrap text-center px-4 py-3"
                                    >
                                        <span
                                            v-if="month.trades.wins > 0"
                                            class="badge-success"
                                        >
                                            {{ month.trades.wins }}
                                        </span>
                                        <span v-else class="text-gray-400"
                                            >-</span
                                        >
                                    </td>
                                    <td
                                        class="hidden lg:table-cell whitespace-nowrap text-center px-4 py-3"
                                    >
                                        <span
                                            v-if="month.trades.losses > 0"
                                            class="badge-danger"
                                        >
                                            {{ month.trades.losses }}
                                        </span>
                                        <span v-else class="text-gray-400"
                                            >-</span
                                        >
                                    </td>
                                    <td
                                        class="hidden lg:table-cell whitespace-nowrap text-center px-4 py-3"
                                    >
                                        <span
                                            v-if="month.trades.breakeven > 0"
                                            class="badge-neutral"
                                        >
                                            {{ month.trades.breakeven }}
                                        </span>
                                        <span v-else class="text-gray-400"
                                            >-</span
                                        >
                                    </td>
                                    <td
                                        class="whitespace-nowrap text-center px-4 py-3"
                                    >
                                        <div
                                            v-if="month.trades.total > 0"
                                            class="flex flex-col items-center"
                                        >
                                            <span
                                                class="badge"
                                                :class="getWinRateBadgeClass( month.metrics.winRate, )"
                                            >
                                                {{
                                                    formatPercentage(
                                                        month.metrics.winRate,
                                                    )
                                                }}
                                            </span>
                                            <span
                                                v-if="month.trades.breakeven > 0"
                                                class="mt-0.5 text-xs text-gray-500 dark:text-gray-400"
                                            >
                                                {{
                                                    formatPercentage(
                                                        month.metrics
                                                            .winRateExcludingBreakeven,
                                                    )
                                                }}
                                                excl. BE
                                            </span>
                                        </div>
                                        <span v-else class="text-gray-400"
                                            >-</span
                                        >
                                    </td>
                                    <td
                                        v-if="!showRValue"
                                        class="whitespace-nowrap text-right text-sm font-semibold px-4 py-3"
                                        :class="month.trades.total > 0 ? getPnLClass(month.pnl.total) : 'text-gray-400'"
                                    >
                                        {{
                                            month.trades.total > 0
                                                ? formatCurrency(
                                                      month.pnl.total,
                                                  )
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell whitespace-nowrap text-right text-sm px-4 py-3"
                                        :class="month.trades.total > 0 ? getPnLClass(month.pnl.average) : 'text-gray-400'"
                                    >
                                        {{
                                            month.trades.total > 0
                                                ? formatCurrency(
                                                      month.pnl.average,
                                                  )
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell whitespace-nowrap text-right text-sm text-green-700 dark:text-green-400 px-4 py-3"
                                    >
                                        {{
                                            month.trades.wins > 0
                                                ? formatCurrency(
                                                      month.pnl.avgWin,
                                                  )
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        v-if="!showRValue"
                                        class="hidden lg:table-cell whitespace-nowrap text-right text-sm text-red-600 dark:text-red-400 px-4 py-3"
                                    >
                                        {{
                                            month.trades.losses > 0
                                                ? formatCurrency(
                                                      month.pnl.avgLoss,
                                                  )
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        class="hidden lg:table-cell whitespace-nowrap text-center text-sm font-medium text-primary-700 px-4 py-3"
                                    >
                                        {{
                                            month.metrics.avgRValue !== 0
                                                ? formatR(month.metrics.avgRValue)
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        class="whitespace-nowrap text-center text-sm font-semibold px-4 py-3"
                                        :class="[showRValue ? '' : 'hidden lg:table-cell', month.trades.total > 0 ? getRValueClass( month.metrics.totalRValue, ) : 'text-gray-400']"
                                    >
                                        {{
                                            month.trades.total > 0 &&
                                            month.metrics.totalRValue !== 0
                                                ? formatR(month.metrics.totalRValue)
                                                : "-"
                                        }}
                                    </td>
                                    <td
                                        class="hidden lg:table-cell whitespace-nowrap text-center px-4 py-3"
                                    >
                                        <span
                                            v-if="month.metrics.tradingDays > 0"
                                            class="badge-primary"
                                        >
                                            {{ month.metrics.tradingDays }}
                                        </span>
                                        <span v-else class="text-gray-400"
                                            >-</span
                                        >
                                    </td>
                                </tr>
                                <tr
                                    v-if="expandedMonth === month.month && month.trades.total > 0"
                                    class="bg-gray-50 dark:bg-gray-900/40 lg:hidden"
                                >
                                    <td colspan="4" class="px-4 py-3">
                                        <dl class="grid grid-cols-3 gap-4 text-sm" data-testid="month-detail">
                                            <div v-for="item in monthDetail(month)" :key="item.label">
                                                <dt class="text-label">{{ item.label }}</dt>
                                                <dd class="mt-1 text-mono-num font-medium" :class="item.tone || 'text-gray-900 dark:text-white'">{{ item.value }}</dd>
                                            </div>
                                        </dl>
                                    </td>
                                </tr>
                                </template>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <!-- Charts -->
            <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div class="card">
                    <div class="card-body">
                        <div class="flex items-center justify-between mb-4">
                            <h3 class="heading-card">
                                Monthly
                                {{ showRValue ? "R-Value" : "P&L" }} Trend
                            </h3>
                            <button
                                @click="toggleRValue"
                                class="btn-sm"
                                :class="showRValue ? 'btn-primary' : 'btn-secondary'"
                            >
                                {{
                                    showRValue
                                        ? `Show P&L (${currencySymbol})`
                                        : "Show R-Value"
                                }}
                            </button>
                        </div>
                        <!-- Canvas stays mounted so the ref exists when the
                             chart is drawn; the skeleton covers it until then. -->
                        <div class="relative h-80" :aria-busy="!chartsReady">
                            <div
                                v-if="!chartsReady"
                                class="skeleton absolute inset-0"
                                data-testid="pnl-chart-skeleton"
                            ></div>
                            <canvas
                                ref="pnlChartCanvas"
                                id="pnl-chart"
                            ></canvas>
                        </div>
                    </div>
                </div>

                <div class="card">
                    <div class="card-body">
                        <h3
                            class="heading-card mb-4"
                        >
                            Win Rate by Month
                        </h3>
                        <div class="relative h-80" :aria-busy="!chartsReady">
                            <div
                                v-if="!chartsReady"
                                class="skeleton absolute inset-0"
                                data-testid="winrate-chart-skeleton"
                            ></div>
                            <canvas
                                ref="winRateChartCanvas"
                                id="winrate-chart"
                            ></canvas>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/vue/24/outline";
import { ref, onMounted, onUnmounted, computed, nextTick, watch } from "vue";
import { useTradesStore } from "@/stores/trades";
import { useUiPreferencesStore } from "@/stores/uiPreferences";
import { Chart } from "@/lib/chartSetup";
import { useGlobalAccountFilter } from "@/composables/useGlobalAccountFilter";
import { useCurrencyFormatter } from "@/composables/useCurrencyFormatter";
import { formatDecimal, formatPercent as formatPercentBase } from "@/utils/formatters";
import { formatR } from "@/utils/rFormat";
import api from "@/services/api";
import BaseSelect from "@/components/common/BaseSelect.vue";
import TagManagement from "@/components/trades/TagManagement.vue";

const tradesStore = useTradesStore();
const uiPreferencesStore = useUiPreferencesStore();
const { selectedAccount } = useGlobalAccountFilter();
const { formatCurrency, currencySymbol } = useCurrencyFormatter();

const loading = ref(false);
const initialLoading = ref(true); // Track initial load separately to preserve scroll on refresh
const error = ref(null);

// Load saved year from localStorage, or default to current year
const getSavedYear = () => {
    const saved = localStorage.getItem("monthlyPerformanceYear");
    if (saved) {
        const year = parseInt(saved);
        const currentYear = new Date().getFullYear();
        // Validate year is reasonable (within 10 years of current)
        if (!isNaN(year) && year >= currentYear - 10 && year <= currentYear) {
            return year;
        }
    }
    return new Date().getFullYear();
};

const selectedYear = ref(getSavedYear());

// Filter state — Tags and Strategy multi-select. The monthly page intentionally
// omits a time filter because the page IS the time axis; date range would
// conflict with the month-by-month layout.
const STORAGE_KEYS = {
    tags: "monthlyPerformanceTags",
    strategies: "monthlyPerformanceStrategies",
};
const readStoredArray = (key) => {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};
const selectedTags = ref(readStoredArray(STORAGE_KEYS.tags));
const selectedStrategies = ref(readStoredArray(STORAGE_KEYS.strategies));
const availableStrategies = ref([]);
const openDropdown = ref(null);

const strategiesButtonLabel = computed(() => {
    const count = selectedStrategies.value.length;
    if (count === 0) return "All Strategies";
    if (count === 1) return selectedStrategies.value[0];
    return `${count} strategies selected`;
});

const hasActiveFilters = computed(
    () =>
        selectedTags.value.length > 0 || selectedStrategies.value.length > 0,
);

const toggleDropdown = (name) => {
    openDropdown.value = openDropdown.value === name ? null : name;
};

const handleOutsideClick = (event) => {
    if (!openDropdown.value) return;
    if (!event.target.closest("[data-monthly-dropdown]")) {
        openDropdown.value = null;
    }
};

const clearFilters = () => {
    selectedTags.value = [];
    selectedStrategies.value = [];
};

const fetchAvailableStrategies = async () => {
    try {
        const response = await api.get("/trades/strategies");
        const strategies = response.data?.strategies || [];
        availableStrategies.value = strategies
            .filter((s) => typeof s === "string" && s.trim() !== "")
            .sort((a, b) => a.localeCompare(b));
    } catch (err) {
        console.warn("[MONTHLY] Failed to load strategies:", err);
        availableStrategies.value = [];
    }
};

const monthlyData = ref([]);
const yearTotals = ref({
    trades: { total: 0, wins: 0, losses: 0, breakeven: 0 },
    pnl: { total: 0, best: 0, worst: 0, avgMonthly: 0 },
    metrics: { winRate: 0, winRateExcludingBreakeven: 0, avgRValue: 0, totalRValue: 0 },
});

const showRValue = ref(false);

const expandedMonth = ref(null);
const toggleMonth = (month) => {
    expandedMonth.value = expandedMonth.value === month ? null : month;
};

// The columns a narrow table leaves out, for the row that opens under a month.
const monthDetail = (month) => {
    const { trades, pnl, metrics } = month;
    const detail = [
        { label: "Trades", value: trades.total },
        { label: "Wins", value: trades.wins },
        { label: "Losses", value: trades.losses },
        { label: "Breakeven", value: trades.breakeven },
    ];
    if (!showRValue.value) {
        detail.push(
            { label: "Avg P&L", value: formatCurrency(pnl.average), tone: getPnLClass(pnl.average) },
            { label: "Avg Win", value: trades.wins > 0 ? formatCurrency(pnl.avgWin) : "-" },
            { label: "Avg Loss", value: trades.losses > 0 ? formatCurrency(pnl.avgLoss) : "-" },
        );
    }
    detail.push({ label: "Avg R", value: metrics.avgRValue !== 0 ? formatR(metrics.avgRValue) : "-" });
    if (!showRValue.value) {
        detail.push({ label: "Total R", value: metrics.totalRValue !== 0 ? formatR(metrics.totalRValue) : "-" });
    }
    detail.push({ label: "Days", value: metrics.tradingDays });
    return detail;
};

const pnlChartCanvas = ref(null);
const winRateChartCanvas = ref(null);
let pnlChartInstance = null;
let winRateChartInstance = null;
// False until both charts have drawn; the chart cards show a skeleton meanwhile.
const chartsReady = ref(false);

const availableYears = computed(() => {
    const currentYear = new Date().getFullYear();
    const years = [];
    for (let i = 0; i < 5; i++) {
        years.push(currentYear - i);
    }
    return years;
});

// Computed property for total R-values per month
const monthlyTotalRValues = computed(() => {
    return monthlyData.value.map((month) => {
        // Use the correct totalRValue from backend (which is SUM of r_value)
        return month.metrics.totalRValue;
    });
});

// Watch for year changes and save to localStorage
watch(selectedYear, (newYear) => {
    localStorage.setItem("monthlyPerformanceYear", newYear.toString());
    uiPreferencesStore.notifyChanged("monthlyPerformanceYear", newYear);
});

// Watch for global account filter changes
watch(selectedAccount, () => {
    loadMonthlyData();
});

// Filter changes — persist and reload. `deep: true` is correct here since the
// arrays mutate in place via v-model checkboxes.
watch(
    selectedTags,
    (next) => {
        localStorage.setItem(STORAGE_KEYS.tags, JSON.stringify(next));
        loadMonthlyData();
    },
    { deep: true },
);
watch(
    selectedStrategies,
    (next) => {
        localStorage.setItem(STORAGE_KEYS.strategies, JSON.stringify(next));
        loadMonthlyData();
    },
    { deep: true },
);

const toggleRValue = () => {
    showRValue.value = !showRValue.value;
    createPnLChart();
};

const loadMonthlyData = async () => {
    loading.value = true;
    error.value = null;

    try {
        const response = await tradesStore.getMonthlyPerformance(
            selectedYear.value,
            {
                accounts: selectedAccount.value,
                tags: selectedTags.value,
                strategies: selectedStrategies.value,
            },
        );
        console.log("[MONTHLY] Response received:", response);

        if (response) {
            monthlyData.value = response.monthly || [];
            yearTotals.value = response.yearTotals || {
                trades: { total: 0, wins: 0, losses: 0, breakeven: 0 },
                pnl: { total: 0, best: 0, worst: 0, avgMonthly: 0 },
                metrics: { winRate: 0, avgRValue: 0, totalRValue: 0 },
            };

            console.log(
                "[MONTHLY] Data loaded - months:",
                monthlyData.value.length,
            );

            // Wait for DOM to update
            await nextTick();
            setTimeout(() => {
                console.log("[CHARTS] Rendering charts after timeout");
                renderCharts();
            }, 100);
        }
    } catch (err) {
        console.error("[ERROR] Failed to load monthly performance:", err);
        error.value =
            "Failed to load monthly performance data. Please try again.";
    } finally {
        loading.value = false;
        initialLoading.value = false;
    }
};

const renderCharts = () => {
    console.log("[CHARTS] renderCharts called");
    console.log("[CHARTS] Canvas refs:", {
        pnl: !!pnlChartCanvas.value,
        winRate: !!winRateChartCanvas.value,
    });
    console.log("[CHARTS] Data length:", monthlyData.value.length);

    if (monthlyData.value.length > 0) {
        createPnLChart();
        createWinRateChart();
    } else {
        console.warn("[CHARTS] No data available for charts");
    }
    chartsReady.value = true;
};

const createPnLChart = () => {
    if (!pnlChartCanvas.value) {
        console.error("[CHARTS] P&L canvas element not found!");
        return;
    }

    console.log("[CHARTS] Creating chart... showRValue:", showRValue.value);

    // Destroy existing chart
    if (pnlChartInstance) {
        pnlChartInstance.destroy();
    }

    const ctx = pnlChartCanvas.value.getContext("2d");
    const labels = monthlyData.value.map((m) =>
        m.monthName.trim().substring(0, 3),
    );

    // Use R-values or P&L based on toggle
    const data = showRValue.value
        ? monthlyTotalRValues.value
        : monthlyData.value.map((m) => m.pnl.total);

    const colors = data.map((value) => {
        if (value > 0) return "rgba(16, 185, 129, 0.8)"; // green
        if (value < 0) return "rgba(239, 68, 68, 0.8)"; // red
        return "rgba(156, 163, 175, 0.8)"; // gray
    });

    console.log("[CHARTS] Chart data:", {
        labels,
        data,
        showRValue: showRValue.value,
    });

    pnlChartInstance = new Chart(ctx, {
        type: "bar",
        data: {
            labels,
            datasets: [
                {
                    label: showRValue.value ? "Monthly R-Value" : "Monthly P&L",
                    data,
                    backgroundColor: colors,
                    borderColor: colors.map((c) => c.replace("0.8", "1")),
                    borderWidth: 2,
                    borderRadius: 4,
                },
            ],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    display: false,
                },
                tooltip: {
                    callbacks: {
                        label: (context) =>
                            showRValue.value
                                ? `R-Value: ${formatR(context.raw)}`
                                : `P&L: ${formatCurrency(context.raw)}`,
                    },
                },
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: {
                        callback: (value) =>
                            showRValue.value
                                ? `${formatDecimal(value, { digits: 1 })}R`
                                : formatCurrency(value, { compact: true }),
                    },
                },
            },
        },
    });

    console.log("[CHARTS] Chart created successfully");
};

const createWinRateChart = () => {
    if (!winRateChartCanvas.value) {
        console.error("[CHARTS] Win Rate canvas element not found!");
        return;
    }

    console.log("[CHARTS] Creating Win Rate chart...");

    // Destroy existing chart
    if (winRateChartInstance) {
        winRateChartInstance.destroy();
    }

    const ctx = winRateChartCanvas.value.getContext("2d");
    const labels = monthlyData.value.map((m) =>
        m.monthName.trim().substring(0, 3),
    );
    const data = winRateSeries(monthlyData.value);

    console.log("[CHARTS] Win Rate data:", { labels, data });

    winRateChartInstance = new Chart(ctx, {
        type: "line",
        data: {
            labels,
            datasets: [
                {
                    label: "Win Rate %",
                    data,
                    borderColor: "rgb(240, 129, 42)", // primary-500
                    backgroundColor: "rgba(240, 129, 42, 0.1)",
                    borderWidth: 2,
                    // Straight segments, and months without trades are gaps
                    // (null) rather than 0%, so the line never invents a dip.
                    tension: 0,
                    spanGaps: false,
                    fill: true,
                    pointRadius: 4,
                    pointHoverRadius: 6,
                },
            ],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    display: false,
                },
                tooltip: {
                    callbacks: {
                        label: (context) =>
                            `Win Rate: ${formatPercentBase(context.raw)}`,
                    },
                },
            },
            scales: {
                y: {
                    beginAtZero: true,
                    max: 100,
                    ticks: {
                        callback: (value) => `${value}%`,
                    },
                },
            },
        },
    });

    console.log("[CHARTS] Win Rate chart created successfully");
};

// Win rate per month for the chart. A month with no trades has no win rate,
// so it is null (a gap) instead of a 0% point.
const winRateSeries = (months) =>
    months.map((m) => (m.trades?.total > 0 ? m.metrics.winRate : null));

// Formatting helpers
const formatPercentage = (value) => formatPercentBase(value, { digits: 1 });

const getPnLClass = (value) => {
    if (value > 0) return "text-green-700 dark:text-green-400";
    if (value < 0) return "text-red-600 dark:text-red-400";
    return "text-gray-500";
};

const getWinRateBadgeClass = (value) => {
    if (value >= 60)
        return "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200";
    if (value >= 50)
        return "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200";
    return "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200";
};

const getRValueClass = (value) => {
    if (value > 0) return "text-green-700 dark:text-green-400";
    if (value < 0) return "text-red-600 dark:text-red-400";
    return "text-gray-500";
};

onMounted(() => {
    console.log("[MONTHLY] Component mounted");
    loadMonthlyData();
    fetchAvailableStrategies();
    document.addEventListener("click", handleOutsideClick);
});

onUnmounted(() => {
    document.removeEventListener("click", handleOutsideClick);
});
</script>
