<template>
    <!-- Data Export & Import -->
    <div class="card">
        <div class="card-body">
            <h3
                class="heading-card mb-4"
            >
                Data Export & Import
            </h3>
            <p
                class="text-sm text-gray-600 dark:text-gray-400 mb-6"
            >
                Export all your trading data, settings, and trading
                profile as a JSON file. You can also import
                previously exported data.
            </p>

            <div class="space-y-6">
                <!-- Export Section -->
                <div class="flex items-start space-x-4">
                    <div class="flex-1">
                        <h4
                            class="heading-sub mb-3"
                        >
                            Export Your Data
                        </h4>
                        <p
                            class="text-sm text-gray-600 dark:text-gray-400 mb-4"
                        >
                            Download a complete backup of your
                            TradeTally data including trades, diary
                            entries, playbook entries, settings,
                            tags, and equity history.
                        </p>
                    </div>
                    <button
                        @click="$emit('export')"
                        :disabled="exportLoading"
                        class="btn-primary flex-shrink-0"
                    >
                        <span
                            v-if="exportLoading"
                            class="flex items-center"
                        >
                            <div
                                class="spinner spinner-xs spinner-light mr-2"
                            ></div>
                            Preparing Export...
                        </span>
                        <span v-else class="flex items-center">
                            <DocumentArrowDownIcon class="w-4 h-4 mr-2" />
                            Export All Data
                        </span>
                    </button>
                </div>

                <!-- CSV Export Section -->
                <div
                    class="flex items-start space-x-4 pt-6 border-t border-gray-200 dark:border-gray-700"
                >
                    <div class="flex-1">
                        <h4
                            class="heading-sub mb-3"
                        >
                            Export Trades to CSV
                        </h4>
                        <p
                            class="text-sm text-gray-600 dark:text-gray-400 mb-4"
                        >
                            Export all your trades to a CSV file
                            with generic headers compatible with
                            Excel, Google Sheets, and other trading
                            journals. Exports all trades with full
                            details.
                        </p>
                    </div>
                    <button
                        @click="$emit('export-csv')"
                        :disabled="csvExportLoading"
                        class="btn-secondary flex-shrink-0"
                    >
                        <span
                            v-if="csvExportLoading"
                            class="flex items-center"
                        >
                            <div
                                class="spinner spinner-xs spinner-muted mr-2"
                            ></div>
                            Exporting...
                        </span>
                        <span v-else class="flex items-center">
                            <DocumentArrowDownIcon class="w-4 h-4 mr-2" />
                            Export Trades CSV
                        </span>
                    </button>
                </div>

                <!-- Import Section -->
                <div
                    class="flex items-start space-x-4 pt-6 border-t border-gray-200 dark:border-gray-700"
                >
                    <div class="flex-1">
                        <h4
                            class="heading-sub mb-3"
                        >
                            Import Data
                        </h4>
                        <p
                            class="text-sm text-gray-600 dark:text-gray-400 mb-4"
                        >
                            Import previously exported TradeTally
                            data. This will merge with your existing
                            data without duplicating trades.
                        </p>
                    </div>
                    <div class="flex-shrink-0">
                        <input
                            ref="fileInput"
                            type="file"
                            accept=".json,application/json"
                            @change="$emit('file-select', $event)"
                            class="hidden"
                        />
                        <button
                            @click="fileInput?.click()"
                            class="btn-secondary"
                        >
                            <CloudArrowDownIcon class="w-4 h-4 mr-2" />
                            Choose File
                        </button>
                    </div>
                </div>

                <!-- Shown without a selected file too: the page may have been left -->
                <p
                    v-if="importLoading"
                    role="status"
                    class="flex items-center text-sm text-gray-600 dark:text-gray-400"
                >
                    <span class="spinner spinner-xs spinner-current mr-2"></span>
                    Importing your data. You can go to other pages while it finishes.
                </p>

                <!-- Selected File and Import Button -->
                <div
                    v-if="selectedFile"
                    class="flex items-center justify-between p-4 well"
                >
                    <span
                        class="text-sm text-gray-600 dark:text-gray-400 truncate mr-4"
                    >
                        Selected: {{ selectedFile.name }}
                    </span>
                    <button
                        @click="$emit('import')"
                        :disabled="importLoading"
                        class="btn-primary flex-shrink-0"
                    >
                        <span
                            v-if="importLoading"
                            class="flex items-center"
                        >
                            <div
                                class="spinner spinner-xs spinner-light mr-2"
                            ></div>
                            Importing...
                        </span>
                        <span v-else class="flex items-center">
                            <CloudArrowUpIcon class="w-4 h-4 mr-2" />
                            Import Data
                        </span>
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import { CloudArrowDownIcon, CloudArrowUpIcon, DocumentArrowDownIcon } from "@heroicons/vue/24/outline";
import { ref } from "vue";

defineProps({
    exportLoading: { type: Boolean, default: false },
    csvExportLoading: { type: Boolean, default: false },
    importLoading: { type: Boolean, default: false },
    selectedFile: { default: null },
});

defineEmits(["export", "export-csv", "file-select", "import"]);

const fileInput = ref(null);
</script>
