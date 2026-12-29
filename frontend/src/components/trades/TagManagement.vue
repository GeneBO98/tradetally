<template>
    <div class="tag-management">
        <!-- Tag selector dropdown -->
        <div class="relative" data-dropdown="tags">
            <button
                @click.stop="showTagDropdown = !showTagDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
            >
                <span class="truncate">
                    {{ getSelectedTagText() }}
                </span>
                <ChevronDownIcon class="h-4 w-4 text-gray-400 flex-shrink-0 ml-2" />
            </button>

            <div
                v-if="showTagDropdown"
                class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
            >
                <!-- "All Tags" option -->
                <div class="p-1">
                    <label
                        class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer"
                    >
                        <input
                            type="checkbox"
                            :checked="!modelValue || modelValue.length === 0"
                            @change="toggleAllTags"
                            class="checkbox"
                        />
                        <span class="ml-3 text-sm text-gray-900 dark:text-white"
                            >All Tags</span
                        >
                    </label>
                </div>

                <!-- Available tags -->
                <div
                    v-if="visibleTags.length > 0"
                    class="border-t border-gray-200 dark:border-gray-700"
                >
                    <div v-for="tag in visibleTags" :key="tag.id" class="p-1">
                        <label
                            class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer"
                        >
                            <input
                                type="checkbox"
                                :value="tag.name"
                                :checked="
                                    modelValue && modelValue.includes(tag.name)
                                "
                                @change="toggleTag(tag.name)"
                                class="checkbox"
                            />
                            <span class="ml-3 flex items-center gap-2">
                                <span
                                    class="w-3 h-3 rounded-full flex-shrink-0"
                                    :style="{ backgroundColor: tag.color }"
                                ></span>
                                <span
                                    class="text-sm text-gray-900 dark:text-white"
                                    >{{ tag.name }}</span
                                >
                            </span>
                        </label>
                    </div>
                </div>

                <!-- No tags message -->
                <div
                    v-else
                    class="border-t border-gray-200 dark:border-gray-700 px-3 py-2 text-sm text-gray-500 dark:text-gray-400"
                >
                    No tags created yet
                </div>

                <!-- Manage tags button -->
                <div class="border-t border-gray-200 dark:border-gray-700 p-1">
                    <button
                        @click="openTagManager"
                        type="button"
                        class="btn-ghost btn-sm w-full"
                    >
                        <PlusIcon class="w-4 h-4 mr-2" />
                        Manage Tags
                    </button>
                </div>
            </div>
        </div>

        <!-- Tag Manager Modal -->
        <div
            v-if="showTagManager"
            class="modal-overlay flex items-center justify-center overflow-y-auto p-4"
            @click.self="showTagManager = false"
        >
            <div role="dialog" aria-modal="true"
                class="modal-panel modal-body w-full max-w-md"
            >
                <div class="flex justify-between items-center mb-4">
                    <h3
                        class="modal-title"
                    >
                        Manage Tags
                    </h3>
                    <button
                        type="button"
                        @click="showTagManager = false"
                        class="btn-icon"
                    >
                        <XMarkIcon class="h-6 w-6" />
                    </button>
                </div>

                <!-- Create new tag form -->
                <div class="mb-4">
                    <div class="flex gap-2">
                        <input
                            v-model="newTagName"
                            type="text"
                            placeholder="New tag name"
                            class="input flex-1"
                            maxlength="50"
                            @keydown.enter="createTag"
                        />
                        <input
                            v-model="newTagColor"
                            type="color"
                            class="w-12 h-10 rounded border border-gray-300 dark:border-gray-600 cursor-pointer"
                            title="Tag color"
                        />
                        <button
                            type="button"
                            @click="createTag"
                            :disabled="!newTagName.trim() || creatingTag"
                            class="btn-primary"
                        >
                            Add
                        </button>
                    </div>
                </div>

                <!-- Existing tags list -->
                <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">
                    Use the arrows to change the order tags appear in dropdowns.
                </p>
                <div class="space-y-2 max-h-64 overflow-y-auto">
                    <div
                        v-for="(tag, index) in orderedTags"
                        :key="tag.id"
                        class="flex items-center justify-between p-2 panel"
                    >
                        <div class="flex items-center gap-2 flex-1 min-w-0">
                            <label
                                class="relative inline-flex flex-shrink-0 cursor-pointer"
                                :title="`Change color for ${tag.name}`"
                            >
                                <span
                                    class="block w-5 h-5 rounded-full border border-gray-300 dark:border-gray-500"
                                    :style="{ backgroundColor: tag.color }"
                                ></span>
                                <input
                                    type="color"
                                    :value="tag.color"
                                    @change="updateTagColor(tag, $event.target.value)"
                                    class="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                />
                            </label>
                            <span
                                class="text-sm truncate"
                                :class="tag.hidden ? 'text-gray-400 dark:text-gray-500 line-through' : 'text-gray-900 dark:text-white'"
                                >{{ tag.name }}</span
                            >
                            <span
                                v-if="typeof tag.count === 'number'"
                                class="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0"
                                >{{ tag.count }} {{ tag.count === 1 ? 'trade' : 'trades' }}</span
                            >
                        </div>
                        <div class="flex flex-col flex-shrink-0 ml-1">
                            <button
                                type="button"
                                class="btn-icon p-0.5"
                                :disabled="index === 0"
                                title="Move up"
                                @click="moveTag(tag.name, 'up')"
                            >
                                <ChevronUpIcon class="w-4 h-4" />
                            </button>
                            <button
                                type="button"
                                class="btn-icon p-0.5"
                                :disabled="index === orderedTags.length - 1"
                                title="Move down"
                                @click="moveTag(tag.name, 'down')"
                            >
                                <ChevronDownIcon class="w-4 h-4" />
                            </button>
                        </div>
                        <button
                            type="button"
                            @click="toggleTagHidden(tag)"
                            class="btn-icon p-1 ml-2"
                            :class="tag.hidden ? 'text-gray-400 dark:text-gray-500' : 'text-primary-700 dark:text-primary-400'"
                            :title="tag.hidden ? 'Show in dropdowns' : 'Hide from dropdowns'"
                        >
                            <EyeIcon v-if="!tag.hidden" class="w-4 h-4" />
                            <EyeSlashIcon v-else class="w-4 h-4" />
                        </button>
                        <button
                            type="button"
                            @click="deleteTag(tag.id)"
                            class="btn-link-danger ml-2 flex-shrink-0"
                            title="Delete tag"
                        >
                            <TrashIcon class="w-4 h-4" />
                        </button>
                    </div>

                    <div
                        v-if="availableTags.length === 0"
                        class="text-center text-gray-500 dark:text-gray-400 py-8"
                    >
                        No tags yet. Create your first tag above!
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  EyeSlashIcon,
  PlusIcon,
  TrashIcon,
  XMarkIcon
} from "@heroicons/vue/24/outline";
import { ref, computed, onMounted, watch } from "vue";
import api from "@/services/api";
import { useNotification } from "@/composables/useNotification";
import { useTagOrder } from "@/composables/useTagOrder";

const props = defineProps({
    modelValue: {
        type: Array,
        default: () => [],
    },
});

// User-defined tag order, shared with the trade form and synced across devices.
const {
    orderUsageItems: orderTagItems,
    moveTagInUsage,
    refresh: refreshTagOrder,
} = useTagOrder();

// All tags in the user's chosen order (custom order first, then most-used).
const orderedTags = computed(() => orderTagItems(availableTags.value));

// Tags to show in the selection dropdown: drop hidden ones, but keep any that
// are currently selected so an active filter is never silently lost.
const visibleTags = computed(() =>
    orderedTags.value.filter(
        (tag) => !tag.hidden || (props.modelValue || []).includes(tag.name),
    ),
);

function moveTag(name, direction) {
    moveTagInUsage(availableTags.value, name, direction);
}

const emit = defineEmits(["update:modelValue"]);
const { showDangerConfirmation, showError } = useNotification();

const showTagDropdown = ref(false);
const showTagManager = ref(false);
const availableTags = ref([]);
const newTagName = ref("");
const newTagColor = ref("#F0812A");
const creatingTag = ref(false);

// Close dropdown when clicking outside
const handleClickOutside = (event) => {
    const dropdown = event.target.closest('[data-dropdown="tags"]');
    if (!dropdown && showTagDropdown.value) {
        showTagDropdown.value = false;
    }
};

onMounted(() => {
    document.addEventListener("click", handleClickOutside);
    refreshTagOrder();
    fetchTags();
});

watch(
    () => showTagManager.value,
    (newVal) => {
        if (!newVal) {
            fetchTags(); // Refresh tags when manager closes
        }
    },
);

async function fetchTags() {
    try {
        const response = await api.get("/tags");
        availableTags.value = response.data.tags || [];
    } catch (error) {
        console.error("[ERROR] Failed to fetch tags:", error);
    }
}

async function createTag() {
    if (!newTagName.value.trim() || creatingTag.value) return;

    creatingTag.value = true;
    try {
        const response = await api.post("/tags", {
            name: newTagName.value.trim(),
            color: newTagColor.value,
        });

        availableTags.value.push(response.data.tag);
        newTagName.value = "";
        newTagColor.value = "#F0812A";
    } catch (error) {
        console.error("[ERROR] Failed to create tag:", error);
        showError("Tag not created", error.response?.data?.message || "Failed to create tag");
    } finally {
        creatingTag.value = false;
    }
}

async function updateTagColor(tag, newColor) {
    if (!newColor || newColor === tag.color) return;

    const previousColor = tag.color;
    tag.color = newColor;

    try {
        await api.put(`/tags/${tag.id}`, { color: newColor });
    } catch (error) {
        console.error("[ERROR] Failed to update tag color:", error);
        tag.color = previousColor;
        showError("Tag not updated", error.response?.data?.message || "Failed to update tag color");
    }
}

async function toggleTagHidden(tag) {
    const next = !tag.hidden;
    tag.hidden = next; // optimistic
    try {
        await api.put(`/tags/${tag.id}`, { hidden: next });
    } catch (error) {
        console.error("[ERROR] Failed to update tag visibility:", error);
        tag.hidden = !next; // revert
        showError("Tag not updated", error.response?.data?.message || "Failed to update tag");
    }
}

function deleteTag(tagId) {
    showDangerConfirmation(
        "Delete Tag",
        "Are you sure you want to delete this tag? It will be removed from all trades.",
        async () => {
            try {
                await api.delete(`/tags/${tagId}`);
                availableTags.value = availableTags.value.filter(
                    (t) => t.id !== tagId,
                );
            } catch (error) {
                console.error("[ERROR] Failed to delete tag:", error);
                showError("Tag not deleted", "Failed to delete tag");
            }
        },
    );
}

function toggleTag(tagName) {
    const currentTags = props.modelValue || [];
    const index = currentTags.indexOf(tagName);

    if (index > -1) {
        emit(
            "update:modelValue",
            currentTags.filter((t) => t !== tagName),
        );
    } else {
        emit("update:modelValue", [...currentTags, tagName]);
    }
}

function toggleAllTags(event) {
    if (event.target.checked) {
        emit("update:modelValue", []);
    }
}

function getSelectedTagText() {
    if (!props.modelValue || props.modelValue.length === 0) return "All Tags";
    if (props.modelValue.length === 1) return props.modelValue[0];
    return `${props.modelValue.length} tags selected`;
}

function openTagManager() {
    showTagDropdown.value = false;
    showTagManager.value = true;
}
</script>
