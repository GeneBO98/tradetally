<template>
    <ul class="mt-1.5 space-y-1">
        <li v-for="(item, index) in items" :key="index" class="text-sm">
            <a
                v-if="item.url"
                :href="item.url"
                target="_blank"
                rel="noopener noreferrer"
                class="text-primary-700 hover:underline dark:text-primary-400"
            >{{ item.title }}</a>
            <span v-else class="text-gray-700 dark:text-gray-200">{{ item.title }}</span>
            <span v-if="caption(item)" class="ml-1.5 text-gray-500 dark:text-gray-400">{{ caption(item) }}</span>
        </li>
    </ul>
</template>

<script setup>
import { format, parseISO } from "date-fns";

defineProps({ items: { type: Array, required: true } });

const caption = ({ source, date }) =>
    [source, date && format(parseISO(date), "MMM d, yyyy")].filter(Boolean).join(", ");
</script>
