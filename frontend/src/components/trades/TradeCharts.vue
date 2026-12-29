<template>
    <div v-if="charts && charts.length > 0" class="space-y-4">
        <h3 class="heading-card">
            Chart Links
        </h3>

        <!-- Charts display - responsive grid -->
        <div
            :class="[ 'grid gap-6', charts.length === 1 ? 'grid-cols-1 max-w-4xl mx-auto' : 'grid-cols-1 md:grid-cols-2', ]"
        >
            <div v-for="chart in charts" :key="chart.id" class="relative group">
                <!-- Chart title if provided -->
                <h4
                    v-if="chart.chartTitle || chart.chart_title"
                    class="heading-card mb-2"
                >
                    {{ chart.chartTitle || chart.chart_title }}
                </h4>

                <!-- Chart image preview -->
                <div
                    class="bg-gray-100 dark:bg-gray-700 rounded-lg overflow-hidden shadow-lg"
                >
                    <a
                        :href="chart.chartUrl || chart.chart_url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="focus-inset block"
                    >
                        <div class="relative">
                            <!-- Try to load as image first -->
                            <img
                                v-if="
                                    hasResolvedImage(chart) &&
                                    !hasImageError(chart)
                                "
                                :src="getResolvedImageUrl(chart)"
                                :alt="
                                    chart.chartTitle ||
                                    chart.chart_title ||
                                    'Chart'
                                "
                                class="w-full h-auto cursor-pointer hover:opacity-95 transition-opacity duration-200"
                                @error="(e) => handleChartImageError(e, chart)"
                                @click.prevent="openInNewTab(chart)"
                            />
                            <!-- Loading state while fetching authed image -->
                            <div
                                v-else-if="
                                    getDirectImageUrl(chart) &&
                                    !hasImageError(chart) &&
                                    !authedImage.hasError(chart)
                                "
                                class="w-full aspect-video flex items-center justify-center bg-gray-100 dark:bg-gray-700"
                            >
                                <div class="spinner spinner-md"></div>
                            </div>
                            <!-- If image fails, show nice preview card -->
                            <div
                                v-else
                                class="w-full p-12 flex flex-col items-center justify-center bg-gray-50 dark:bg-gray-900/40 slot hover:border-primary-400 dark:hover:border-primary-500 transition-colors cursor-pointer"
                                @click.prevent="openInNewTab(chart)"
                            >
                                <component :is="isVideoLink(chart) ? PlayIcon : ChartBarIcon" class="h-6 w-6 mb-4 text-primary-700 dark:text-primary-400" />
                                <p
                                    class="text-lg font-medium text-gray-900 dark:text-white mb-2"
                                >
                                    {{ isVideoLink(chart) ? 'YouTube Video' : 'Chart Preview Unavailable' }}
                                </p>
                                <p
                                    class="text-sm text-gray-600 dark:text-gray-300 mb-4 text-center max-w-md"
                                >
                                    {{ isVideoLink(chart) ? 'Open this video on YouTube' : 'Open this chart in a new tab' }}
                                </p>
                                <div
                                    class="flex items-center space-x-2 text-primary-700 dark:text-primary-400 font-medium"
                                >
                                    <span>{{ isVideoLink(chart) ? 'Watch Video' : 'Open Chart' }}</span>
                                    <ArrowTopRightOnSquareIcon class="h-4 w-4" />
                                </div>
                            </div>
                        </div>
                    </a>
                </div>

                <!-- Chart URL link -->
                <div class="mt-2 flex items-center justify-between">
                    <div class="flex items-center space-x-2 flex-1 min-w-0">
                        <LinkIcon class="h-4 w-4 text-gray-400 flex-shrink-0" />
                        <a
                            :href="chart.chartUrl || chart.chart_url"
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300 text-sm truncate"
                        >
                            {{ chart.chartUrl || chart.chart_url }}
                        </a>
                        <button
                            @click="copyChartUrl(chart)"
                            class="btn-ghost btn-sm flex-shrink-0"
                            title="Copy link"
                        >
                            <ClipboardIcon class="h-4 w-4" />
                        </button>
                    </div>

                    <!-- Delete button (only for trade owner) -->
                    <button
                        v-if="canDelete"
                        type="button"
                        @click.stop="deleteChart(chart)"
                        class="ml-2 bg-red-500 text-white rounded-full w-8 h-8 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-600 shadow-lg flex-shrink-0"
                    >
                        <XMarkIcon class="w-4 h-4" />
                    </button>
                </div>
            </div>
        </div>

        <!-- Chart modal -->
        <div
            v-if="selectedChart"
            class="modal-overlay flex items-center justify-center p-4"
            @click="closeChart"
        >
            <div class="relative max-w-6xl w-full" @click.stop>
                <!-- Try image first -->
                <img
                    v-if="
                        hasResolvedImage(selectedChart) &&
                        !hasImageError(selectedChart)
                    "
                    :src="getResolvedImageUrl(selectedChart)"
                    :alt="
                        selectedChart.chartTitle ||
                        selectedChart.chart_title ||
                        'Chart'
                    "
                    class="max-w-full max-h-[90vh] object-contain mx-auto rounded"
                />
                <!-- If image fails, show message and open button -->
                <div
                    v-else
                    class="bg-white dark:bg-gray-800 rounded-lg p-12 text-center max-w-2xl mx-auto"
                >
                    <ChartBarIcon class="h-6 w-6 mx-auto mb-6 text-primary-700 dark:text-primary-400" />
                    <h3
                        class="heading-section mb-4"
                    >
                        {{
                            selectedChart.chartTitle ||
                            selectedChart.chart_title ||
                            "Chart"
                        }}
                    </h3>
                    <p class="text-gray-600 dark:text-gray-300 mb-8">
                        A preview is unavailable for this link. Open the chart in a new tab to view it.
                    </p>
                    <button
                        @click="openInNewTab(selectedChart)"
                        class="btn-primary space-x-2"
                    >
                        <span>Open Chart</span>
                        <ArrowTopRightOnSquareIcon class="h-5 w-5" />
                    </button>
                </div>

                <!-- Close button -->
                <button
                    type="button"
                    @click="closeChart"
                    class="absolute top-4 right-4 bg-white dark:bg-gray-800 text-gray-900 dark:text-white rounded-full w-10 h-10 flex items-center justify-center hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                    <XMarkIcon class="w-6 h-6" />
                </button>

                <!-- Chart info (only show when image is displayed) -->
                <div
                    v-if="
                        hasResolvedImage(selectedChart) &&
                        !hasImageError(selectedChart)
                    "
                    class="absolute bottom-4 left-4 bg-black bg-opacity-50 text-white px-4 py-2 rounded"
                >
                    <p
                        v-if="
                            selectedChart.chartTitle ||
                            selectedChart.chart_title
                        "
                        class="text-sm font-medium"
                    >
                        {{
                            selectedChart.chartTitle ||
                            selectedChart.chart_title
                        }}
                    </p>
                    <a
                        :href="
                            selectedChart.chartUrl || selectedChart.chart_url
                        "
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-xs opacity-75 hover:opacity-100 underline"
                    >
                        Open Chart
                    </a>
                </div>
            </div>
        </div>

        <!-- Delete confirmation modal -->
        <div
            v-if="chartToDelete"
            class="fixed inset-0 z-50 overflow-y-auto"
            @click="cancelDelete"
        >
            <div
                class="flex min-h-screen items-center justify-center p-4"
            >
                <div
                    class="modal-backdrop"
                ></div>


                <div role="dialog" aria-modal="true"
                    class="modal-panel w-full modal-body max-w-lg"
                    @click.stop
                >
                    <div class="sm:flex sm:items-start">
                        <div
                            class="mx-auto flex-shrink-0 flex items-center justify-center h-12 w-12 rounded-full bg-red-100 dark:bg-red-900/20 sm:mx-0 sm:h-10 sm:w-10"
                        >
                            <ExclamationTriangleIcon class="h-6 w-6 text-red-600 dark:text-red-400" />
                        </div>
                        <div
                            class="mt-3 text-center sm:mt-0 sm:ml-4 sm:text-left"
                        >
                            <h3
                                class="heading-card leading-6"
                            >
                                Delete Chart
                            </h3>
                            <div class="mt-2">
                                <p
                                    class="text-sm text-gray-500 dark:text-gray-400"
                                >
                                    Are you sure you want to delete this chart?
                                    This action cannot be undone.
                                </p>
                            </div>
                        </div>
                    </div>
                    <div class="mt-5 sm:mt-4 sm:flex sm:flex-row-reverse">
                        <button
                            type="button"
                            @click="confirmDelete"
                            class="btn-danger w-full justify-center sm:ml-3 sm:w-auto sm:text-sm"
                        >
                            Delete
                        </button>
                        <button
                            type="button"
                            @click="cancelDelete"
                            class="btn-secondary mt-3 w-full sm:mt-0 sm:w-auto"
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import {
  ArrowTopRightOnSquareIcon,
  ChartBarIcon,
  ClipboardIcon,
  ExclamationTriangleIcon,
  LinkIcon,
  XMarkIcon,
  PlayIcon
} from "@heroicons/vue/24/outline";
import { ref, toRef } from "vue";
import { useNotification } from "@/composables/useNotification";
import { useAuthedImage } from "@/composables/useAuthedImage";
import api from "@/services/api";
import { isYouTubeLink } from "@/utils/chartLinks";

const props = defineProps({
    tradeId: {
        type: String,
        required: true,
    },
    charts: {
        type: Array,
        default: () => [],
    },
    canDelete: {
        type: Boolean,
        default: false,
    },
});

const emit = defineEmits(["deleted"]);

const { showSuccess, showError } = useNotification();

const selectedChart = ref(null);
const chartToDelete = ref(null);
// Use relative path for image URLs to stay same-origin (avoids CORS issues)
// VITE_API_URL may be an absolute URL (e.g., http://localhost:3030/api) which
// would make <img> tags cross-origin. Extract just the path portion instead.
const apiBasePath = (() => {
    const url = import.meta.env.VITE_API_URL || "/api";
    try {
        return new URL(url).pathname.replace(/\/$/, "");
    } catch {
        return url.replace(/\/$/, "");
    }
})();

function getTradingViewSnapshotProxyUrl(snapshotId) {
    return `${apiBasePath}/trades/tradingview/snapshot/${snapshotId}`;
}

function isVideoLink(chart) {
    return isYouTubeLink(chart.chart_url ?? chart.chartUrl);
}

function getDirectImageUrl(chart) {
    if (isVideoLink(chart)) return null;
    const chart_url = chart.chart_url ?? chart.chartUrl;
    let url;
    try {
        url = new URL(chart_url);
    } catch {
        return null;
    }
    if (!["http:", "https:"].includes(url.protocol)) return null;

    // TradingView snapshots still need the authenticated image proxy.
    const snapshot_match = url.pathname.match(/^\/x\/([a-zA-Z0-9]+)\/?$/i);
    if (/(^|\.)tradingview\.com$/i.test(url.hostname) && snapshot_match) {
        return getTradingViewSnapshotProxyUrl(snapshot_match[1]);
    }

    // Image hosts can serve images without a filename extension. Let the
    // browser load the URL as an image and show the link fallback on error.
    return chart_url;
}

// Fetch /api/-served chart images via axios (sends Authorization header) and
// resolve to blob URLs; external image URLs pass through unchanged.
const authedImage = useAuthedImage(toRef(props, "charts"), (chart) => {
    if (!chart || !chart.id) return null;
    const url = getDirectImageUrl(chart);
    if (!url) return null;
    return { id: chart.id, url };
});

function getResolvedImageUrl(chart) {
    return authedImage.urlFor(chart) || null;
}

function hasResolvedImage(chart) {
    return !!authedImage.urlFor(chart);
}

function openChart(chart) {
    selectedChart.value = chart;
}

function closeChart() {
    selectedChart.value = null;
}

function openInNewTab(chart) {
    const chartUrl = chart.chartUrl || chart.chart_url;
    if (chartUrl) {
        window.open(chartUrl, "_blank", "noopener,noreferrer");
    }
}

const failed_image_urls = ref(new Set());

function hasImageError(chart) {
    return failed_image_urls.value.has(getDirectImageUrl(chart));
}

function handleChartImageError(event, chart) {
    failed_image_urls.value.add(getDirectImageUrl(chart));
}

async function copyChartUrl(chart) {
    const chartUrl = chart.chartUrl || chart.chart_url;
    try {
        await navigator.clipboard.writeText(chartUrl);
        showSuccess("Success", "Chart URL copied to clipboard");
    } catch (error) {
        console.error("Failed to copy URL:", error);
        showError("Error", "Failed to copy URL to clipboard");
    }
}

function deleteChart(chart) {
    chartToDelete.value = chart;
}

function cancelDelete() {
    chartToDelete.value = null;
}

async function confirmDelete() {
    if (!chartToDelete.value) return;

    try {
        await api.delete(
            `/trades/${props.tradeId}/charts/${chartToDelete.value.id}`,
        );
        showSuccess("Success", "Chart deleted successfully");
        emit("deleted", chartToDelete.value.id);
        chartToDelete.value = null;
    } catch (error) {
        console.error("Failed to delete chart:", error);
        showError(
            "Error",
            error.response?.data?.error || "Failed to delete chart",
        );
        chartToDelete.value = null;
    }
}
</script>
