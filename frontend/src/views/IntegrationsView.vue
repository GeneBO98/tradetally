<template>
  <div class="content-wrapper py-8">
    <div class="mb-8">
      <h1 class="heading-page">Integrations</h1>
      <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
        Connect TradeTally to the tools you already use. Brokerage accounts are on
        <router-link :to="{ name: 'broker-sync' }" class="font-medium text-primary-700 hover:underline dark:text-primary-400">Broker Sync</router-link>.
      </p>
    </div>

    <div class="space-y-6">
      <McpConnectorCard />
      <ChatBotsCard />
      <CalendarFeedCard />
      <TradeIntakeCard />
      <ExportSyncCard />
      <WearablesCard />
    </div>
  </div>
</template>

<script setup>
// Each card loads its own status and renders nothing when its integration is
// not configured on this server, so the page only lists what can be used.
import McpConnectorCard from '@/components/integrations/McpConnectorCard.vue'
import ChatBotsCard from '@/components/integrations/ChatBotsCard.vue'
import CalendarFeedCard from '@/components/integrations/CalendarFeedCard.vue'
import TradeIntakeCard from '@/components/integrations/TradeIntakeCard.vue'
import ExportSyncCard from '@/components/integrations/ExportSyncCard.vue'
import WearablesCard from '@/components/integrations/WearablesCard.vue'
</script>
