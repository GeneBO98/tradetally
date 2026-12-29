<template>
    <div v-if="data?.configured" class="card card-body mb-6">
        <h3 class="heading-card mb-1">Crowd mentions</h3>
        <p class="text-sm text-gray-500 dark:text-gray-400 mb-3">
            Daily mentions and sentiment (0 very bearish, 100 very bullish) from
            <a
                href="https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=tradetally"
                target="_blank"
                rel="noopener noreferrer"
                class="underline"
            >AssetFeed</a>.
            The data is delayed and is not a trading signal.
        </p>

        <p v-if="data.error" class="text-sm text-gray-500 dark:text-gray-400">
            {{ data.error }}
        </p>
        <p v-else-if="!data.days.length" class="text-sm text-gray-500 dark:text-gray-400">
            No data for {{ data.symbol }}.
        </p>
        <div v-else class="max-h-64 overflow-y-auto">
            <table class="w-full text-sm text-gray-900 dark:text-white">
                <thead>
                    <tr class="text-left text-gray-500 dark:text-gray-400">
                        <th class="py-1 font-medium">Date</th>
                        <th class="py-1 font-medium text-right">Mentions</th>
                        <th class="py-1 font-medium text-right">Sentiment</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="day in data.days" :key="day.date">
                        <td class="py-1">{{ day.date }}</td>
                        <td class="py-1 text-right">{{ day.mentions ?? '-' }}</td>
                        <td class="py-1 text-right">{{ day.sentiment ?? '-' }}</td>
                    </tr>
                </tbody>
            </table>
        </div>
    </div>
</template>

<script setup>
import { ref, watch } from 'vue'
import api from '@/services/api'

const props = defineProps({
    symbol: { type: String, required: true }
})

const data = ref(null)

watch(
    () => props.symbol,
    async (symbol) => {
        data.value = null
        try {
            const response = await api.get('/symbols/crowd-mentions', { params: { symbol } })
            if (symbol === props.symbol) data.value = response.data
        } catch {
            // The card is optional: the page works without it
        }
    },
    { immediate: true }
)
</script>
