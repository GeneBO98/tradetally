<template>
  <div class="content-wrapper py-8">
    <div class="mb-8">
      <h1 class="heading-page">Broker Sync</h1>
      <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
        Connect your brokerage accounts to automatically sync trades.
      </p>
    </div>

    <!-- IBKR Maintenance Notice -->
    <IBKRNoticeBanner />

    <!-- Broker sync is becoming a Pro feature: grace-period notice for existing free connections -->
    <div v-if="showGraceBanner" class="callout-warning mb-6">
      <div class="flex">
        <svg class="h-5 w-5 text-yellow-400 flex-shrink-0" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd" />
        </svg>
        <div class="ml-3 text-sm text-yellow-700 dark:text-yellow-300">
          <strong>Broker sync is becoming a Pro feature.</strong>
          Your connected brokers will keep syncing until <strong>{{ graceEndsAtFormatted }}</strong>.
          <router-link :to="pricingLink" class="font-medium underline">Upgrade to Pro</router-link>
          to keep automatic syncing after that.
        </div>
      </div>
    </div>

    <!-- Grace window ended: sync paused for free users -->
    <div v-else-if="showSyncPausedBanner" class="callout-warning mb-6">
      <div class="flex">
        <svg class="h-5 w-5 text-yellow-400 flex-shrink-0" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clip-rule="evenodd" />
        </svg>
        <div class="ml-3 text-sm text-yellow-700 dark:text-yellow-300">
          <strong>Broker sync is paused.</strong>
          Automatic syncing is now a Pro feature.
          <router-link :to="pricingLink" class="font-medium underline">Upgrade to Pro</router-link>
          to resume, or use CSV import. Your existing connections and trades are unchanged.
        </div>
      </div>
    </div>

    <!-- Success/Error Messages -->
    <div v-if="successMessage" class="callout-success mb-6">
      <div class="flex">
        <svg class="h-5 w-5 text-green-700 dark:text-green-400" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd" />
        </svg>
        <p class="ml-3 text-sm text-green-700 dark:text-green-300">{{ successMessage }}</p>
      </div>
    </div>

    <div v-if="store.error" class="callout-danger mb-6">
      <div class="flex">
        <svg class="h-5 w-5 text-red-600 dark:text-red-400" viewBox="0 0 20 20" fill="currentColor">
          <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clip-rule="evenodd" />
        </svg>
        <p class="ml-3 text-sm text-red-700 dark:text-red-300">{{ store.error }}</p>
      </div>
    </div>

    <!-- Loading State -->
    <div v-if="initial_loading" class="flex items-center justify-center py-12">
      <div class="spinner spinner-md"></div>
    </div>

    <!-- Main Content -->
    <div v-else class="space-y-8">
      <!-- Connected Brokers -->
      <div v-if="store.hasConnections" class="space-y-4">
        <h2 class="heading-card">Connected Brokers</h2>

        <div class="grid gap-4 md:grid-cols-2">
          <BrokerConnectionCard
            v-for="connection in store.connections"
            :key="connection.id"
            :connection="connection"
            :sync-disabled="!canSync"
            @sync="handleSync"
            @reconnect="handleReconnect"
            @test="handleTest"
            @settings="openSettingsModal"
            @delete="handleDelete"
            @deleteTrades="handleDeleteTrades"
          />
        </div>
      </div>

      <!-- Add New Connection (Pro only) -->
      <div v-if="canCreate" class="card">
        <div class="card-body">
          <h3 class="heading-card mb-6">Add Broker Connection</h3>

          <div class="grid gap-6 md:grid-cols-2" data-tour="broker-sync-add-broker">
            <!-- IBKR Card -->
            <div
              class="p-6 border-2 border-dashed border-gray-300 dark:border-gray-600 hover:border-primary-500 dark:hover:border-primary-400 rounded-lg transition-colors cursor-pointer"
              @click="openIBKRModal()"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-red-100 dark:bg-red-900/30 rounded-lg flex items-center justify-center">
                  <span class="text-red-600 dark:text-red-400 font-bold text-lg">IB</span>
                </div>
                <div>
                  <h4 class="heading-card">Interactive Brokers</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ store.ibkrConnections.length > 0 ? 'Add another IBKR account' : 'Connect via Flex Query' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Schwab Card -->
            <div
              class="p-6 border-2 rounded-lg transition-colors"
              :class="[ store.schwabConnection ? 'border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 opacity-50 cursor-not-allowed' : schwabConnecting ? 'border-primary-300 dark:border-primary-700 bg-primary-50/50 dark:bg-primary-900/10 cursor-wait' : 'border-dashed border-gray-300 dark:border-gray-600 hover:border-primary-500 dark:hover:border-primary-400 cursor-pointer' ]"
              @click="!store.schwabConnection && !schwabConnecting && requestOAuthConnect('schwab')"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-primary-100 dark:bg-primary-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="schwabConnecting" class="spinner spinner-sm"></div>
                  <span v-else class="text-primary-700 dark:text-primary-400 font-bold text-lg">CS</span>
                </div>
                <div>
                  <h4 class="heading-card">Charles Schwab</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ store.schwabConnection ? 'Already connected' : schwabConnecting ? 'Connecting...' : 'Sign in with Schwab to connect' }}
                  </p>
                </div>
              </div>
            </div>

            <button type="button" class="rounded-lg border-2 border-dashed border-gray-300 p-6 text-left transition-colors hover:border-primary-500 dark:border-gray-600 dark:hover:border-primary-400" @click="reconnecting_oanda = null; show_oanda_modal = true">
              <span class="flex items-center gap-4">
                <span class="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-primary-100 text-lg font-bold text-primary-700 dark:bg-primary-900/30 dark:text-primary-400">OA</span>
                <span><span class="block font-medium text-gray-900 dark:text-white">OANDA</span><span class="block text-sm text-gray-500 dark:text-gray-400">Connect a practice or live v20 account</span></span>
              </span>
            </button>

            <!-- Trading 212 Card -->
            <div
              class="rounded-lg border-2 p-6 transition-colors"
              :class="canAddTrading212 ? 'cursor-pointer border-dashed border-gray-300 hover:border-primary-500 dark:border-gray-600 dark:hover:border-primary-400' : 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-50 dark:border-gray-700 dark:bg-gray-800'"
              @click="canAddTrading212 && openTrading212Modal()"
            >
              <div class="flex items-center space-x-4">
                <div class="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-lg bg-primary-100 dark:bg-primary-900/30">
                  <span class="text-lg font-bold text-primary-700 dark:text-primary-400">T2</span>
                </div>
                <div>
                  <h4 class="heading-card">Trading 212</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ store.trading212Connections.length > 0 ? 'Add another environment' : 'Connect with an API key' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Key-based brokers and exchanges: one card per provider the server enables -->
            <button
              v-for="provider in store.credentialProviders"
              :key="provider.brokerType"
              type="button"
              :data-tour="`broker-card-${provider.brokerType}`"
              class="rounded-lg border-2 border-dashed border-gray-300 p-6 text-left transition-colors hover:border-primary-500 dark:border-gray-600 dark:hover:border-primary-400"
              @click="openCredentialModal(provider)"
            >
              <span class="flex items-center gap-4">
                <span class="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-primary-100 text-lg font-bold text-primary-700 dark:bg-primary-900/30 dark:text-primary-400">{{ provider.abbrev || provider.displayName.slice(0, 2).toUpperCase() }}</span>
                <span>
                  <span class="block font-medium text-gray-900 dark:text-white">{{ provider.displayName }}</span>
                  <span class="block text-sm text-gray-500 dark:text-gray-400">{{ provider.tagline || 'Connect with an API key' }}</span>
                </span>
              </span>
            </button>

            <!-- TradeStation Card: hidden until this server has TradeStation OAuth credentials -->
            <div
              v-if="store.providers?.tradestation?.configured === true"
              class="p-6 border-2 rounded-lg transition-colors"
              :class="brokerCardClass('tradestation')"
              @click="canConnectBroker('tradestation') && requestOAuthConnect('tradestation')"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-green-100 dark:bg-green-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="brokerConnecting.tradestation" class="spinner spinner-sm"></div>
                  <span v-else class="text-green-700 dark:text-green-400 font-bold text-lg">TS</span>
                </div>
                <div>
                  <h4 class="heading-card">TradeStation</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ brokerConnection('tradestation') ? 'Already connected' : brokerConnecting.tradestation ? 'Connecting...' : 'Sign in with TradeStation to connect' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Tradovate Card: one connection per Tradovate login, so more can be added -->
            <div
              v-if="tradovateAvailable"
              class="p-6 border-2 rounded-lg transition-colors"
              :class="brokerConnecting.tradovate ? 'border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 opacity-50 cursor-not-allowed' : 'border-dashed border-gray-300 dark:border-gray-600 hover:border-primary-500 dark:hover:border-primary-400 cursor-pointer'"
              @click="!brokerConnecting.tradovate && requestOAuthConnect('tradovate')"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-primary-100 dark:bg-primary-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="brokerConnecting.tradovate" class="spinner spinner-sm"></div>
                  <span v-else class="text-primary-700 dark:text-primary-400 font-bold text-lg">TV</span>
                </div>
                <div>
                  <h4 class="heading-card">Tradovate</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ brokerConnecting.tradovate ? 'Connecting...' : brokerConnection('tradovate') ? 'Connect another login' : 'Sign in with Tradovate to connect (futures & prop firms)' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Alpaca Live Card: hidden until this server has Alpaca OAuth credentials -->
            <div
              v-if="store.providers?.alpaca?.configured === true"
              class="p-6 border-2 rounded-lg transition-colors"
              :class="brokerCardClass('alpaca', 'live')"
              @click="canConnectBroker('alpaca', 'live') && handleBrokerOAuthConnect('alpaca', { environment: 'live' })"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-primary-100 dark:bg-primary-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="brokerConnecting.alpacaLive" class="spinner spinner-sm"></div>
                  <span v-else class="text-primary-700 dark:text-primary-400 font-bold text-lg">AL</span>
                </div>
                <div>
                  <h4 class="heading-card">Alpaca Live</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ brokerConnection('alpaca', 'live') ? 'Already connected' : brokerConnecting.alpacaLive ? 'Connecting...' : 'Sign in with Alpaca to connect' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Alpaca Paper Card: hidden until this server has Alpaca OAuth credentials -->
            <div
              v-if="store.providers?.alpaca?.configured === true"
              class="p-6 border-2 rounded-lg transition-colors"
              :class="brokerCardClass('alpaca', 'paper')"
              @click="canConnectBroker('alpaca', 'paper') && handleBrokerOAuthConnect('alpaca', { environment: 'paper' })"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-primary-100 dark:bg-primary-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="brokerConnecting.alpacaPaper" class="spinner spinner-sm"></div>
                  <span v-else class="text-primary-700 dark:text-primary-400 font-bold text-lg">AP</span>
                </div>
                <div>
                  <h4 class="heading-card">Alpaca Paper</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ brokerConnection('alpaca', 'paper') ? 'Already connected' : brokerConnecting.alpacaPaper ? 'Connecting...' : 'Sign in with Alpaca to connect' }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Webull Card -->
            <div
              class="p-6 border-2 rounded-lg transition-colors"
              :class="brokerCardClass('webull')"
              @click="canConnectBroker('webull') && requestOAuthConnect('webull')"
            >
              <div class="flex items-center space-x-4">
                <div class="flex-shrink-0 w-12 h-12 bg-primary-100 dark:bg-primary-900/30 rounded-lg flex items-center justify-center">
                  <div v-if="brokerConnecting.webull" class="spinner spinner-sm"></div>
                  <span v-else class="text-primary-700 dark:text-primary-400 font-bold text-lg">WB</span>
                </div>
                <div>
                  <h4 class="heading-card">Webull</h4>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ brokerConnection('webull') ? 'Already connected' : brokerConnecting.webull ? 'Connecting...' : 'Sign in with Webull to connect' }}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <!-- Schwab Note -->
          <div class="callout-warning mt-4">
            <p class="text-xs text-yellow-700 dark:text-yellow-300">
              <strong>Note for former TD Ameritrade users:</strong> The Schwab API only returns trades made natively on Schwab. Historical TD Ameritrade trades are not available via API sync. Use CSV import for complete trade history.
            </p>
          </div>
        </div>
      </div>

      <!-- Pro gate for free users (shown instead of the add-connection card) -->
      <ProUpgradePrompt
        v-else-if="showUpgradeGate"
        variant="card"
        description="Broker sync is a Pro feature. Connect Interactive Brokers, Schwab, Trading 212, TradeStation, Alpaca, Tradovate, OANDA, or Webull to import your trades automatically. Free accounts can still import via CSV (up to 100 trades per import)."
      />

      <!-- The file alternative stays one quiet line so the broker list leads.
           Per-broker export instructions live on the Import page. -->
      <p class="text-sm text-gray-600 dark:text-gray-400" data-testid="broker-sync-file-fallback">
        Prefer a file?
        <router-link to="/import" class="font-medium text-primary-700 hover:text-primary-500 dark:text-primary-400" @click="track('broker_csv_fallback')">Import a CSV</router-link>
      </p>

      <div class="card" v-if="excludedTrades.length">
        <div class="card-body">
          <h3 class="heading-card">Trades excluded from broker sync</h3>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-300">Deleted trades stay excluded from future syncs. Restore eligibility to import one again on the next sync.</p>
          <div class="-mx-1 mt-4 max-h-64 overflow-auto px-1 divide-y divide-gray-200 dark:divide-gray-700">
            <div v-for="entry in excludedTrades" :key="entry.id" class="flex items-center justify-between gap-3 py-2 text-sm">
              <span class="text-gray-800 dark:text-gray-200"><template v-if="entry.broker_type">{{ formatExclusionBroker(entry.broker_type) }} · </template>{{ entry.symbol }} · {{ entry.side }}<template v-if="entry.account_identifier"> · {{ entry.account_identifier }}</template> · {{ formatDate(entry.entry_time) }}</span>
              <button type="button" class="btn-link"
                :disabled="restoringExclusion === entry.id" @click="restoreExclusion(entry.id)">
                {{ restoringExclusion === entry.id ? 'Restoring…' : 'Allow future import' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Sync History -->
      <div class="card">
        <div class="card-body">
          <div class="flex items-center justify-between mb-6">
            <div><h3 class="heading-card">Sync History</h3><p class="mt-1 text-sm text-gray-500 dark:text-gray-400">Automatic IBKR confirmation checks are grouped by day. Failed syncs and entries needing review stay separate.</p></div>
            <button
              @click="refreshLogs"
              :disabled="history_loading"
              class="btn-link"
            >
              Refresh
            </button>
          </div>

          <div v-if="store.syncLogs.length === 0" class="text-center py-8 text-gray-500 dark:text-gray-400">
            No sync history yet. Connect a broker and sync to see history here.
          </div>

          <div v-else class="overflow-x-auto">
            <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead class="table-head">
                <tr>
                  <th class="text-left table-th px-4 py-2">Broker</th>
                  <th class="text-left table-th px-4 py-2">Type</th>
                  <th class="text-left table-th px-4 py-2">Status</th>
                  <th class="text-left table-th px-4 py-2">Imported</th>
                  <th class="text-left table-th px-4 py-2">Duplicates</th>
                  <th class="text-left table-th px-4 py-2">Review</th>
                  <th class="text-left table-th px-4 py-2">Date</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                <template v-for="log in store.syncLogs" :key="log.id">
                  <tr>
                    <td class="whitespace-nowrap px-4 py-3">
                      <span class="font-medium text-gray-900 dark:text-white uppercase">{{ log.brokerType }}</span>
                      <span v-if="log.account_label" class="block text-xs text-gray-500 dark:text-gray-400">{{ log.account_label }}</span>
                      <button v-if="log.daily_summary" type="button" class="btn-link block mt-1 text-xs" :aria-expanded="expanded_history.has(log.id)" :aria-controls="`checks-${log.id}`" @click="toggleHistoryDay(log.id)">{{ expanded_history.has(log.id) ? 'Hide checks' : 'Show checks' }}</button>
                    </td>
                    <td class="whitespace-nowrap text-gray-500 dark:text-gray-400 capitalize px-4 py-3">
                      {{ log.daily_summary ? 'Daily summary' : log.syncType === 'ibkr_confirmation' ? 'Scheduled' : log.syncType }}
                      <span v-if="log.daily_summary" class="block text-xs">{{ log.sync_count }} checks<span v-if="log.warning_count"> · {{ log.warning_count }} with warnings</span></span>
                      <span v-if="log.syncDetails?.report_type" class="block text-xs">{{ log.syncDetails.report_type === 'trade_confirmation' ? 'Trade Confirmation' : 'Activity' }}</span>
                    </td>
                    <td class="whitespace-nowrap px-4 py-3">
                      <span
                        class="badge"
                        :class="getStatusClass(log)"
                      >
                        {{ getStatusLabel(log) }}
                      </span>
                      <p v-if="log.errorMessage" class="mt-2 max-w-xs whitespace-normal text-xs text-gray-600 dark:text-gray-300">{{ log.errorMessage }}</p>
                      <details
                        v-if="warningsFromSyncLog(log).length > 0"
                        class="mt-2 max-w-xs text-xs text-yellow-800 dark:text-yellow-300"
                      >
                        <summary class="cursor-pointer font-medium focus:outline-none focus:ring-2 focus:ring-primary-500 rounded">
                          View {{ warningsFromSyncLog(log).length }} warning{{ warningsFromSyncLog(log).length === 1 ? '' : 's' }}
                        </summary>
                        <ul class="mt-2 space-y-1 list-disc pl-4 whitespace-normal">
                          <li v-for="(warning, warningIndex) in warningsFromSyncLog(log)" :key="warningIndex">
                            {{ warning }}
                          </li>
                        </ul>
                      </details>
                    </td>
                    <td class="whitespace-nowrap text-gray-900 dark:text-white px-4 py-3">
                      {{ log.tradesImported || 0 }}
                      <span v-if="log.syncDetails?.updated_count" class="block text-xs text-gray-500 dark:text-gray-400">{{ log.syncDetails.updated_count }} updated</span>
                      <span v-if="log.syncDetails?.pending_reconciliation_count" class="block text-xs text-gray-500 dark:text-gray-400">{{ log.syncDetails.pending_reconciliation_count }} awaiting Activity reconciliation</span>
                      <span v-if="log.syncDetails?.excluded_trade_count" class="block text-xs text-gray-500 dark:text-gray-400">
                        {{ log.syncDetails.excluded_trade_count }} excluded by you
                      </span>
                    </td>
                    <td class="whitespace-nowrap text-gray-500 dark:text-gray-400 px-4 py-3">
                      {{ log.duplicatesDetected || 0 }}
                    </td>
                    <td class="whitespace-nowrap px-4 py-3">
                      <button
                        v-if="manualReviewItemsFromSyncLog(log).length > 0"
                        type="button"
                        class="text-sm font-medium text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300"
                        @click="openManualReviewFromSyncLog(log, true)"
                      >
                        Review {{ manualReviewItemsFromSyncLog(log).length }}
                      </button>
                      <span v-else class="text-sm text-gray-500 dark:text-gray-400">-</span>
                    </td>
                    <td class="whitespace-nowrap text-gray-500 dark:text-gray-400 px-4 py-3">
                      <template v-if="log.daily_summary">{{ log.local_date }}</template><template v-else>{{ formatDate(log.startedAt) }}</template>
                    </td>
                  </tr>
                  <tr v-if="log.daily_summary && expanded_history.has(log.id)" :id="`checks-${log.id}`"><td colspan="7" class="px-4 py-3 bg-gray-50 dark:bg-gray-900/30"><ConfirmationSyncDay :group="log" /></td></tr>
                </template>
              </tbody>
            </table>
            <div v-if="store.history_has_more" class="flex justify-center pb-1 pt-4"><button type="button" class="btn-secondary btn-sm" :disabled="history_loading" @click="fetchHistoryLogs(true)">{{ history_loading ? 'Loading…' : 'Load older history' }}</button></div>
          </div>
        </div>
      </div>
    </div>

    <!-- IBKR Connection Modal -->
    <IBKRConnectionModal
      v-if="showIBKRModal"
      :reconnecting="reconnectingIbkr"
      @close="closeIBKRModal"
      @save="handleIBKRSave"
      :loading="store.loading"
      :error="store.error"
    />

    <Trading212ConnectionModal
      v-if="showTrading212Modal"
      :loading="store.loading"
      :error="store.error"
      :existing-environments="trading212Environments"
      @close="closeTrading212Modal"
      @save="handleTrading212Save"
    />

    <CredentialBrokerConnectionModal
      v-if="credentialProvider"
      :provider="credentialProvider"
      :reconnecting="reconnectingCredential"
      :loading="store.loading"
      :error="store.error || ''"
      @close="closeCredentialModal"
      @save="handleCredentialSave"
    />

    <OandaConnectionModal v-if="show_oanda_modal" :reconnecting="reconnecting_oanda" @close="show_oanda_modal = false" @connected="handle_oanda_connected" />

    <!-- Settings Modal -->
    <ConnectionSettingsModal
      v-if="showSettingsModal"
      :connection="selectedConnection"
      :schwab-accounts="schwabAccounts"
      :accounts-loading="schwabAccountsLoading"
      :accounts-error="schwabAccountsError"
      @close="showSettingsModal = false"
      @save="handleSettingsSave"
      @refresh-accounts="refreshSchwabAccounts"
      :loading="store.loading"
    />

    <ManualTradeReviewModal
      v-if="showManualReviewModal"
      :is-open="showManualReviewModal"
      :items="manualReviewItems"
      :loading="manualReviewLoading"
      :error="manualReviewError"
      @close="showManualReviewModal = false"
      @submit="handleManualReviewSubmit"
    />

    <!-- Sign-in explainer shown before leaving for a broker's OAuth page from
         a broker card. Alpaca has its own required disclosure below instead,
         and Reconnect goes straight to the broker the user already linked.
         The copy does not say "read-only": Schwab and Webull grants are not
         read-only scopes, even though TradeTally only reads. -->
    <BaseModal
      v-model="showOAuthConfirm"
      :title="`Connect ${oauthConfirm?.label || ''}`"
      size="md"
      @close="cancelOAuthConfirm"
    >
      <p class="text-sm text-gray-600 dark:text-gray-300" data-testid="oauth-confirm-text">
        You'll sign in on {{ oauthConfirm?.label }}'s site, approve access for TradeTally, and come back here.
        TradeTally only reads your accounts and trades, and never sees your password.
      </p>

      <template #footer>
        <button type="button" class="btn-secondary" data-testid="oauth-confirm-cancel" @click="cancelOAuthConfirm">
          Cancel
        </button>
        <button type="button" class="btn-primary" data-testid="oauth-confirm-continue" @click="confirmOAuthConnect">
          Continue to {{ oauthConfirm?.label }}
        </button>
      </template>
    </BaseModal>

    <!-- Alpaca requires this disclosure to be shown before the user is sent
         to Alpaca to authorize the connection. The title and both
         paragraphs are Alpaca's required authorization disclosure; do not
         reword them or add to them. Alpaca's own consent page repeats the
         text with Deny / Allow, which is where access is granted, so the
         buttons here only cancel or continue. -->
    <BaseModal
      v-model="showAlpacaDisclosure"
      title="Authorize TradeTally"
      size="lg"
      @close="cancelAlpacaDisclosure"
    >
      <div class="space-y-4 text-sm text-gray-600 dark:text-gray-300" data-testid="alpaca-disclosure">
        <p>
          By allowing TradeTally to access your Alpaca account, you are granting TradeTally access to your
          account information and authorization to place transactions at your direction.
        </p>
        <p>
          Alpaca does not warrant or guarantee that TradeTally will work as advertised or expected.
          Before authorizing, <a href="/features" target="_blank" rel="noopener" class="text-primary-700 dark:text-primary-400 underline">learn more about TradeTally</a>.
        </p>
      </div>

      <template #footer>
        <button type="button" class="btn-secondary" data-testid="alpaca-disclosure-cancel" @click="cancelAlpacaDisclosure">
          Cancel
        </button>
        <button type="button" class="btn-primary" data-testid="alpaca-disclosure-continue" @click="confirmAlpacaDisclosure">
          Continue to Alpaca
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useBrokerSyncStore } from '@/stores/brokerSync'
import { useTradesStore } from '@/stores/trades'
import { useNotification } from '@/composables/useNotification'
import { useUserTimezone } from '@/composables/useUserTimezone'
import api from '@/services/api'
import BaseModal from '@/components/common/BaseModal.vue'
import BrokerConnectionCard from '@/components/broker-sync/BrokerConnectionCard.vue'
import IBKRConnectionModal from '@/components/broker-sync/IBKRConnectionModal.vue'
import Trading212ConnectionModal from '@/components/broker-sync/Trading212ConnectionModal.vue'
import OandaConnectionModal from '@/components/broker-sync/OandaConnectionModal.vue'
import CredentialBrokerConnectionModal from '@/components/broker-sync/CredentialBrokerConnectionModal.vue'
import ConnectionSettingsModal from '@/components/broker-sync/ConnectionSettingsModal.vue'
import ConfirmationSyncDay from '@/components/broker-sync/ConfirmationSyncDay.vue'
import IBKRNoticeBanner from '@/components/broker-sync/IBKRNoticeBanner.vue'
import ManualTradeReviewModal from '@/components/import/ManualTradeReviewModal.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'

const { formatDateTime: formatDateTimeTz } = useUserTimezone()

import { useAnalytics } from '@/composables/useAnalytics'
const { track } = useAnalytics()
const store = useBrokerSyncStore()
const tradesStore = useTradesStore()
const excludedTrades = ref([])
const restoringExclusion = ref(null)
const route = useRoute()
const router = useRouter()
const { showConfirmation, showDangerConfirmation } = useNotification()

// Broker sync is a Pro feature. The backend returns the authoritative access
// status (gated only when billing is enabled, i.e. cloud). Until it loads we
// treat access as permissive to avoid flashing the upgrade prompt to Pro users.
const billingEnabled = computed(() => store.access?.billingEnabled === true)
const isPro = computed(() => store.access ? store.access.isPro : true)
const canCreate = computed(() => store.access ? store.access.canCreate : true)
const canSync = computed(() => store.access ? store.access.canSync : true)
const inGracePeriod = computed(() => store.access?.inGracePeriod === true)

// Show the Pro gate only for free users on a billing-enabled (cloud) instance.
const showUpgradeGate = computed(() => billingEnabled.value && !isPro.value)
// Grandfathered free users still syncing during the grace window.
const showGraceBanner = computed(() => showUpgradeGate.value && inGracePeriod.value && store.hasConnections)
// Grace window has ended for a free user who still has connections.
const showSyncPausedBanner = computed(() => showUpgradeGate.value && !canSync.value && store.hasConnections)

const graceEndsAtFormatted = computed(() => {
  if (!store.access?.graceEndsAt) return ''
  return new Date(store.access.graceEndsAt).toLocaleDateString(undefined, {
    year: 'numeric', month: 'long', day: 'numeric'
  })
})

const pricingLink = computed(() => `/pricing?redirect=${encodeURIComponent(route.fullPath)}`)

const showIBKRModal = ref(false)
const reconnectingIbkr = ref(null)
const showTrading212Modal = ref(false)
const show_oanda_modal = ref(false)
const reconnecting_oanda = ref(null)
const initial_loading = ref(true)
const expanded_history = ref(new Set())
const history_loading = ref(false)
const showSettingsModal = ref(false)
const selectedConnection = ref(null)
const schwabAccounts = ref([])
const schwabAccountsLoading = ref(false)
const schwabAccountsError = ref('')
const successMessage = ref('')
const showManualReviewModal = ref(false)
const manualReviewItems = ref([])
const manualReviewLoading = ref(false)
const manualReviewError = ref('')
const reviewedSyncLogIds = ref(new Set())
const schwabConnecting = ref(false)
const brokerConnecting = ref({
  tradestation: false,
  tradovate: false,
  alpacaLive: false,
  alpacaPaper: false,
  webull: false
})
const SCHWAB_PENDING_STORAGE_KEY = 'broker_sync_schwab_pending'
const BROKER_PENDING_STORAGE_KEY = 'broker_sync_pending'

const tradovateAvailable = computed(() => Boolean(store.providers?.tradovate?.configured))
function reset_oauth_connecting_state() {
  schwabConnecting.value = false
  Object.keys(brokerConnecting.value).forEach(key => {
    brokerConnecting.value[key] = false
  })
  // Clear markers left by older versions after an abandoned authorization.
  window.sessionStorage.removeItem(SCHWAB_PENDING_STORAGE_KEY)
  window.sessionStorage.removeItem(BROKER_PENDING_STORAGE_KEY)
}

function handle_oauth_page_show(event) {
  if (event.persisted) reset_oauth_connecting_state()
}

const trading212Environments = computed(() =>
  store.trading212Connections.map(connection => connection.brokerEnvironment || 'live')
)
const canAddTrading212 = computed(() => trading212Environments.value.length < 2)

function brokerConnection(broker, environment = null) {
  return store.connections.find(connection =>
    connection.brokerType === broker &&
    (!environment || (connection.brokerEnvironment || 'live') === environment)
  )
}

function pendingKeyFor(broker, options = {}) {
  if (broker === 'alpaca') {
    return options.environment === 'paper' ? 'alpacaPaper' : 'alpacaLive'
  }
  return broker
}

function canConnectBroker(broker, environment = null) {
  const key = pendingKeyFor(broker, { environment })
  return !brokerConnection(broker, environment) && !brokerConnecting.value[key]
}

function brokerCardClass(broker, environment = null) {
  return canConnectBroker(broker, environment)
    ? 'border-dashed border-gray-300 dark:border-gray-600 hover:border-primary-500 dark:hover:border-primary-400 cursor-pointer'
    : 'border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 opacity-50 cursor-not-allowed'
}

function scheduleSuccessMessage(message) {
  successMessage.value = message
  setTimeout(() => { successMessage.value = '' }, 5000)
}

function parseSyncDetails(details) {
  if (!details) return {}
  if (typeof details === 'string') {
    try {
      return JSON.parse(details)
    } catch (_) {
      return {}
    }
  }
  return details
}

function manualReviewItemsFromSyncLog(log) {
  const syncDetails = parseSyncDetails(log?.syncDetails || log?.sync_details)
  const items = syncDetails.manual_review_items || syncDetails.manualReviewItems || []
  return Array.isArray(items) ? items : []
}

function warningsFromSyncLog(log) {
  const syncDetails = parseSyncDetails(log?.syncDetails || log?.sync_details)
  const warnings = syncDetails.warnings || []
  return Array.isArray(warnings) ? warnings.filter(Boolean).map(warning => String(warning)) : []
}

function syncCompletedWithWarnings(log) {
  if (log?.status !== 'completed') return false
  const syncDetails = parseSyncDetails(log?.syncDetails || log?.sync_details)
  return syncDetails.outcome === 'warning' || warningsFromSyncLog(log).length > 0
}

function openManualReviewFromSyncLog(log, force = false) {
  if (!log || (!force && reviewedSyncLogIds.value.has(log.id))) return

  const items = manualReviewItemsFromSyncLog(log)
  if (items.length === 0) return

  reviewedSyncLogIds.value = new Set([...reviewedSyncLogIds.value, log.id])
  manualReviewItems.value = items
  manualReviewError.value = ''
  showManualReviewModal.value = true
}

async function consumeOAuthCallbackState(query) {
  const supportedSuccess = ['schwab', 'tradestation', 'alpaca', 'webull', 'tradovate']
  const hasCallbackState = supportedSuccess.includes(query.success) || Boolean(query.error)

  if (!hasCallbackState) {
    reset_oauth_connecting_state()
    return
  }

  reset_oauth_connecting_state()

  await Promise.all([
    store.fetchConnections(),
    fetchHistoryLogs()
  ])

  if (query.success === 'schwab') {
    scheduleSuccessMessage('Schwab account connected successfully. Ready to sync trades.')
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('notifications-updated', {
        detail: { unreadDelta: 0 }
      }))
    }
  } else if (query.success === 'tradestation') {
    scheduleSuccessMessage('TradeStation account connected successfully. Ready to sync trades.')
  } else if (query.success === 'alpaca') {
    scheduleSuccessMessage('Alpaca account connected successfully. Ready to sync trades.')
  } else if (query.success === 'webull') {
    scheduleSuccessMessage('Webull account connected successfully. Ready to sync trades.')
  } else if (query.success === 'tradovate') {
    scheduleSuccessMessage('Tradovate connected successfully. Ready to sync trades.')
  }

  if (query.error === 'pro_required') {
    store.error = 'Broker sync is a Pro feature. Upgrade to Pro to connect your brokerage.'
  } else if (query.error) {
    const detail = typeof query.details === 'string' ? decodeURIComponent(query.details) : ''
    store.error = detail
      ? `Connection failed: ${detail}`
      : `Connection failed: ${query.error}`
  }

  await router.replace({ query: {} })
}

onMounted(async () => {
  reset_oauth_connecting_state()
  window.addEventListener('pageshow', handle_oauth_page_show)
  try {
    await Promise.all([
      store.fetchConnections(),
      fetchHistoryLogs(),
      fetchExcludedTrades(),
      store.fetchProviders()
    ])
    await consumeOAuthCallbackState(route.query)
  } finally { initial_loading.value = false }
})

onUnmounted(() => {
  window.removeEventListener('pageshow', handle_oauth_page_show)
})

// Watch for route changes (OAuth callback)
watch(() => route.query, async (newQuery) => {
  await consumeOAuthCallbackState(newQuery)
})

function openIBKRModal() {
  store.clearError()
  reconnectingIbkr.value = null
  showIBKRModal.value = true
}

function closeIBKRModal() {
  store.clearError()
  showIBKRModal.value = false
  reconnectingIbkr.value = null
}

function openTrading212Modal() {
  if (trading212Environments.value.length >= 2) {
    store.error = 'Both Trading 212 live and demo environments are already connected.'
    return
  }
  store.clearError()
  showTrading212Modal.value = true
}

const credentialProvider = ref(null)

const reconnectingCredential = ref(null)

function openCredentialModal(provider, connection = null) {
  reconnectingCredential.value = connection
  store.clearError()
  credentialProvider.value = provider
}

function closeCredentialModal() {
  reconnectingCredential.value = null
  store.clearError()
  credentialProvider.value = null
}

async function handleCredentialSave(connection) {
  const provider = credentialProvider.value
  if (!provider) return
  try {
    await store.addCredentialConnection(provider.brokerType, connection)
    closeCredentialModal()
    scheduleSuccessMessage(`${provider.displayName} connected. Select Sync Now to import trades.`)
  } catch (error) {
    // Error is handled by store
  }
}

function closeTrading212Modal() {
  store.clearError()
  showTrading212Modal.value = false
}

function openSettingsModal(connection) {
  selectedConnection.value = connection
  schwabAccounts.value = connection.schwab_accounts || []
  schwabAccountsError.value = ''
  showSettingsModal.value = true

  if (connection.brokerType === 'schwab') {
    refreshSchwabAccounts()
  }
}

async function refreshSchwabAccounts() {
  if (!selectedConnection.value || selectedConnection.value.brokerType !== 'schwab') return

  schwabAccountsLoading.value = true
  schwabAccountsError.value = ''
  try {
    const result = await store.fetchConnectionAccounts(selectedConnection.value.id)
    schwabAccounts.value = result.accounts || []
  } catch (error) {
    schwabAccountsError.value = error.response?.data?.error || 'Unable to load Schwab accounts'
  } finally {
    schwabAccountsLoading.value = false
  }
}

async function handleIBKRSave(credentials) {
  const wasReconnect = Boolean(reconnectingIbkr.value)
  try {
    // Same query ID upserts the existing row with the new token and clears
    // the expired state, so a reconnect is just a re-submit of credentials.
    await store.addIBKRConnection(credentials)
    showIBKRModal.value = false
    reconnectingIbkr.value = null
    scheduleSuccessMessage(wasReconnect
      ? 'IBKR connection updated. Automatic sync will resume on the next schedule.'
      : 'IBKR connection added successfully!')
  } catch (error) {
    // Error is handled by store
  }
}

async function handle_oanda_connected() {
  show_oanda_modal.value = false
  await Promise.all([store.fetchConnections(), fetchHistoryLogs()])
  scheduleSuccessMessage('OANDA account connected. Select Sync Now to import trades.')
}

async function handleTrading212Save(connection) {
  try {
    await store.addTrading212Connection(connection)
    showTrading212Modal.value = false
    scheduleSuccessMessage('Trading 212 connection added successfully. Ready to sync trades.')
  } catch (error) {
    // Error is handled by store
  }
}

async function handleSchwabConnect() {
  try {
    schwabConnecting.value = true
    const authUrl = await store.initSchwabOAuth()
    // Redirect to Schwab OAuth
    window.location.href = authUrl
  } catch (error) {
    schwabConnecting.value = false
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(SCHWAB_PENDING_STORAGE_KEY)
    }
    // Error is handled by store
  }
}

const OAUTH_RECONNECT_BROKERS = ['tradestation', 'tradovate', 'alpaca', 'webull']

async function handleReconnect(connection) {
  if (connection.brokerType === 'tradezero') {
    const provider = store.credentialProviders.find(item => item.brokerType === connection.brokerType)
    if (provider) openCredentialModal(provider, connection)
    else store.error = 'TradeZero is unavailable. Check your server configuration.'
    return
  }
  if (connection.brokerType === 'oanda') {
    reconnecting_oanda.value = connection
    show_oanda_modal.value = true
    return
  }
  if (connection.brokerType === 'ibkr') {
    // Flex tokens are user-managed: reconnecting means pasting a fresh token
    // for the same query ID, not an OAuth round trip.
    store.clearError()
    reconnectingIbkr.value = connection
    showIBKRModal.value = true
    return
  }
  if (connection.brokerType === 'schwab') {
    await handleSchwabConnect()
    return
  }
  if (OAUTH_RECONNECT_BROKERS.includes(connection.brokerType)) {
    // Re-running the broker's OAuth flow refreshes the existing connection
    // (the backend upserts on the same broker login/environment).
    const options = connection.brokerType === 'alpaca'
      ? { environment: connection.brokerEnvironment === 'paper' ? 'paper' : 'live' }
      : {}
    await handleBrokerOAuthConnect(connection.brokerType, options)
  }
}

// New connections from a broker card stop at a short explainer before the
// browser leaves for the broker's sign-in page. Cancel never contacts the
// server or marks the card as connecting.
const OAUTH_BROKER_LABELS = {
  schwab: 'Schwab',
  tradestation: 'TradeStation',
  tradovate: 'Tradovate',
  webull: 'Webull'
}
const oauthConfirm = ref(null)
const showOAuthConfirm = computed({
  get: () => oauthConfirm.value !== null,
  set: (open) => { if (!open) oauthConfirm.value = null }
})

function requestOAuthConnect(broker) {
  oauthConfirm.value = { broker, label: OAUTH_BROKER_LABELS[broker] || broker }
  track('broker_oauth_confirm', { broker, action: 'shown' })
}

function cancelOAuthConfirm() {
  if (oauthConfirm.value) {
    track('broker_oauth_confirm', { broker: oauthConfirm.value.broker, action: 'cancel' })
  }
  oauthConfirm.value = null
}

async function confirmOAuthConnect() {
  const broker = oauthConfirm.value?.broker
  oauthConfirm.value = null
  if (!broker) return
  track('broker_oauth_confirm', { broker, action: 'continue' })
  if (broker === 'schwab') {
    await handleSchwabConnect()
  } else {
    await startBrokerOAuth(broker)
  }
}

// Alpaca connections (new and reconnect) stop at a disclosure first; see the
// modal in the template. Reconnect sends every other broker straight to its
// login.
const showAlpacaDisclosure = ref(false)
let pendingAlpacaOptions = null

async function handleBrokerOAuthConnect(broker, options = {}) {
  if (broker === 'alpaca') {
    pendingAlpacaOptions = options
    showAlpacaDisclosure.value = true
    return
  }
  await startBrokerOAuth(broker, options)
}

function cancelAlpacaDisclosure() {
  showAlpacaDisclosure.value = false
  pendingAlpacaOptions = null
}

async function confirmAlpacaDisclosure() {
  const options = pendingAlpacaOptions || {}
  cancelAlpacaDisclosure()
  await startBrokerOAuth('alpaca', options)
}

async function startBrokerOAuth(broker, options = {}) {
  const key = pendingKeyFor(broker, options)
  try {
    brokerConnecting.value[key] = true
    const authUrl = await store.initBrokerOAuth(broker, options)
    window.location.href = authUrl
  } catch (error) {
    brokerConnecting.value[key] = false
    if (typeof window !== 'undefined') {
      window.sessionStorage.removeItem(BROKER_PENDING_STORAGE_KEY)
    }
  }
}

async function handleSync(connection, report_type) {
  // Broker sync is a Pro feature; once the grace window ends, free users can't sync.
  if (!canSync.value) {
    store.error = 'Broker sync is a Pro feature. Upgrade to Pro to resume syncing, or use CSV import.'
    return
  }
  try {
    await store.triggerSync(connection.id, report_type ? { report_type } : {})
    scheduleSuccessMessage('Sync started. Check the history below for results.')

    // Poll for updates until sync completes
    const pollInterval = 3000
    const maxAttempts = 200 // 10 minutes max for rate-limited broker history imports
    let attempts = 0

    const poll = async () => {
      attempts++
      await Promise.all([
        store.fetchConnections(),
        fetchHistoryLogs()
      ])

      const inProgressStatuses = ['started', 'fetching', 'parsing', 'importing']
      const hasActiveSyncs = store.syncLogs.some(log =>
        log.connectionId === connection.id && inProgressStatuses.includes(log.status)
      )

      if (hasActiveSyncs && attempts < maxAttempts) {
        setTimeout(poll, pollInterval)
      } else {
        const latestCompletedLog = store.syncLogs.find(log =>
          log.connectionId === connection.id && log.status === 'completed'
        )
        openManualReviewFromSyncLog(latestCompletedLog)

        // Sync finished - refresh trades data to update P&L and counts
        await Promise.all([
          tradesStore.fetchTrades(),
          tradesStore.fetchAnalytics(),
          fetchExcludedTrades()
        ])
      }
    }

    setTimeout(poll, pollInterval)
  } catch (error) {
    // Error is handled by store
  }
}

async function handleManualReviewSubmit(decisions) {
  manualReviewLoading.value = true
  manualReviewError.value = ''

  try {
    const result = await store.submitManualReviewDecisions(decisions)

    if (result.failed > 0) {
      manualReviewError.value = `Saved ${result.imported || 0} trade(s), but ${result.failed} decision(s) failed.`
      return
    }

    showManualReviewModal.value = false
    manualReviewItems.value = []

    if ((result.imported || 0) > 0) {
      await Promise.all([
        tradesStore.fetchTrades(),
        tradesStore.fetchAnalytics()
      ])
    }

    const duplicateText = result.duplicates > 0 ? `, ${result.duplicates} duplicate(s) skipped` : ''
    scheduleSuccessMessage(`Manual review saved: ${result.imported || 0} imported, ${result.ignored || 0} ignored${duplicateText}.`)
  } catch (error) {
    manualReviewError.value = store.error || error.response?.data?.error || 'Failed to save review decisions'
  } finally {
    manualReviewLoading.value = false
  }
}

async function handleTest(connection) {
  try {
    const result = await store.testConnection(connection.id)
    if (result.success) {
      successMessage.value = 'Connection test successful!'
    } else {
      store.error = result.message || 'Connection test failed'
    }
    setTimeout(() => { successMessage.value = '' }, 5000)
  } catch (error) {
    // Error is handled by store
  }
}

async function handleSettingsSave(updates) {
  try {
    await store.updateConnection(selectedConnection.value.id, updates)
    showSettingsModal.value = false
    successMessage.value = 'Settings updated successfully!'
    setTimeout(() => { successMessage.value = '' }, 5000)
  } catch (error) {
    // Error is handled by store
  }
}

async function handleDelete(connection) {
  const brokerName = connection.brokerType.toUpperCase()

  showConfirmation(
    `Disconnect ${brokerName}?`,
    'This will remove the broker connection. Your imported trades will not be deleted.',
    async () => {
      try {
        await store.deleteConnection(connection.id)
        successMessage.value = 'Connection removed successfully!'
        setTimeout(() => { successMessage.value = '' }, 5000)
      } catch (error) {
        // Error is handled by store
      }
    }
  )
}

async function handleDeleteTrades(connection) {
  const brokerName = connection.brokerType.toUpperCase()

  showDangerConfirmation(
    `Delete All ${brokerName} Trades?`,
    `This will permanently delete ALL trades that were imported via broker sync from ${brokerName}. This action cannot be undone.`,
    async () => {
      try {
        const result = await store.deleteBrokerTrades(connection.id)
        successMessage.value = result.message || `Deleted trades from ${brokerName}`
        setTimeout(() => { successMessage.value = '' }, 5000)

        // Refresh trades data to update P&L and counts
        console.log('[BROKER-SYNC] Refreshing trades store after delete...')
        await Promise.all([
          tradesStore.fetchTrades(),
          tradesStore.fetchAnalytics(),
          fetchExcludedTrades()
        ])
        console.log('[BROKER-SYNC] Trades store refreshed. Total P&L:', tradesStore.totalPnL, 'Total trades:', tradesStore.totalTrades)
      } catch (error) {
        console.error('[BROKER-SYNC] Error refreshing trades:', error)
        // Error is handled by store
      }
    },
    { confirmText: 'Delete All Trades' }
  )
}

function toggleHistoryDay(id) {
  const next = new Set(expanded_history.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded_history.value = next
}

async function fetchHistoryLogs(append = false) {
  history_loading.value = true
  try {
    await store.fetchSyncLogs(null, 20, { group_by: 'day', offset: append ? store.syncLogs.length : 0, append })
  } finally { history_loading.value = false }
}

async function refreshLogs() {
  await fetchHistoryLogs()
}

function formatExclusionBroker(brokerType) {
  const names = { ibkr: 'IBKR', schwab: 'Schwab' }
  return names[brokerType] || brokerType
}

async function fetchExcludedTrades() {
  try {
    const response = await api.get('/broker-sync/excluded-trades')
    excludedTrades.value = response.data?.exclusions || []
  } catch (error) {
    console.error('[BROKER-SYNC] Failed to load exclusions:', error)
  }
}

async function restoreExclusion(id) {
  restoringExclusion.value = id
  try {
    await api.delete(`/broker-sync/excluded-trades/${id}`)
    await fetchExcludedTrades()
  } catch (error) {
    store.error = error?.response?.data?.error || 'Unable to restore trade import eligibility'
  } finally {
    restoringExclusion.value = null
  }
}

function formatDate(date) {
  if (!date) return '-'
  return formatDateTimeTz(date, { includeSeconds: true })
}

function getStatusLabel(log) {
  if (syncCompletedWithWarnings(log)) return 'Completed with warnings'
  return log?.status || 'unknown'
}

function getStatusClass(log) {
  if (syncCompletedWithWarnings(log)) {
    return 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-300'
  }
  switch (log?.status) {
    case 'completed':
      return 'bg-green-100 dark:bg-green-900/30 text-green-800 dark:text-green-300'
    case 'failed':
      return 'bg-red-100 dark:bg-red-900/30 text-red-800 dark:text-red-300'
    case 'started':
    case 'fetching':
    case 'parsing':
    case 'importing':
      return 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-300'
    default:
      return 'bg-gray-100 dark:bg-gray-900/30 text-gray-800 dark:text-gray-300'
  }
}
</script>
