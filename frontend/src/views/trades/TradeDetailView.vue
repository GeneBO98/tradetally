<template>
  <div class="content-wrapper py-8">
    <!-- Back Button -->
    <div class="mb-6">
      <button 
        @click="$router.go(-1)"
        class="btn-ghost btn-sm"
      >
        <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
        </svg>
        <span class="ml-1 text-sm">Back</span>
      </button>
    </div>

    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <div v-else-if="trade" class="space-y-8">
      <!-- Header -->
      <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-center gap-3">
          <StockLogo
            :symbol="trade.symbol"
            size-class="w-11 h-11"
            fallback-text-class="text-sm font-semibold"
          />
          <div class="min-w-0">
            <h1 class="heading-page">
              {{ trade.symbol }} Trade
            </h1>
            <IBKRReconciliationStatus :status="trade.ibkr_reconciliation_status" />
            <p class="mt-1 truncate text-sm text-gray-600 dark:text-gray-400">
              <span v-if="symbolCompanyName">{{ symbolCompanyName }} • </span>{{ formatDate(trade.trade_date) }} • {{ trade.side }}
            </p>
          </div>
        </div>
        <!-- Phones: one row (Analyze, Edit, More); the secondary actions move
             into the More menu so the trade itself stays above the fold.
             From sm up every action is inline. -->
        <div v-if="isOwner" class="grid grid-cols-[1fr_auto_auto] gap-2 sm:flex sm:flex-wrap sm:gap-3 sm:justify-end">
          <button
            @click="toggleAIPanel"
            data-tour="screenshot-trade-analysis"
            class="btn-primary inline-flex items-center justify-center gap-2"
          >
            <SparklesIcon class="h-4 w-4" />
            <span>{{ showAIPanel ? 'Hide Analysis' : 'Analyze Trade' }}</span>
            <span
              v-if="aiAnalysisLocked"
              data-ai-pro-badge
              class="badge bg-white/20"
            >Pro</span>
          </button>
          <div class="hidden sm:contents">
            <button
              v-if="trade.entry_price !== null && trade.entry_price !== undefined"
              @click="showShareCard = true"
              class="btn-secondary inline-flex items-center gap-2"
            >
              <ShareIcon class="h-4 w-4" />
              <span>Share</span>
            </button>
            <router-link
              :to="`/replay/${trade.id}`"
              class="btn-secondary inline-flex items-center gap-2"
              data-tour="trade-replay"
            >
              <PlayIcon class="h-4 w-4" />
              <span>Replay</span>
            </router-link>
            <router-link :to="`/analysis/trade-management?tradeId=${trade.id}`" class="btn-secondary">
              Manage
            </router-link>
            <button
              v-if="allocationEnabled"
              type="button"
              class="btn-secondary inline-flex items-center gap-2"
              @click="showAllocationModal = true"
            >
              <ChartPieIcon class="h-4 w-4" />
              Allocate
            </button>
          </div>
          <router-link :to="{ path: `/trades/${trade.id}/edit`, query: { from: 'trade-detail' } }" class="btn-secondary justify-center">
            Edit
          </router-link>
          <button @click="deleteTrade" class="btn-danger-outline hidden sm:inline-flex justify-center">
            Delete
          </button>
          <div ref="moreActionsRef" class="relative sm:hidden">
            <button
              type="button"
              class="btn-icon-outline"
              aria-label="More actions"
              :aria-expanded="showMoreActions"
              @click="showMoreActions = !showMoreActions"
            >
              <EllipsisHorizontalIcon class="h-5 w-5" />
            </button>
            <template v-if="showMoreActions">
              <div class="dropdown-menu absolute right-0 z-40 mt-1 w-44">
                <button
                  v-if="trade.entry_price !== null && trade.entry_price !== undefined"
                  type="button"
                  class="menu-item"
                  @click="showShareCard = true; showMoreActions = false"
                >Share</button>
                <router-link :to="`/replay/${trade.id}`" class="menu-item">Replay</router-link>
                <router-link :to="`/analysis/trade-management?tradeId=${trade.id}`" class="menu-item">Manage</router-link>
                <button
                  v-if="allocationEnabled"
                  type="button"
                  class="menu-item"
                  @click="showAllocationModal = true; showMoreActions = false"
                >Allocate</button>
                <button
                  type="button"
                  class="menu-item text-red-600 dark:text-red-400"
                  @click="showMoreActions = false; deleteTrade()"
                >Delete</button>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- Shareable trade card generator -->
      <TradeShareCard v-if="trade" v-model="showShareCard" :trade="trade" @made-public="trade.is_public = true" />

      <TradeAllocationModal
        v-if="allocationEnabled"
        :open="showAllocationModal"
        :trade="trade"
        :groups="allocationModalGroups"
        @close="showAllocationModal = false"
        @saved="handleAllocationSaved"
      />

      <div
        v-if="allocationEnabled && tradeAllocations.length > 0"
        class="card"
      >
        <div class="card-body">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 class="heading-sub">Trade allocation</h2>
              <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">A private proportional accounting split. Tags remain unchanged.</p>
            </div>
            <router-link to="/metrics/allocations" class="text-sm font-medium text-primary-700 hover:text-primary-800 dark:text-primary-400">
              View allocation report
            </router-link>
          </div>
          <div class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div
              v-for="allocation in tradeAllocations"
              :key="allocation.allocation_group_id"
              class="rounded-lg border border-gray-200 px-4 py-3 dark:border-gray-700"
            >
              <div class="flex items-center gap-2">
                <span class="h-2.5 w-2.5 rounded-full" :style="{ backgroundColor: allocation.allocation_group_color }"></span>
                <span class="truncate text-sm font-medium text-gray-900 dark:text-white">{{ allocation.allocation_group_name }}</span>
                <span class="ml-auto text-sm text-gray-500 dark:text-gray-400">{{ formatAllocationPercent(allocation.allocation_ratio) }}</span>
              </div>
              <div v-if="trade.pnl !== null && trade.pnl !== undefined" class="mt-2 text-sm font-semibold" :class="pnlClass(Number(trade.pnl))">
                {{ formatTradeCurrency(Number(trade.pnl) * Number(allocation.allocation_ratio)) }} P&amp;L
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Stored AI Analyses -->
      <div v-if="storedAIResponseCount > 0" class="rounded-lg border border-primary-200 bg-primary-50/60 dark:border-primary-900/50 dark:bg-primary-900/10">
        <div class="flex items-center justify-between gap-3 px-4 py-3">
          <button
            @click="storedAIExpanded = !storedAIExpanded"
            class="flex min-w-0 flex-1 items-center justify-between gap-4 text-left"
          >
            <div class="flex min-w-0 items-center gap-3">
              <span class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-primary-700 dark:bg-primary-900/40 dark:text-primary-300">
                <SparklesIcon class="h-4 w-4" />
              </span>
              <div class="min-w-0">
                <div class="text-sm font-semibold text-gray-900 dark:text-white">
                  {{ storedAIResponseCount }} AI response{{ storedAIResponseCount === 1 ? '' : 's' }} stored
                </div>
                <div class="text-xs text-gray-600 dark:text-gray-400">
                  {{ storedAIAnalyses.length }} analysis session{{ storedAIAnalyses.length === 1 ? '' : 's' }} for this trade
                </div>
              </div>
            </div>
            <svg
              class="h-5 w-5 shrink-0 text-gray-500 transition-transform dark:text-gray-400"
              :class="{ 'rotate-180': storedAIExpanded }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <button
            @click="clearStoredAIAnalyses"
            class="btn-secondary inline-flex shrink-0 items-center gap-2 btn-sm"
            :disabled="clearingStoredAIAnalyses"
          >
            <TrashIcon class="h-4 w-4" />
            <span>{{ clearingStoredAIAnalyses ? 'Clearing...' : 'Clear' }}</span>
          </button>
        </div>

        <div v-if="storedAIExpanded" class="border-t border-primary-200 px-4 py-4 dark:border-primary-900/50">
          <div v-if="loadingStoredAIAnalyses" class="text-sm text-gray-500 dark:text-gray-400">
            Loading stored AI responses...
          </div>
          <div v-else class="max-h-[75vh] space-y-5 overflow-y-auto pr-2">
            <div
              v-for="analysis in storedAIAnalyses"
              :key="analysis.id"
              class="rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-900"
            >
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div class="text-sm font-medium text-gray-900 dark:text-white">
                  Analysis from {{ formatDateTime(analysis.created_at) }}
                </div>
                <div class="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                  <span v-if="analysis.position_group"
                    class="badge bg-primary-100 text-primary-800 dark:bg-primary-900/20 dark:text-primary-400"
                    :title="`Analyzed as a combined ${analysis.position_group.leg_count}-leg strategy`">
                    {{ formatPositionGroupLabel(analysis.position_group) }}
                  </span>
                  <span v-if="formatAIModelLabel(analysis.ai_metadata)">
                    {{ formatAIModelLabel(analysis.ai_metadata) }}
                  </span>
                  <span v-if="formatAIContextSources(analysis.ai_metadata)"
                    class="badge bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                    {{ formatAIContextSources(analysis.ai_metadata) }}
                  </span>
                  <span>{{ analysis.response_count }} response{{ analysis.response_count === 1 ? '' : 's' }}</span>
                  <button
                    v-if="hasAITradeAccess"
                    @click="continueStoredAIAnalysis(analysis)"
                    class="btn-ghost btn-sm gap-1"
                    :disabled="aiStore.generating"
                    title="Ask follow-up questions on this analysis"
                  >
                    <span>Continue</span>
                  </button>
                  <button
                    @click="deleteStoredAIAnalysis(analysis)"
                    class="btn-ghost btn-sm gap-1"
                    :disabled="deletingStoredAIAnalysisId === analysis.id"
                    title="Delete stored AI analysis"
                  >
                    <TrashIcon class="h-3.5 w-3.5" />
                    <span>{{ deletingStoredAIAnalysisId === analysis.id ? 'Deleting...' : 'Delete' }}</span>
                  </button>
                </div>
              </div>
              <div v-if="analysis.ai_metadata?.image_context" class="text-xs text-gray-500 dark:text-gray-400 mb-3">
                <p>Screenshots included: {{ analysis.ai_metadata.image_context.included_count }}. Skipped: {{ analysis.ai_metadata.image_context.skipped_count }}.</p>
                <ul v-if="analysis.ai_metadata.image_context.skipped_images?.length" class="mt-1 list-disc pl-5">
                  <li v-for="(image, index) in analysis.ai_metadata.image_context.skipped_images" :key="image.attachment_id || index">{{ image.file_name }}: {{ image.reason }}</li>
                </ul>
              </div>
              <div class="space-y-4">
                <template v-for="response in analysis.responses" :key="response.id">
                  <div v-if="response.role === 'user'" class="flex justify-end">
                    <div class="max-w-[85%] rounded-lg bg-primary-700 px-4 py-2 text-white">
                      <p class="whitespace-pre-wrap text-sm">{{ response.content }}</p>
                    </div>
                  </div>
                  <div v-else class="rounded-md bg-gray-50 px-4 py-3 dark:bg-gray-800">
                    <div class="mb-2 text-xs text-gray-500 dark:text-gray-400">
                      {{ formatDateTime(response.created_at) }}
                    </div>
                    <div class="max-h-[65vh] overflow-y-auto pr-2">
                      <AIReportRenderer :content="response.content" />
                    </div>
                  </div>
                </template>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Import warnings: why the importer flagged this trade and whether it
           needs attention. Dismissing clears the flag from the list as well. -->
      <div
        v-if="importWarnings.length > 0"
        class="rounded-xl border border-yellow-200 bg-yellow-50 p-4 dark:border-yellow-800 dark:bg-yellow-900/20"
        data-testid="import-warnings-panel"
      >
        <div class="flex items-start gap-3">
          <ExclamationTriangleIcon class="mt-0.5 h-5 w-5 flex-shrink-0 text-yellow-600 dark:text-yellow-400" />
          <div class="min-w-0 flex-1">
            <p class="text-sm font-semibold text-yellow-900 dark:text-yellow-100">{{ importWarningsHeading(importWarnings) }}</p>
            <ul class="mt-2 space-y-3">
              <li v-for="(warning, index) in importWarnings" :key="`${warning.code}-${index}`">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm text-yellow-900 dark:text-yellow-100">{{ warning.message }}</span>
                  <span
                    class="rounded-full px-2 py-0.5 text-xs font-medium"
                    :class="verdictTone(warning.verdict)"
                  >{{ verdictLabel(warning.verdict) }}</span>
                </div>
                <p v-if="warning.detail" class="mt-1 text-sm text-yellow-800 dark:text-yellow-200">{{ warning.detail }}</p>
              </li>
            </ul>
          </div>
          <button
            v-if="isOwner"
            type="button"
            class="btn-secondary flex-shrink-0 text-sm"
            :disabled="dismissingImportWarnings"
            @click="dismissImportWarnings"
          >
            {{ dismissingImportWarnings ? 'Dismissing…' : 'Dismiss' }}
          </button>
        </div>
      </div>

      <!-- AI Single Trade Analysis. Access follows /ai/credits: accounts whose
           tier includes AI credits can run it without Pro. -->
      <ProUpgradePrompt
        v-if="showAIPanel && aiAnalysisLocked"
        variant="card"
        description="Get an AI review of this trade's executions, setup, news, and charts with TradeTally Pro."
      />
      <div v-else-if="showAIPanel && hasAITradeAccess" ref="aiPanelRef" class="card">
        <AIConversationPanel
          :trade-id="trade.id"
          title="AI Trade Analysis"
          subtitle="Analyze this trade using its executions, notes, enrichment, news, charts, and images."
          empty-title="Analyze This Trade"
          empty-description="Start a focused AI review of this trade to diagnose what went wrong, evaluate the technical setup, and turn the available chart, image, news, sector, and execution data into specific next steps."
          start-label="Analyze This Trade"
          loading-text="Analyzing this trade..."
        />
      </div>

      <!-- Incomplete Calculation: one line, details on demand. -->
      <div v-if="hasIncompleteQuality" class="callout-warning text-sm">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <span class="font-medium text-yellow-800 dark:text-yellow-200">Quality grade is based on partial data.</span>
          <button type="button" class="btn-link text-yellow-800 dark:text-yellow-200" :aria-expanded="showIncompleteDetails" @click="showIncompleteDetails = !showIncompleteDetails">
            {{ showIncompleteDetails ? 'Hide details' : 'Details' }}
          </button>
        </div>
        <p v-if="showIncompleteDetails" class="mt-2 text-yellow-700 dark:text-yellow-300">
          Some quality metrics could not be retrieved. This may be due to API rate limits, missing data, or future-dated trades. The quality grade shown is based on available metrics only.
        </p>
      </div>

      <!-- Trade Details -->
      <div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <!-- Main Details -->
        <div class="lg:col-span-2 space-y-6">
          <div class="card">
            <div class="card-body">
              <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
                <h3 class="heading-card">Trade Details</h3>
                <ExcursionUnitSelect />
              </div>
              <dl class="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-x-4 sm:gap-y-6">
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Symbol</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">{{ trade.symbol }}</dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Side</dt>
                  <dd class="mt-1">
                    <span class="badge"
                      :class="[
                        trade.side === 'long'
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                          : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                      ]">
                      {{ trade.side }}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Currency</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">{{ trade.price_currency || getTradeCurrency() }}</dd>
                </div>
                <!-- Options-specific fields -->
                <div v-if="trade.instrument_type === 'option'">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Instrument Type</dt>
                  <dd class="mt-1">
                    <span class="badge-primary">
                      Option
                    </span>
                  </dd>
                </div>
                <div v-if="trade.instrument_type === 'option' && trade.option_type">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Option Type</dt>
                  <dd class="mt-1">
                    <span class="badge"
                      :class="[ 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' ]">
                      {{ trade.option_type.toUpperCase() }}
                    </span>
                  </dd>
                </div>
                <div v-if="trade.instrument_type === 'option' && trade.strike_price">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Strike Price</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">{{ formatTradePrice(trade, 'strike_price') }}</dd>
                </div>
                <div v-if="trade.instrument_type === 'option' && trade.expiration_date">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Expiration Date</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ formatDate(trade.expiration_date) }}</dd>
                  <dd v-if="expiredUnsettled" class="mt-1 text-xs text-yellow-700 dark:text-yellow-400">
                    Expired but still open. It finished in the money, or its closing price could not be checked. Edit the trade and enter the settlement price, or 0 if it expired worthless.
                  </dd>
                </div>
                <div v-if="trade.instrument_type === 'option' && trade.contract_size">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Contract Size</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ trade.contract_size }} shares/contract</dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    {{ trade.instrument_type === 'option' ? 'Entry Price (per share)' : 'Entry Price' }}
                  </dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">{{ formatTradePrice(trade, 'entry_price') }}</dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    {{ trade.instrument_type === 'option' ? 'Exit Price (per share)' : 'Exit Price' }}
                  </dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">
                    <template v-if="trade.exit_time">{{ formatTradePrice(trade, 'exit_price') }}</template>
                    <template v-else-if="manualOptionPrice !== null">
                      {{ formatTradeCurrency(manualOptionPrice) }}
                      <span class="text-xs text-gray-500 dark:text-gray-400 font-normal ml-1">(current)</span>
                    </template>
                    <template v-else>Open</template>
                  </dd>
                </div>
                <div v-if="trade.stopLoss || trade.stop_loss">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Stop Loss</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">{{ formatTradePrice(trade, 'stop_loss') }}</dd>
                </div>
                <div v-if="trade.takeProfit || trade.take_profit || (trade.take_profit_targets && trade.take_profit_targets.length > 0)">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Take Profit</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num flex flex-wrap gap-x-4 gap-y-1">
                    <!-- Show single take_profit as TP1 only when NO take_profit_targets exist -->
                    <span v-if="(trade.take_profit || trade.takeProfit) && (!trade.take_profit_targets || trade.take_profit_targets.length === 0)">
                      <span class="text-xs text-gray-500 dark:text-gray-400 mr-1">TP1:</span>{{ formatTradePrice(trade, 'take_profit') }}
                    </span>
                    <!-- Show all targets from take_profit_targets as TP1, TP2, etc. -->
                    <span v-for="(target, index) in (trade.take_profit_targets || [])" :key="index">
                      <span class="text-xs text-gray-500 dark:text-gray-400 mr-1">TP{{ index + 1 }}:</span>{{ formatTargetPrice(target, index) }}
                      <span v-if="target.shares" class="text-xs text-gray-400 ml-0.5">({{ formatQuantity(target.shares) }})</span>
                    </span>
                  </dd>
                </div>
                <div v-if="trade.rValue !== null && trade.rValue !== undefined">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">R-Multiple</dt>
                  <dd class="mt-1">
                    <span class="text-sm font-semibold text-mono-num"
                      :class="pnlClass(Number(trade.rValue))">
                      {{ formatR(trade.rValue) }}
                    </span>
                    <span class="ml-2 text-xs text-gray-500 dark:text-gray-400">
                      ({{ Number(trade.rValue) >= 2 ? 'Excellent' : Number(trade.rValue) > 0 ? 'Good' : Number(trade.rValue) === 0 ? 'Breakeven' : 'Loss' }})
                    </span>
                  </dd>
                </div>
                <div v-if="trade.mae !== null && trade.mae !== undefined">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">MAE</dt>
                  <dd class="mt-1 text-sm text-mono-num" :class="trade.mae !== null && trade.mae !== undefined ? 'text-red-600 dark:text-red-400' : 'text-gray-400 dark:text-gray-500'">
                    {{ trade.mae !== null && trade.mae !== undefined ? formatExcursionValue(trade, 'mae') : '—' }}
                  </dd>
                </div>
                <div v-if="trade.mfe !== null && trade.mfe !== undefined">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">MFE</dt>
                  <dd class="mt-1 text-sm text-mono-num" :class="trade.mfe !== null && trade.mfe !== undefined ? 'text-green-700 dark:text-green-400' : 'text-gray-400 dark:text-gray-500'">
                    {{ trade.mfe !== null && trade.mfe !== undefined ? formatExcursionValue(trade, 'mfe') : '—' }}
                  </dd>
                </div>
                <div v-if="(trade.post_exit_mae ?? trade.postExitMae) !== null && (trade.post_exit_mae ?? trade.postExitMae) !== undefined">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">After-Trade MAE</dt>
                  <dd class="mt-1 text-sm text-mono-num" :class="(trade.post_exit_mae ?? trade.postExitMae) !== null && (trade.post_exit_mae ?? trade.postExitMae) !== undefined ? 'text-red-600 dark:text-red-400' : 'text-gray-400 dark:text-gray-500'">
                    {{ (trade.post_exit_mae ?? trade.postExitMae) !== null && (trade.post_exit_mae ?? trade.postExitMae) !== undefined ? formatExcursionValue(trade, 'post_exit_mae') : '—' }}
                  </dd>
                </div>
                <div v-if="(trade.post_exit_mfe ?? trade.postExitMfe) !== null && (trade.post_exit_mfe ?? trade.postExitMfe) !== undefined">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">After-Trade MFE</dt>
                  <dd class="mt-1 text-sm text-mono-num" :class="(trade.post_exit_mfe ?? trade.postExitMfe) !== null && (trade.post_exit_mfe ?? trade.postExitMfe) !== undefined ? 'text-green-700 dark:text-green-400' : 'text-gray-400 dark:text-gray-500'">
                    {{ (trade.post_exit_mfe ?? trade.postExitMfe) !== null && (trade.post_exit_mfe ?? trade.postExitMfe) !== undefined ? formatExcursionValue(trade, 'post_exit_mfe') : '—' }}
                  </dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    {{ trade.instrument_type === 'option' ? 'Contracts' : (!trade.exit_time ? 'Quantity Held' : 'Total Traded') }}
                  </dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">
                    <!-- Open: what is still held. Closed: total traded, except for options, whose label is the contract count -->
                    {{ formatQuantity(displayedQuantity) }}
                    <span v-if="trade.instrument_type === 'option' && trade.contract_size" class="text-xs text-gray-500 dark:text-gray-400 ml-1">
                      ({{ formatQuantity((heldQuantity || trade.quantity) * trade.contract_size) }} shares)
                    </span>
                    <!-- For open positions with partial sales, show total traded as supplementary info -->
                    <div
                      v-if="!trade.exit_time && executionSummary.totalShareQuantity > 0 && executionSummary.totalShareQuantity !== displayedQuantity"
                      class="text-xs text-gray-500 dark:text-gray-400 mt-0.5"
                    >
                      {{ formatQuantity(executionSummary.totalShareQuantity) }} total traded
                    </div>
                  </dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Status</dt>
                  <dd class="mt-1">
                    <span class="badge"
                      :class="[ trade.exit_time ? 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300' : 'bg-primary-100 text-primary-800 dark:bg-primary-900/20 dark:text-primary-400' ]">
                      {{ trade.exit_time ? 'Closed' : 'Open' }}
                    </span>
                  </dd>
                </div>
                <div v-if="trade.confidence">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Confidence Level</dt>
                  <dd class="mt-1">
                    <ConfidenceMeter :value="Number(trade.confidence)" />
                  </dd>
                </div>
                <div class="sm:col-span-2">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Setup Quality</dt>
                  <dd class="mt-1">
                    <div v-if="trade.qualityGrade" class="flex items-center space-x-3">
                      <span class="badge"
                        :class="{ 'bg-primary-700 text-white dark:bg-primary-700 dark:text-white': trade.qualityGrade === 'A', 'bg-white text-primary-700 ring-1 ring-inset ring-primary-400 dark:bg-gray-800 dark:text-primary-300 dark:ring-primary-500': trade.qualityGrade === 'B', 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300': trade.qualityGrade === 'C', 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300': trade.qualityGrade === 'D', 'bg-yellow-200 text-yellow-900 dark:bg-yellow-900/60 dark:text-yellow-200': trade.qualityGrade === 'F' }">
                        Grade {{ trade.qualityGrade }}
                      </span>
                      <span v-if="trade.qualityScore" class="text-sm text-gray-600 dark:text-gray-400">
                        ({{ formatDecimal(Number(trade.qualityScore), { digits: 1 }) }}/5.0)
                      </span>
                    </div>
                    <div v-else-if="trade.instrument_type === 'future'">
                      <span class="text-sm text-gray-500 dark:text-gray-400">Not available for futures</span>
                    </div>
                    <div v-else class="flex items-center space-x-2">
                      <span class="text-sm text-gray-500 dark:text-gray-400">Not calculated</span>
                      <button
                        @click="calculateQuality"
                        :disabled="calculatingQuality"
                        class="btn-primary btn-sm"
                      >
                        {{ calculatingQuality ? 'Calculating...' : 'Calculate Setup Quality' }}
                      </button>
                    </div>
                  </dd>
                </div>
                <div v-if="trade.sector">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Sector</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ trade.sector }}</dd>
                </div>
                <div v-if="trade.broker">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Broker</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ trade.broker }}</dd>
                </div>
                <div v-if="trade.account_identifier">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Account</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white font-mono">{{ redactAccountId(trade.account_identifier) }}</dd>
                </div>
                <div v-if="trade.strategy">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Strategy</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ trade.strategy }}</dd>
                </div>
                <div v-if="trade.setup">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Setup</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ trade.setup }}</dd>
                </div>
                <div v-if="detailCommission">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    {{ detailCommission < 0 ? 'Commission (Rebate)' : 'Commission' }}
                  </dt>
                  <dd class="mt-1 text-sm" :class="[
                    detailCommission < 0
                      ? 'text-green-700 dark:text-green-400'
                      : detailCommission > 0
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-gray-900 dark:text-white'
                  ]">
                    {{ formatTradeSignedCurrency(-detailCommission) }}
                  </dd>
                </div>
                <div v-if="detailFees">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Fees</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">{{ formatTradeCurrency(detailFees) }}</dd>
                </div>
              </dl>
            </div>
          </div>

          <!-- Setup Quality Breakdown -->
          <div v-if="trade.qualityMetrics" class="card">
            <div class="card-body">
              <h3 class="heading-card" :class="trade.qualityMetrics.dataSymbol ? 'mb-1' : 'mb-4'">Setup Quality Breakdown</h3>
              <p v-if="!trade.qualityGrade && trade.qualityMetrics.coverage !== undefined" class="text-xs text-yellow-700 dark:text-yellow-300 mb-3">
                Setup quality was not graded because only {{ formatPercentValue(trade.qualityMetrics.coverage) }} of the configured metric weight had data. Minimum required coverage is {{ formatPercentValue(trade.qualityMetrics.minimumCoverage ?? 0.4) }}.
              </p>
              <p v-if="trade.qualityMetrics.dataSymbol" class="text-xs text-gray-500 dark:text-gray-400" :class="trade.qualityMetrics.spotSource === 'live' ? 'mb-1' : 'mb-4'">
                Option trade - graded using market data for the underlying {{ trade.qualityMetrics.dataSymbol }}
              </p>
              <p v-if="trade.qualityMetrics.spotSource === 'live'" class="text-xs text-gray-500 dark:text-gray-400 mb-4">
                The entry-day candle was unavailable, so strike distance uses the latest underlying price as an approximation.
              </p>

              <div class="space-y-4">
                <div v-for="metric in qualityBreakdown" :key="metric.key" class="py-2">
                  <div class="flex items-center justify-between mb-2">
                    <div>
                      <h4 class="heading-sub">{{ metric.label }}</h4>
                      <p class="text-xs text-gray-500 dark:text-gray-400">Weight: {{ metric.weight }}%</p>
                    </div>
                    <div class="text-right">
                      <div v-if="metric.excluded" class="text-sm font-semibold text-gray-500 dark:text-gray-400">
                        No data
                      </div>
                      <div v-else class="text-sm font-semibold"
                        :class="[ metric.score >= 0.8 ? 'text-primary-700 dark:text-primary-400' : metric.score >= 0.6 ? 'text-primary-700 dark:text-primary-300' : metric.score >= 0.4 ? 'text-yellow-600 dark:text-yellow-400' : 'text-gray-500 dark:text-gray-400' ]">
                        {{ formatPercent(metric.score, { multiplier: 100 }) }}
                      </div>
                      <div class="text-xs text-gray-500 dark:text-gray-400">
                        {{ metric.excluded ? 'Excluded from score' : metric.display }}
                      </div>
                    </div>
                  </div>
                  <div class="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2">
                    <div v-if="!metric.excluded" class="h-2 rounded-full transition-all"
                      :class="[ metric.score >= 0.8 ? 'bg-primary-500' : metric.score >= 0.6 ? 'bg-primary-300' : metric.score >= 0.4 ? 'bg-yellow-400' : 'bg-gray-400' ]"
                      :style="{ width: (metric.score * 100) + '%' }">
                    </div>
                  </div>
                </div>
              </div>

              <!-- Overall Score Summary -->
              <div class="mt-6 pt-4 border-t border-gray-200 dark:border-gray-700">
                <div class="flex items-center justify-between">
                  <div>
                    <h4 class="heading-sub">Overall Setup Quality</h4>
                    <p class="text-xs text-gray-500 dark:text-gray-400">
                      {{ hasExcludedQualityMetrics
                        ? 'Weighted average of metrics with data - metrics without data are excluded and the remaining weights are rescaled'
                        : 'Weighted average of all metrics' }}
                    </p>
                  </div>
                  <div class="text-right">
                    <div v-if="trade.qualityGrade" class="stat-value"
                      :class="{
                        'text-green-700 dark:text-green-400': trade.qualityGrade === 'A',
                        'text-primary-700 dark:text-primary-400': trade.qualityGrade === 'B',
                        'text-yellow-600 dark:text-yellow-400': trade.qualityGrade === 'C',
                        'text-yellow-600 dark:text-yellow-400': trade.qualityGrade === 'D',
                        'text-red-600 dark:text-red-400': trade.qualityGrade === 'F'
                      }">
                      {{ formatDecimal(Number(trade.qualityScore), { digits: 1 }) }}/5.0
                    </div>
                    <div v-else class="stat-value text-gray-500 dark:text-gray-400">
                      Not graded
                    </div>
                    <div v-if="trade.qualityGrade" class="text-sm font-semibold text-gray-600 dark:text-gray-400">
                      Grade {{ trade.qualityGrade }}
                    </div>
                    <div class="text-xs text-gray-500 dark:text-gray-400">
                      Data coverage {{ formatPercentValue(trade.qualityMetrics.coverage ?? 0) }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-body">
              <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-5">
                <div>
                  <h3 class="heading-card">Playbook & Manual Grading</h3>
                  <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    Review this trade against a structured setup or self-grade it against custom criteria.
                  </p>
                </div>
                <router-link to="/analysis/playbooks" class="text-sm text-primary-700 hover:text-primary-800 dark:text-primary-400">
                  Manage profiles
                </router-link>
              </div>

              <div class="mb-5 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
                <div class="flex flex-wrap items-center gap-3">
                  <div class="text-sm font-medium text-gray-700 dark:text-gray-300">Setup Quality</div>
                  <span
                    v-if="trade.setupQuality?.grade"
                    class="badge"
                    :class="{ 'bg-primary-700 text-white dark:bg-primary-700 dark:text-white': trade.setupQuality.grade === 'A', 'bg-white text-primary-700 ring-1 ring-inset ring-primary-400 dark:bg-gray-800 dark:text-primary-300 dark:ring-primary-500': trade.setupQuality.grade === 'B', 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300': trade.setupQuality.grade === 'C', 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300': trade.setupQuality.grade === 'D', 'bg-yellow-200 text-yellow-900 dark:bg-yellow-900/60 dark:text-yellow-200': trade.setupQuality.grade === 'F' }"
                  >
                    Grade {{ trade.setupQuality.grade }}
                  </span>
                  <span v-if="trade.setupQuality?.score" class="text-sm text-gray-500 dark:text-gray-400">
                    {{ formatDecimal(Number(trade.setupQuality.score), { digits: 1 }) }}/5.0
                  </span>
                  <span v-else class="text-sm text-gray-500 dark:text-gray-400">
                    Calculate setup quality to pair setup context with adherence.
                  </span>
                </div>
              </div>

              <ProUpgradePrompt
                v-if="authStore.user && !isPlaybookFeatureAvailable"
                variant="banner"
                description="Structured playbooks and manual grading profiles are available on Pro."
              />

              <div v-else-if="loadingPlaybooks" class="text-sm text-gray-500 dark:text-gray-400">
                Loading profiles...
              </div>

              <div v-else-if="playbooks.length === 0" class="rounded-lg border border-dashed border-gray-300 dark:border-gray-700 p-5 text-sm text-gray-500 dark:text-gray-400">
                Create a structured profile first, then return here to score this trade against it.
              </div>

              <div v-else class="space-y-6">
                <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-5">
                  <div>
                    <h4 class="heading-sub">Playbook Assessment</h4>
                    <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      Keep process adherence separate from setup quality. Use this to review whether the trade followed your rules.
                    </p>
                  </div>

                  <div v-if="adherencePlaybooks.length === 0" class="rounded-lg border border-dashed border-gray-300 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400">
                    Create a checklist profile to track playbook adherence.
                  </div>

                  <template v-else>
                    <div>
                      <div class="mb-1 flex items-center justify-between gap-3">
                        <label class="block text-sm font-medium text-gray-700 dark:text-gray-300">Playbook</label>
                        <span
                          v-if="trade.suggestedPlaybookId && selectedAdherencePlaybookId === trade.suggestedPlaybookId && !trade.playbookAdherenceReview"
                          class="text-xs font-medium text-primary-700 dark:text-primary-300"
                        >
                          Suggested from trade rules
                        </span>
                      </div>
                      <BaseSelect
                        v-model="selectedAdherencePlaybookId"
                        :options="adherencePlaybookOptions"
                        placeholder="Select a playbook"
                        @change="onAdherencePlaybookChange"
                      />
                    </div>

                    <div v-if="selectedAdherencePlaybook" class="grid gap-4 lg:grid-cols-[1.2fr_0.8fr]">
                      <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4">
                        <div class="flex items-center justify-between mb-3">
                          <div>
                            <h5 class="text-sm font-semibold text-gray-900 dark:text-white">Checklist</h5>
                            <p class="text-xs text-gray-500 dark:text-gray-400">
                              {{ getReviewCompletion(selectedAdherencePlaybook, adherenceReviewForm).label }}
                            </p>
                          </div>
                          <span
                            v-if="selectedAdherenceReview"
                            class="badge"
                            :class="selectedAdherenceReview.adherenceScore >= 80
                              ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                              : selectedAdherenceReview.adherenceScore >= 60
                              ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/20 dark:text-yellow-400'
                              : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'"
                          >
                            {{ formatDecimal(Number(selectedAdherenceReview.adherenceScore || 0)) }} adherence
                          </span>
                        </div>

                        <div class="space-y-3">
                          <label
                            v-for="item in adherenceReviewForm.checklistResponses"
                            :key="item.checklistItemId"
                            class="flex items-start gap-3 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-3"
                          >
                            <input
                              v-model="item.checked"
                              type="checkbox"
                              class="checkbox mt-1"
                            />
                            <div class="flex-1">
                              <div class="text-sm font-medium text-gray-900 dark:text-white">
                                {{ item.label }}
                              </div>
                              <div class="mt-1 flex flex-wrap gap-2 text-xs text-gray-500 dark:text-gray-400">
                                <span>Weight {{ formatDecimal(Number(item.weight || 1)) }}</span>
                                <span v-if="item.isRequired" class="text-yellow-600 dark:text-yellow-400">Required</span>
                              </div>
                            </div>
                          </label>
                        </div>
                      </div>

                      <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-4">
                        <div>
                          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Followed plan?</label>
                          <BaseSelect
                            v-model="adherenceReviewForm.followedPlan"
                            :options="[
                              { value: 'true', label: 'Yes' },
                              { value: 'false', label: 'No' }
                            ]"
                            placeholder="Not set"
                          />
                        </div>

                        <div>
                          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Review notes</label>
                          <textarea
                            v-model="adherenceReviewForm.reviewNotes"
                            rows="5"
                            class="input"
                            placeholder="What matched the playbook? What broke down?"
                          ></textarea>
                        </div>

                        <button
                          @click="saveTradeReview('adherence')"
                          :disabled="savingAdherenceReview || selectedAdherencePlaybook?.isActive === false"
                          class="btn-primary w-full"
                        >
                          {{ savingAdherenceReview ? 'Saving...' : 'Save Playbook Review' }}
                        </button>
                        <p v-if="selectedAdherencePlaybook?.isActive === false" class="text-xs text-yellow-600 dark:text-yellow-400">
                          Archived playbooks remain visible on old reviews but cannot be used for new submissions.
                        </p>
                      </div>
                    </div>

                    <div v-if="selectedAdherencePlaybook" class="rounded-lg border border-gray-200 dark:border-gray-700 p-4">
                      <div class="flex items-center justify-between mb-3">
                        <div>
                          <h5 class="text-sm font-semibold text-gray-900 dark:text-white">Hard Rule Results</h5>
                          <p class="text-xs text-gray-500 dark:text-gray-400">
                            Fixed checks run when a playbook review is saved.
                          </p>
                        </div>
                        <div v-if="selectedAdherenceReview?.reviewedAt" class="text-xs text-gray-500 dark:text-gray-400">
                          Reviewed {{ formatDateTime(selectedAdherenceReview.reviewedAt) }}
                        </div>
                      </div>

                      <div v-if="selectedAdherenceReview?.ruleResults?.length" class="space-y-3">
                        <div
                          v-for="rule in selectedAdherenceReview.ruleResults"
                          :key="rule.key"
                          class="rounded-lg border px-3 py-3"
                          :class="rule.passed ? 'border-green-200 bg-green-50 dark:border-green-900/40 dark:bg-green-900/10' : 'border-red-200 bg-red-50 dark:border-red-900/40 dark:bg-red-900/10'"
                        >
                          <div class="flex items-center justify-between gap-4">
                            <div class="text-sm font-medium text-gray-900 dark:text-white">{{ rule.label }}</div>
                            <span :class="rule.passed ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'" class="text-label">
                              {{ rule.passed ? 'Passed' : 'Failed' }}
                            </span>
                          </div>
                          <div class="mt-2 text-xs text-gray-600 dark:text-gray-400">
                            <div><span class="font-medium">Expected:</span> {{ Array.isArray(rule.expected) ? rule.expected.join(', ') : (rule.expected || 'N/A') }}</div>
                            <div><span class="font-medium">Actual:</span> {{ Array.isArray(rule.actual) ? rule.actual.join(', ') : (rule.actual || 'N/A') }}</div> <div v-if="rule.violationMessage" class="mt-1 text-red-600 dark:text-red-300">{{ rule.violationMessage }}</div> </div> </div> </div> <p v-else class="text-sm text-gray-500 dark:text-gray-400"> Save a playbook review to evaluate stop loss, target R, side, timeframe, and configured strategy/setup/tag rules. </p> </div> </template> </div> <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-5"> <div> <h4 class="heading-sub">Manual Grading Profile</h4> <p class="mt-1 text-xs text-gray-500 dark:text-gray-400"> Use structured 0-5 criteria when you want a setup score that is independent from automated market-data coverage. </p> </div> <div v-if="manualGradingProfiles.length === 0" class="rounded-lg border border-dashed border-gray-300 dark:border-gray-700 p-4 text-sm text-gray-500 dark:text-gray-400"> Create a 0-5 grading profile to score setup quality manually. </div> <template v-else> <div> <div class="mb-1 flex items-center justify-between gap-3"> <label class="block text-sm font-medium text-gray-700 dark:text-gray-300">Grading Profile</label> <span v-if="trade.suggestedManualGradingProfileId && selectedManualGradingProfileId === trade.suggestedManualGradingProfileId && !trade.manualGradingReview" class="text-xs font-medium text-primary-700 dark:text-primary-300" > Suggested from trade rules </span> </div> <BaseSelect v-model="selectedManualGradingProfileId" :options="manualGradingProfileOptions" placeholder="Select a grading profile" @change="onManualGradingProfileChange" /> </div> <div v-if="selectedManualGradingProfile" class="grid gap-4 lg:grid-cols-[1.2fr_0.8fr]"> <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4"> <div class="flex items-center justify-between mb-3"> <div> <h5 class="text-sm font-semibold text-gray-900 dark:text-white">Grading Criteria</h5> <p class="text-xs text-gray-500 dark:text-gray-400"> {{ getReviewCompletion(selectedManualGradingProfile, manualGradingReviewForm).label }} </p> </div> <span v-if="selectedManualGradingReview" class="badge" :class="selectedManualGradingReview.adherenceScore >= 80 ?'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                              : selectedManualGradingReview.adherenceScore >= 60
                              ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/20 dark:text-yellow-400'
                              : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'"
                          >
                            {{ selectedManualGradingReview.grade ? `Grade ${selectedManualGradingReview.grade}` : `${formatDecimal(Number(selectedManualGradingReview.adherenceScore || 0))} score` }}
                          </span>
                        </div>

                        <div class="space-y-3">
                          <div
                            v-for="item in manualGradingReviewForm.checklistResponses"
                            :key="item.checklistItemId"
                            class="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-3"
                          >
                            <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                              <div class="min-w-0">
                                <div class="text-sm font-medium text-gray-900 dark:text-white">
                                  {{ item.label }}
                                </div>
                                <div class="mt-1 flex flex-wrap gap-2 text-xs text-gray-500 dark:text-gray-400">
                                  <span>Weight {{ formatDecimal(Number(item.weight || 1)) }}</span>
                                  <span v-if="item.isRequired" class="text-yellow-600 dark:text-yellow-400">Required</span>
                                </div>
                              </div>
                              <div class="flex items-center gap-3 sm:w-56">
                                <input
                                  v-model.number="item.score"
                                  type="range"
                                  min="0"
                                  max="5"
                                  step="0.5"
                                  class="w-full accent-primary-600"
                                />
                                <input
                                  v-model.number="item.score"
                                  type="number"
                                  min="0"
                                  max="5"
                                  step="0.5"
                                  class="input w-20"
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div class="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-4">
                        <div>
                          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Grading notes</label>
                          <textarea
                            v-model="manualGradingReviewForm.reviewNotes"
                            rows="6"
                            class="input"
                            placeholder="Why did this setup deserve this grade?"
                          ></textarea>
                        </div>

                        <button
                          @click="saveTradeReview('manual_grading')"
                          :disabled="savingManualGradingReview || selectedManualGradingProfile?.isActive === false"
                          class="btn-primary w-full"
                        >
                          {{ savingManualGradingReview ? 'Saving...' : 'Save Manual Grade' }}
                        </button>
                        <p v-if="selectedManualGradingProfile?.isActive === false" class="text-xs text-yellow-600 dark:text-yellow-400">
                          Archived grading profiles remain visible on old reviews but cannot be used for new submissions.
                        </p>
                      </div>
                    </div>

                    <div v-if="selectedManualGradingProfile" class="rounded-lg border border-gray-200 dark:border-gray-700 p-4">
                      <div class="flex items-center justify-between mb-3">
                        <div>
                          <h5 class="text-sm font-semibold text-gray-900 dark:text-white">Profile Rule Results</h5>
                          <p class="text-xs text-gray-500 dark:text-gray-400">
                            Fixed checks still apply after the manual criterion score is calculated.
                          </p>
                        </div>
                        <div v-if="selectedManualGradingReview?.reviewedAt" class="text-xs text-gray-500 dark:text-gray-400">
                          Reviewed {{ formatDateTime(selectedManualGradingReview.reviewedAt) }}
                        </div>
                      </div>

                      <div v-if="selectedManualGradingReview?.ruleResults?.length" class="space-y-3">
                        <div
                          v-for="rule in selectedManualGradingReview.ruleResults"
                          :key="rule.key"
                          class="rounded-lg border px-3 py-3"
                          :class="rule.passed ? 'border-green-200 bg-green-50 dark:border-green-900/40 dark:bg-green-900/10' : 'border-red-200 bg-red-50 dark:border-red-900/40 dark:bg-red-900/10'"
                        >
                          <div class="flex items-center justify-between gap-4">
                            <div class="text-sm font-medium text-gray-900 dark:text-white">{{ rule.label }}</div>
                            <span :class="rule.passed ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400'" class="text-label">
                              {{ rule.passed ? 'Passed' : 'Failed' }}
                            </span>
                          </div>
                          <div class="mt-2 text-xs text-gray-600 dark:text-gray-400">
                            <div><span class="font-medium">Expected:</span> {{ Array.isArray(rule.expected) ? rule.expected.join(', ') : (rule.expected || 'N/A') }}</div>
                            <div><span class="font-medium">Actual:</span> {{ Array.isArray(rule.actual) ? rule.actual.join(', ') : (rule.actual || 'N/A') }}</div> <div v-if="rule.violationMessage" class="mt-1 text-red-600 dark:text-red-300">{{ rule.violationMessage }}</div> </div> </div> </div> <p v-else class="text-sm text-gray-500 dark:text-gray-400"> Save a manual grading review to evaluate any configured side, timeframe, stop loss, target R, strategy, setup, or tag rules. </p> </div> </template> </div> </div> </div> </div> <!-- Executions --> <div v-if="processedExecutions && processedExecutions.length > 0" class="card"> <div class="card-body"> <div class="flex items-center justify-between mb-4"> <h3 class="heading-card"> Executions ({{ processedExecutions.length }}) </h3> <div v-if="processedExecutions.length >= 2 && trade.exit_price && trade.exit_time" class="flex items-center space-x-2"> <template v-if="splitMode"> <span class="text-sm text-gray-600 dark:text-gray-400">{{ selectedExecutions.size }} selected</span> <button @click="splitSelectedTrades" :disabled="splittingTrade || selectedExecutions.size === 0 || selectedExecutions.size === entryExecutionIndices.length" class="btn-primary btn-sm" > <span v-if="splittingTrade" class="spinner spinner-xs spinner-current mr-2 -ml-0.5"></span> {{ splittingTrade ?'Splitting...' : 'Split Selected' }}
                    </button>
                    <button
                      @click="splitMode = false; selectedExecutions = new Set()"
                      class="btn-secondary btn-sm"
                    >
                      Cancel
                    </button>
                  </template>
                  <button
                    v-else
                    @click="splitMode = true"
                    class="btn-secondary btn-sm"
                  >
                    Select to Split
                  </button>
                </div>
              </div>
              
              <!-- Desktop Table View -->
              <div class="hidden md:block overflow-x-auto">
                <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                  <thead class="table-head">
                    <tr>
                      <th v-if="splitMode" class="w-10 table-th px-3 py-2"></th>
                      <th class="text-left table-th px-3 py-2">
                        Action
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Quantity
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Entry Price
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Exit Price
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Gross P&L
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Net P&L
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Commission
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Fees
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Entry Time
                      </th>
                      <th class="text-left table-th px-3 py-2">
                        Exit Time
                      </th>
                    </tr>
                  </thead>
                  <tbody class="bg-white dark:bg-gray-900 divide-y divide-gray-200 dark:divide-gray-700">
                    <tr v-for="(execution, index) in processedExecutions" :key="index"
                        class="hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
                      <td v-if="splitMode" class="whitespace-nowrap px-4 py-3">
                        <input
                          v-if="isEntryExecution(execution)"
                          type="checkbox"
                          :checked="selectedExecutions.has(index)"
                          @change="toggleExecution(index)"
                          class="checkbox"
                        />
                        <span v-else class="block h-4 w-4"></span>
                      </td>
                      <td class="whitespace-nowrap px-4 py-3">
                        <span class="badge"
                              :class="[
                                (execution.action || execution.side || '').toLowerCase() === 'buy' || (execution.action || execution.side || '').toLowerCase() === 'long'
                                  ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                                  : (execution.action || execution.side || '').toLowerCase() === 'sell' || (execution.action || execution.side || '').toLowerCase() === 'short'
                                  ? 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                                  : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
                              ]">
                          {{ ((execution.action || execution.side) || 'N/A').toUpperCase() }}
                        </span>
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num text-gray-900 dark:text-white px-4 py-3">
                        {{ formatQuantity(execution.quantity) }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num text-gray-900 dark:text-white px-4 py-3">
                        {{ execution.entryPrice !== null && execution.entryPrice !== undefined ? formatTradePrice(execution, 'entry_price') : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num text-gray-900 dark:text-white px-4 py-3">
                        {{ execution.exitPrice !== null && execution.exitPrice !== undefined ? formatTradePrice(execution, 'exit_price') : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num px-4 py-3"
                          :class="[
                            execution.grossPnl > 0
                              ? 'text-green-700 dark:text-green-400'
                              : execution.grossPnl < 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-gray-900 dark:text-white'
                          ]">
                        {{ execution.grossPnl !== undefined && execution.grossPnl !== null ? formatTradeCurrency(execution.grossPnl) : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num px-4 py-3"
                          :class="[
                            execution.netPnl > 0
                              ? 'text-green-700 dark:text-green-400'
                              : execution.netPnl < 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-gray-900 dark:text-white'
                          ]">
                        {{ execution.netPnl !== undefined && execution.netPnl !== null ? formatTradeCurrency(execution.netPnl) : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num px-4 py-3"
                          :class="[
                            execution.commission < 0
                              ? 'text-green-700 dark:text-green-400'
                              : execution.commission > 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-gray-600 dark:text-gray-400'
                          ]">
                        {{ execution.commission ? formatTradeSignedCurrency(-execution.commission) : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-sm text-mono-num text-gray-600 dark:text-gray-400 px-4 py-3">
                        {{ execution.fees ? formatTradeCurrency(execution.fees) : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-xs text-gray-500 dark:text-gray-400 px-4 py-3">
                        {{ execution.entryTime ? formatDateTime(execution.entryTime) : '-' }}
                      </td>
                      <td class="whitespace-nowrap text-xs text-gray-500 dark:text-gray-400 px-4 py-3">
                        {{ execution.exitTime ? formatDateTime(execution.exitTime) : '-' }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <!-- Mobile Card View -->
              <div class="md:hidden space-y-3">
                <div v-for="(execution, index) in processedExecutions" :key="index"
                     class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4 border border-gray-200 dark:border-gray-700">
                  <div class="flex items-center justify-between mb-3">
                    <div class="flex items-center space-x-2">
                      <input
                        v-if="splitMode && isEntryExecution(execution)"
                        type="checkbox"
                        :checked="selectedExecutions.has(index)"
                        @change="toggleExecution(index)"
                        class="checkbox"
                      />
                    <span class="badge"
                          :class="[
                            (execution.action || execution.side || '').toLowerCase() === 'buy' || (execution.action || execution.side || '').toLowerCase() === 'long'
                              ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                              : (execution.action || execution.side || '').toLowerCase() === 'sell' || (execution.action || execution.side || '').toLowerCase() === 'short'
                              ? 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                              : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
                          ]">
                      {{ ((execution.action || execution.side) || 'N/A').toUpperCase() }}
                    </span>
                    </div>
                    <div class="text-xs text-gray-500 dark:text-gray-400">
                      {{ execution.entryTime ? formatDateTime(execution.entryTime) : (execution.exitTime ? formatDateTime(execution.exitTime) : '-') }}
                    </div>
                  </div>

                  <div class="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Quantity</div>
                      <div class="text-mono-num text-gray-900 dark:text-white">
                        {{ formatQuantity(execution.quantity) }}
                      </div>
                    </div>
                    <div v-if="execution.entryPrice !== null && execution.entryPrice !== undefined">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Entry Price</div>
                      <div class="text-mono-num text-gray-900 dark:text-white">
                        {{ formatTradePrice(execution, 'entry_price') }}
                      </div>
                    </div>
                    <div v-if="execution.exitPrice !== null && execution.exitPrice !== undefined">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Exit Price</div>
                      <div class="text-mono-num text-gray-900 dark:text-white">
                        {{ formatTradePrice(execution, 'exit_price') }}
                      </div>
                    </div>
                    <div v-if="execution.exitTime">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Exit Time</div>
                      <div class="text-xs text-gray-500 dark:text-gray-400">
                        {{ formatDateTime(execution.exitTime) }}
                      </div>
                    </div>
                    <div v-if="execution.grossPnl !== undefined && execution.grossPnl !== null">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Gross P&L</div>
                      <div class="text-mono-num"
                           :class="[
                             execution.grossPnl > 0
                               ? 'text-green-700 dark:text-green-400'
                               : execution.grossPnl < 0
                               ? 'text-red-600 dark:text-red-400'
                               : 'text-gray-900 dark:text-white'
                           ]">
                        {{ formatTradeCurrency(execution.grossPnl) }}
                      </div>
                    </div>
                    <div v-if="execution.netPnl !== undefined && execution.netPnl !== null">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Net P&L</div>
                      <div class="text-mono-num"
                           :class="[
                             execution.netPnl > 0
                               ? 'text-green-700 dark:text-green-400'
                               : execution.netPnl < 0
                               ? 'text-red-600 dark:text-red-400'
                               : 'text-gray-900 dark:text-white'
                           ]">
                        {{ formatTradeCurrency(execution.netPnl) }}
                      </div>
                    </div>
                    <div v-if="execution.commission">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">
                        {{ execution.commission < 0 ? 'Commission (Rebate)' : 'Commission' }}
                      </div>
                      <div class="text-mono-num" :class="[
                        execution.commission < 0
                          ? 'text-green-700 dark:text-green-400'
                          : execution.commission > 0
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-gray-600 dark:text-gray-400'
                      ]">
                        {{ formatTradeSignedCurrency(-execution.commission) }}
                      </div>
                    </div>
                    <div v-if="execution.fees">
                      <div class="text-gray-500 dark:text-gray-400 text-xs">Fees</div>
                      <div class="text-mono-num text-gray-600 dark:text-gray-400">
                        {{ formatTradeCurrency(execution.fees) }}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Summary Row -->
              <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
                <div class="grid grid-cols-2 md:grid-cols-5 gap-4 text-sm">
                  <div>
                    <div class="text-gray-500 dark:text-gray-400 text-xs">Total Executions</div>
                    <div class="font-semibold text-gray-900 dark:text-white">{{ processedExecutions.length }}</div>
                  </div>
                  <div>
                    <div class="text-gray-500 dark:text-gray-400 text-xs">Total Volume</div>
                    <div class="font-semibold text-mono-num text-gray-900 dark:text-white">
                      {{ formatTradeCurrency(executionSummary.totalVolume) }}
                    </div>
                  </div>
                  <div>
                    <div class="text-gray-500 dark:text-gray-400 text-xs">Total Commission</div>
                    <div class="font-semibold text-mono-num text-gray-900 dark:text-white">
                      {{ formatTradeCurrency(executionSummary.totalCommission) }}
                    </div>
                  </div>
                  <div>
                    <div class="text-gray-500 dark:text-gray-400 text-xs">Total Fees</div>
                    <div class="font-semibold text-mono-num text-gray-900 dark:text-white">
                      {{ formatTradeCurrency(executionSummary.totalFees) }}
                    </div>
                  </div>
                  <div>
                    <div class="text-gray-500 dark:text-gray-400 text-xs">Shares Held</div>
                    <div class="font-semibold text-mono-num text-gray-900 dark:text-white">
                      {{ formatQuantity(executionSummary.finalPosition) }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Tags -->
          <div v-if="trade.tags && trade.tags.length > 0" class="card">
            <div class="card-body">
              <h3 class="heading-card mb-4">Tags</h3>
              <div class="flex flex-wrap gap-2">
                <span
                  v-for="tag in trade.tags"
                  :key="tag"
                  class="badge bg-primary-100 text-primary-800 dark:bg-primary-900/20 dark:text-primary-400"
                >
                  {{ tag }}
                </span>
              </div>
            </div>
          </div>

          <!-- Trade Chart Visualization (Collapsible) -->
          <!-- Open trades chart too: the endpoint returns candles up to the
               present for them, and KLineTradeChart already renders an entry
               marker with no exit. -->
          <div v-if="trade.entry_time || trade.trade_date" class="card">
            <div class="card-body">
              <button
                @click="toggleChartSection"
                class="w-full flex items-center justify-between text-left"
              >
                <h3 class="heading-card">Chart Visualization</h3>
                <svg
                  class="h-5 w-5 text-gray-500 dark:text-gray-400 transition-transform duration-200"
                  :class="{ 'rotate-180': !chartSectionCollapsed }"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
                </svg>
              </button>
              <div v-show="!chartSectionCollapsed" class="mt-4">
                <TradeChartVisualization :trade-id="trade.id" />
              </div>
            </div>
          </div>

          <!-- Notes -->
          <div v-if="trade.notes" class="card">
            <div class="card-body">
              <h3 class="heading-card mb-4">Notes</h3>
              <p class="text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{{ trade.notes }}</p>
            </div>
          </div>

          <!-- TradingView Charts -->
          <TradeCharts
            v-if="trade.charts && trade.charts.length > 0"
            :trade-id="trade.id"
            :charts="trade.charts"
            :can-delete="trade.user_id === authStore.user?.id"
            @deleted="handleChartDeleted"
          />

          <!-- Trade Images -->
          <TradeImages
            :trade-id="trade.id"
            :images="trade.attachments || []"
            :can-delete="trade.user_id === authStore.user?.id"
            @deleted="handleImageDeleted"
          />

          <!-- Comments (Collapsible) -->
          <div class="card">
            <div class="card-body">
              <button
                @click="toggleCommentsSection"
                class="w-full flex items-center justify-between text-left"
              >
                <h3 class="heading-card">
                  Comments ({{ comments.length }})
                </h3>
                <svg
                  class="h-5 w-5 text-gray-500 dark:text-gray-400 transition-transform duration-200"
                  :class="{ 'rotate-180': !commentsSectionCollapsed }"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              <div v-show="!commentsSectionCollapsed" class="mt-4">
                <div v-if="loadingComments" class="flex justify-center py-8">
                  <div class="spinner spinner-md"></div>
                </div>

                <div v-else>
                  <div v-if="comments.length === 0" class="text-center py-8">
                    <ChatBubbleLeftIcon class="mx-auto h-12 w-12 text-gray-400" />
                    <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                      No comments yet. Be the first to comment!
                    </p>
                  </div>

                  <div v-else class="space-y-4 mb-6">
                    <div
                      v-for="comment in comments"
                    :key="comment.id"
                    class="bg-gray-50 dark:bg-gray-700 rounded-lg p-4"
                  >
                    <div class="flex items-start space-x-3">
                      <div class="flex-shrink-0">
                        <img
                          v-if="comment.avatar_url"
                          :src="comment.avatar_url"
                          :alt="comment.username"
                          class="h-8 w-8 rounded-full"
                        />
                        <div
                          v-else
                          class="h-8 w-8 rounded-full bg-primary-600 flex items-center justify-center"
                        >
                          <span class="text-xs font-medium text-white">
                            {{ comment.username.charAt(0).toUpperCase() }}
                          </span>
                        </div>
                      </div>
                      <div class="flex-1">
                        <div class="flex items-center justify-between">
                          <div class="flex items-center space-x-2">
                            <h4 class="heading-sub">
                              {{ comment.username }}
                            </h4>
                            <span class="text-xs text-gray-500 dark:text-gray-400">
                              {{ formatCommentDate(comment.created_at) }}
                              <span v-if="comment.edited_at" class="italic">(edited)</span>
                            </span>
                          </div>
                          <div v-if="comment.user_id === authStore.user?.id" class="flex items-center space-x-2">
                            <button
                              @click="startEditComment(comment)"
                              class="btn-link"
                            >
                              Edit
                            </button>
                            <button
                              @click="deleteTradeComment(comment.id)"
                              class="text-xs text-red-600 dark:text-red-400 hover:text-red-700 transition-colors"
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                        
                        <!-- Edit form or comment text -->
                        <div v-if="editingCommentId === comment.id" class="mt-2">
                          <textarea
                            v-model="editCommentText"
                            rows="3"
                            class="input w-full"
                            :disabled="submittingComment"
                            @keydown="handleEditKeydown"
                          ></textarea>
                          <div class="mt-2 flex justify-end space-x-2">
                            <button
                              @click="cancelEditComment"
                              class="btn-ghost btn-sm"
                            >
                              Cancel
                            </button>
                            <button
                              @click="saveEditComment(comment.id)"
                              :disabled="submittingComment || !editCommentText.trim()"
                              class="btn-primary btn-sm"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                        <p v-else class="mt-1 text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">
                          {{ comment.comment }}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Add Comment Form -->
                <form v-if="authStore.isAuthenticated" @submit.prevent="submitComment" class="mt-6">
                  <div>
                    <label for="comment" class="block text-sm font-medium text-gray-700 dark:text-gray-300">
                      Add a comment
                    </label>
                    <div class="mt-1">
                      <textarea
                        id="comment"
                        v-model="newComment"
                        rows="3"
                        class="input w-full"
                        placeholder="Share your thoughts..."
                        :disabled="submittingComment"
                        @keydown="handleCommentKeydown"
                      />
                    </div>
                  </div>
                  <div class="mt-4 flex justify-end">
                    <button
                      type="submit"
                      class="btn-primary"
                      :disabled="!newComment.trim() || submittingComment"
                    >
                      <span v-if="submittingComment">Posting...</span>
                      <span v-else>Post Comment</span>
                    </button>
                  </div>
                </form>
              </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Performance Summary. On phones the side column dissolves into the
             grid (display: contents) and the Performance card moves first, so
             the outcome shows before the instrument fields. -->
        <div class="contents lg:block lg:space-y-6">
          <div class="card order-first lg:order-none">
            <div class="card-body">
              <h3 class="heading-card mb-4">Performance</h3>
              <dl class="space-y-4">
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    Net P&L
                    <span v-if="!trade.exit_time && openUnrealizedPnL !== null" class="text-xs font-normal text-gray-400">(unrealized)</span>
                  </dt>
                  <dd class="mt-1 stat-value" :class="[
                    (trade.exit_time ? pnlClass(displayPnl) : pnlClass(openUnrealizedPnL))
                  ]">
                    <template v-if="trade.exit_time">{{ formatTradeCurrency(displayPnl) }}</template>
                    <template v-else-if="openUnrealizedPnL !== null">{{ formatTradeCurrency(openUnrealizedPnL) }}</template>
                    <template v-else>Open</template>
                  </dd>
                </div>
                <div v-if="trade.exit_time ? trade.pnl_percent : openUnrealizedPnLPercent !== null">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">P&L %</dt>
                  <dd class="mt-1 text-lg font-semibold" :class="[
                    pnlClass(trade.exit_time ? trade.pnl_percent : openUnrealizedPnLPercent)
                  ]">
                    <template v-if="trade.exit_time">{{ formatDecimal(Number(trade.pnl_percent), { digits: 1, showSign: true }) }}%</template>
                    <template v-else>{{ openUnrealizedPnLPercent > 0 ? '+' : '' }}{{ formatNumber(openUnrealizedPnLPercent) }}%</template>
                  </dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Price Change</dt>
                  <dd class="mt-1 text-sm" :class="String(calculateRiskReward()).startsWith('-') ? 'text-red-600 dark:text-red-400' : 'text-green-700 dark:text-green-400'">
                    {{ calculateRiskReward() }}
                  </dd>
                </div>
                <div>
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Entry Value</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white text-mono-num">
                    {{ formatTradeCurrency(trade.entry_price * trade.quantity * tradeValueMultiplier) }}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          <!-- Timeline -->
          <div class="card">
            <div class="card-body">
              <h3 class="heading-card mb-4">Timeline</h3>
              <dl class="space-y-3">
                <div v-if="trade.entry_time">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    Entry <span class="text-xs font-normal">({{ timezoneLabel }})</span>
                  </dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">
                    {{ formatDateTime(trade.entry_time) }}
                  </dd>
                </div>
                <div v-if="trade.exit_time">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                    Exit <span class="text-xs font-normal">({{ timezoneLabel }})</span>
                  </dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">
                    {{ formatDateTime(trade.exit_time) }}
                  </dd>
                </div>
                <div v-if="trade.exit_time && trade.entry_time">
                  <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">Duration</dt>
                  <dd class="mt-1 text-sm text-gray-900 dark:text-white">
                    {{ calculateDuration() }}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          <!-- News Section (Pro only) -->
          <div v-if="showProLock && trade.has_news && trade.news_events && trade.news_events.length > 0" class="card">
            <div class="card-body">
              <h3 class="heading-card">Breaking News</h3>
              <ProUpgradePrompt
                variant="compact"
                description="See the news and sentiment around this trade with TradeTally Pro."
              />
            </div>
          </div>
          <div v-else-if="isProUser && trade.has_news && trade.news_events && trade.news_events.length > 0" class="card">
            <div class="card-body">
              <div class="flex items-center justify-between mb-4">
                <h3 class="heading-card">Breaking News</h3>
                <span :class="tradeBadgeClass(newsBadgeTone(trade.news_sentiment))">
                  {{ trade.news_sentiment || 'neutral' }} sentiment
                </span>
              </div>
              
              <div class="space-y-4">
                <div v-for="(article, index) in trade.news_events" :key="index" 
                     class="py-3">
                  <div class="flex items-start justify-between">
                    <h4 class="heading-sub mb-2">
                      {{ article.headline }}
                    </h4>
                    <span class="flex-shrink-0 ml-2" :class="tradeBadgeClass(newsBadgeTone(article.sentiment))">
                      {{ article.sentiment }}
                    </span>
                  </div>
                  
                  <p v-if="article.summary" class="text-sm text-gray-600 dark:text-gray-400 mb-2 overflow-hidden" style="display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;">
                    {{ article.summary }}
                  </p>
                  
                  <div class="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>{{ article.source || 'Unknown Source' }}</span>
                    <span>{{ formatNewsDate(article.datetime) }}</span>
                  </div>
                  
                  <div class="mt-2">
                    <a v-if="article.url" 
                       :href="article.url" 
                       target="_blank" 
                       rel="noopener noreferrer"
                       class="inline-flex items-center text-xs text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300">
                      Read full article
                      <svg class="w-3 h-3 ml-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/>
                      </svg>
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else class="text-center py-12">
      <h3 class="heading-sub mt-2">Trade not found</h3>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
        The trade you're looking for doesn't exist or you don't have permission to view it.
      </p>
      <div class="mt-6">
        <router-link to="/trades" class="btn-primary">
          Back to Trades
        </router-link>
      </div>
    </div>
  </div>
</template>

<script setup>
import IBKRReconciliationStatus from '@/components/trades/IBKRReconciliationStatus.vue'
import ExcursionUnitSelect from '@/components/trades/ExcursionUnitSelect.vue'
import { useExcursionDisplay } from '@/composables/useExcursionDisplay'
import { pnlClass } from '@/utils/metricTone'
import { formatR } from '@/utils/rFormat'
import { formatDecimal, formatPercent } from '@/utils/formatters'
import { newsBadgeTone, tradeBadgeClass } from '@/utils/tradeBadges'
import { ref, watch, onMounted, onBeforeUnmount, nextTick, computed, reactive, defineAsyncComponent } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useTradesStore } from '@/stores/trades'
import { useNotification } from '@/composables/useNotification'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { format, formatDistanceToNow, formatDistance } from 'date-fns'
import { ChartPieIcon, DocumentIcon, ChatBubbleLeftIcon, SparklesIcon, ShareIcon, TrashIcon, PlayIcon, EllipsisHorizontalIcon, ExclamationTriangleIcon } from '@heroicons/vue/24/outline'
import ConfidenceMeter from '@/components/common/ConfidenceMeter.vue'
import { getTradeImportWarnings, importWarningsHeading, verdictLabel, verdictTone } from '@/utils/importWarnings'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useTradePriceFormatter } from '@/composables/useTradePriceFormatter'
import api from '@/services/api'
import { useAuthStore } from '@/stores/auth'
import StockLogo from '@/components/common/StockLogo.vue'
import { useSymbolMetadata } from '@/composables/useSymbolMetadata'
import TradeChartVisualization from '@/components/trades/TradeChartVisualization.vue'
import TradeImages from '@/components/trades/TradeImages.vue'
import TradeCharts from '@/components/trades/TradeCharts.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useProAccess } from '@/composables/useProAccess'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useAIStore } from '@/stores/ai'
import { isAITierRestricted } from '@/utils/aiAccess'
import { getTradeDateOnlyParts } from '@/utils/date'
import {
  consumeReloadScrollPosition,
  saveReloadScrollPosition,
} from '@/utils/reloadScrollPosition'

// Heavy, conditionally rendered components: load lazily to keep them out of the route chunk
const TradeShareCard = defineAsyncComponent(() => import('@/components/trades/TradeShareCard.vue'))
const TradeAllocationModal = defineAsyncComponent(() => import('@/components/trades/TradeAllocationModal.vue'))
const AIConversationPanel = defineAsyncComponent(() => import('@/components/ai/AIConversationPanel.vue'))
const AIReportRenderer = defineAsyncComponent(() => import('@/components/ai/AIReportRenderer.vue'))

const route = useRoute()
const router = useRouter()
const tradesStore = useTradesStore()
const authStore = useAuthStore()
const aiStore = useAIStore()
const { showSuccess, showError, showConfirmation, showDangerConfirmation } = useNotification()
const { formatDateTime: formatDateTimeTz, formatTime: formatTimeTz, timezoneLabel } = useUserTimezone()
const { formatCurrency, currencySymbol, formatSignedCurrency } = useCurrencyFormatter()
const { formatTradePrice } = useTradePriceFormatter()

function reloadScrollStorageKey() {
  return `trade_detail_scroll:${route.params.id}`
}

function saveTradeDetailScroll(event) {
  if (event?.persisted) return
  saveReloadScrollPosition(
    window.sessionStorage,
    reloadScrollStorageKey(),
    window.scrollY
  )
}

async function restoreTradeDetailScroll(scroll_y) {
  if (!Number.isFinite(scroll_y)) return
  await nextTick()
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      window.scrollTo({ top: scroll_y, left: 0, behavior: 'auto' })
    })
  })
}

function getTradeCurrency() {
  // Server converts detail amounts to the display currency (see list view);
  // rows it could not convert keep their own effective_currency.
  return (trade.value?.effective_currency || tradesStore.tradesCurrency || 'USD').toUpperCase()
}

function formatTradeCurrency(value, options = {}) {
  return formatCurrency(value, { ...options, currency: getTradeCurrency() })
}

function formatTradeSignedCurrency(value, options = {}) {
  return formatSignedCurrency(value, { ...options, currency: getTradeCurrency() })
}

function formatTargetPrice(target, index) {
  return formatTradePrice({
    ...target,
    native_prices: trade.value?.native_prices?.take_profit_targets?.[index],
    price_currency: trade.value?.price_currency,
    effective_currency: getTradeCurrency()
  }, 'price')
}

const { formatExcursionValue } = useExcursionDisplay((value, current_trade) =>
  formatCurrency(value, { currency: getTradeCurrency() }))

const loading = ref(true)
const initialLoading = ref(true)
const trade = ref(null)
const allocationEnabled = ref(false)
const allocationGroups = ref([])
const tradeAllocations = ref([])
const showAllocationModal = ref(false)

const { metadataBySymbol, normalizeSymbol } = useSymbolMetadata(computed(() => trade.value?.symbol || ''))
const symbolCompanyName = computed(() => {
  const symbol = normalizeSymbol(trade.value?.symbol || '')
  return symbol ? (metadataBySymbol[symbol]?.companyName || null) : null
})

// True only for the trade's owner. Guests/other users viewing a public trade get
// a read-only view: owner actions and owner-only data fetches are skipped.
const isOwner = computed(() => !!authStore.user && !!trade.value && trade.value.user_id === authStore.user.id)
const showMoreActions = ref(false)
const showIncompleteDetails = ref(false)
const moreActionsRef = ref(null)
// Close the phone action menu on any click outside it or on Escape.
function onMoreActionsPointer(event) {
  if (!moreActionsRef.value?.contains(event.target)) showMoreActions.value = false
}
function onMoreActionsKey(event) {
  if (event.key === 'Escape') showMoreActions.value = false
}
watch(showMoreActions, open => {
  const method = open ? 'addEventListener' : 'removeEventListener'
  document[method]('click', onMoreActionsPointer, true)
  document[method]('keydown', onMoreActionsKey)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onMoreActionsPointer, true)
  document.removeEventListener('keydown', onMoreActionsKey)
})
// Notional at entry: options carry contract_size, futures point_value.
const expiredUnsettled = computed(() => {
  const t = trade.value
  if (t?.instrument_type !== 'option' || !t.expiration_date || t.exit_time) return false
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
  return String(t.expiration_date).slice(0, 10) < today
})
const tradeValueMultiplier = computed(() => {
  const t = trade.value
  if (!t) return 1
  if (t.instrument_type === 'option' && Number(t.contract_size) > 0) return Number(t.contract_size)
  if (t.instrument_type === 'future' && Number(t.point_value) > 0) return Number(t.point_value)
  return 1
})

const importWarnings = computed(() => getTradeImportWarnings(trade.value))
const dismissingImportWarnings = ref(false)
async function dismissImportWarnings() {
  if (!trade.value?.id || dismissingImportWarnings.value) return
  dismissingImportWarnings.value = true
  try {
    await api.delete(`/trades/${trade.value.id}/import-warnings`)
    trade.value = { ...trade.value, import_warnings: null }
  } catch (err) {
    console.error('Failed to dismiss import warnings:', err)
  } finally {
    dismissingImportWarnings.value = false
  }
}
const allocationModalGroups = computed(() => {
  const byId = new Map(allocationGroups.value.map((group) => [group.id, group]))
  for (const allocation of tradeAllocations.value) {
    if (!byId.has(allocation.allocation_group_id)) {
      byId.set(allocation.allocation_group_id, {
        id: allocation.allocation_group_id,
        name: `${allocation.allocation_group_name} (archived)`,
        color: allocation.allocation_group_color,
        archived: true
      })
    }
  }
  return Array.from(byId.values())
})

function formatAllocationPercent(ratio) {
  return `${(Number(ratio || 0) * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%`
}

const DETAIL_META_CACHE_TTL_MS = 60 * 1000
const detailMetaCache = {
  userId: null,
  playbooks: null,
  playbooksAt: 0,
  qualityProfiles: null,
  qualityProfilesAt: 0,
  allocationGroups: null,
  allocationGroupsAt: 0
}

function syncDetailMetaCacheUser() {
  const uid = authStore.user?.id ?? null
  if (uid && detailMetaCache.userId !== uid) {
    detailMetaCache.userId = uid
    detailMetaCache.playbooks = null
    detailMetaCache.playbooksAt = 0
    detailMetaCache.qualityProfiles = null
    detailMetaCache.qualityProfilesAt = 0
    detailMetaCache.allocationGroups = null
    detailMetaCache.allocationGroupsAt = 0
  }
  return uid
}

async function loadTradeAllocationFeature() {
  if (!isOwner.value) return
  const uid = syncDetailMetaCacheUser()
  try {
    const cachedSettings = authStore.user?.settings
    if (cachedSettings && (cachedSettings.trade_allocations_enabled !== undefined || cachedSettings.tradeAllocationsEnabled !== undefined)) {
      allocationEnabled.value = (cachedSettings.trade_allocations_enabled ?? cachedSettings.tradeAllocationsEnabled) === true
    } else {
      const settingsResponse = await api.get('/settings')
      allocationEnabled.value = settingsResponse.data?.settings?.tradeAllocationsEnabled === true
    }
    if (!allocationEnabled.value) return

    const hasFreshGroups = uid && detailMetaCache.allocationGroupsAt > 0 && Date.now() - detailMetaCache.allocationGroupsAt < DETAIL_META_CACHE_TTL_MS
    const [groupsResponse, allocationsResponse] = await Promise.all([
      hasFreshGroups ? Promise.resolve({ data: { groups: detailMetaCache.allocationGroups } }) : api.get('/trade-allocations/groups'),
      api.get(`/trade-allocations/trades/${trade.value.id}`)
    ])
    allocationGroups.value = groupsResponse.data.groups || []
    if (uid && !hasFreshGroups) {
      detailMetaCache.allocationGroups = allocationGroups.value
      detailMetaCache.allocationGroupsAt = Date.now()
    }
    tradeAllocations.value = allocationsResponse.data.allocations || []
  } catch (error) {
    console.error('Failed to load trade allocations:', error)
  }
}

function handleAllocationSaved(result) {
  tradeAllocations.value = result.allocations || []
  showSuccess('Success', tradeAllocations.value.length > 0 ? 'Trade allocation saved' : 'Trade allocation cleared')
}
const calculatingQuality = ref(false)
const splittingTrade = ref(false)
const splitMode = ref(false)
const selectedExecutions = ref(new Set())
const playbooks = ref([])
const adherencePlaybooks = computed(() => playbooks.value.filter(playbook => playbook.reviewMode !== 'score'))
const manualGradingProfiles = computed(() => playbooks.value.filter(playbook => playbook.reviewMode === 'score'))
const adherencePlaybookOptions = computed(() =>
  adherencePlaybooks.value.map(playbook => ({
    value: playbook.id,
    label: `${playbook.name}${playbook.isActive === false ? ' (Archived)' : ''}`,
    disabled: playbook.isActive === false && playbook.id !== trade.value?.playbookId
  }))
)
const manualGradingProfileOptions = computed(() =>
  manualGradingProfiles.value.map(playbook => ({
    value: playbook.id,
    label: `${playbook.name}${playbook.isActive === false ? ' (Archived)' : ''}`,
    disabled: playbook.isActive === false && playbook.id !== trade.value?.manualGradingProfileId
  }))
)
const loadingPlaybooks = ref(false)
const savingAdherenceReview = ref(false)
const savingManualGradingReview = ref(false)
const showAIPanel = ref(false)
const aiPanelRef = ref(null)
const showShareCard = ref(false)
const storedAIAnalyses = ref([])
const storedAIExpanded = ref(false)
const loadingStoredAIAnalyses = ref(false)
const clearingStoredAIAnalyses = ref(false)
const deletingStoredAIAnalysisId = ref(null)
const selectedAdherencePlaybookId = ref('')
const selectedManualGradingProfileId = ref('')
const adherenceReviewForm = reactive({
  checklistResponses: [],
  followedPlan: '',
  reviewNotes: ''
})
const manualGradingReviewForm = reactive({
  checklistResponses: [],
  reviewNotes: ''
})

const { isProUser, showProLock } = useProAccess()
const isPlaybookFeatureAvailable = isProUser

const selectedAdherencePlaybook = computed(() => {
  return adherencePlaybooks.value.find(playbook => playbook.id === selectedAdherencePlaybookId.value) || null
})

const selectedManualGradingProfile = computed(() => {
  return manualGradingProfiles.value.find(playbook => playbook.id === selectedManualGradingProfileId.value) || null
})

const selectedAdherenceReview = computed(() => {
  const review = trade.value?.playbookAdherenceReview
  if (!review || review.playbookId !== selectedAdherencePlaybookId.value) {
    return null
  }
  return review
})

const selectedManualGradingReview = computed(() => {
  const review = trade.value?.manualGradingReview
  if (!review || review.playbookId !== selectedManualGradingProfileId.value) {
    return null
  }
  return review
})

function getReviewCompletion(playbook, reviewForm) {
  const total = reviewForm.checklistResponses.length
  if (!playbook) {
    return { label: 'No profile selected' }
  }

  if (playbook.reviewMode === 'score') {
    const scored = reviewForm.checklistResponses.filter(item => Number(item.score) > 0).length
    return { label: `${scored}/${total} criteria scored` }
  }

  const checked = reviewForm.checklistResponses.filter(item => item.checked).length
  return { label: `${checked}/${total} items checked` }
}

const storedAIResponseCount = computed(() => {
  return storedAIAnalyses.value.reduce((sum, analysis) => sum + (analysis.response_count || 0), 0)
})

// Helper function to safely get numeric score value
const getScore = (value) => {
  if (value === null || value === undefined) return 0
  return Number(value)
}

// Helper function to safely format float value
const formatFloat = (value) => {
  if (value === null || value === undefined || value === 0) return 'N/A'
  const num = Number(value)
  if (isNaN(num)) return 'N/A'
  return formatDecimal(num) + 'M'
}

// User's quality grading weights, for the breakdown display (defaults until fetched)
// Quality weight profiles, for showing each metric's configured weight
const qualityProfiles = ref(null)

async function fetchQualityWeights() {
  const uid = syncDetailMetaCacheUser()
  if (uid && detailMetaCache.qualityProfilesAt > 0 && Date.now() - detailMetaCache.qualityProfilesAt < DETAIL_META_CACHE_TTL_MS) {
    qualityProfiles.value = detailMetaCache.qualityProfiles
    return
  }
  try {
    const response = await api.get('/users/quality-weights')
    qualityProfiles.value = response.data.profiles || { stock: response.data.qualityWeights }
    if (uid) {
      detailMetaCache.qualityProfiles = qualityProfiles.value
      detailMetaCache.qualityProfilesAt = Date.now()
    }
  } catch (error) {
    console.error('Error fetching quality weights:', error)
  }
}

// Helper: build a breakdown row from stored metric fields
function buildQualityRow(m, { key, label, weight, valueField, scoreField, format }) {
  const raw = m[valueField]
  const rawScore = m[scoreField]
  return {
    key,
    label,
    weight,
    raw,
    rawScore,
    display: raw != null ? format(raw) : 'N/A',
    excluded: raw == null || rawScore == null,
    score: getScore(rawScore)
  }
}

const qualityBreakdown = computed(() => {
  const m = trade.value?.qualityMetrics
  if (!m) return []

  // Resolve the grading profile (stored on the metrics; legacy rows are stock)
  const profileType = m.profile === 'option' ? 'option' : 'stock'
  const w = qualityProfiles.value?.[profileType] || {}

  const signedPct = (v) => formatDecimal(Number(v), { digits: 1, showSign: true }) + '%'

  if (profileType === 'option') {
    return [
      { key: 'newsSentiment', label: 'News Sentiment', weight: w.news ?? 25, valueField: 'newsSentiment', scoreField: 'newsSentimentScore', format: v => formatDecimal(Number(v)) },
      { key: 'gap', label: 'Underlying Gap', weight: w.gap ?? 15, valueField: 'gap', scoreField: 'gapScore', format: signedPct },
      { key: 'relativeVolume', label: 'Underlying Relative Volume', weight: w.relativeVolume ?? 15, valueField: 'relativeVolume', scoreField: 'relativeVolumeScore', format: v => formatDecimal(Number(v), { digits: 1 }) + 'x' },
      { key: 'dte', label: 'Days to Expiration', weight: w.dte ?? 25, valueField: 'dte', scoreField: 'dteScore', format: v => `${Number(v)} day${Number(v) === 1 ? '' : 's'}` },
      { key: 'moneyness', label: 'Strike Distance (Moneyness)', weight: w.moneyness ?? 20, valueField: 'moneyness', scoreField: 'moneynessScore', format: v => `${signedPct(v)} ITM` }
    ].map(def => buildQualityRow(m, def))
  }

  return [
    { key: 'newsSentiment', label: 'News Sentiment', weight: w.news ?? 30, valueField: 'newsSentiment', scoreField: 'newsSentimentScore', format: v => formatDecimal(Number(v)) },
    { key: 'gap', label: 'Gap from Previous Close', weight: w.gap ?? 20, valueField: 'gap', scoreField: 'gapScore', format: signedPct },
    { key: 'relativeVolume', label: 'Relative Volume', weight: w.relativeVolume ?? 20, valueField: 'relativeVolume', scoreField: 'relativeVolumeScore', format: v => formatDecimal(Number(v), { digits: 1 }) + 'x' },
    { key: 'float', label: 'Float (Shares Outstanding)', weight: w.float ?? 15, valueField: 'float', scoreField: 'floatScore', format: v => formatFloat(v) },
    { key: 'priceRange', label: 'Price Range', weight: w.priceRange ?? 15, valueField: 'price', scoreField: 'priceScore', format: v => formatCurrency(v) }
  ].map(def => buildQualityRow(m, def))
})

const hasExcludedQualityMetrics = computed(() => qualityBreakdown.value.some(metric => metric.excluded))

// Comments state
const comments = ref([])
const loadingComments = ref(false)
const newComment = ref('')
const submittingComment = ref(false)
const editingCommentId = ref(null)
const editCommentText = ref('')
const apiBaseUrl = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '')

// Collapsible section state (persisted to localStorage)
const chartSectionCollapsed = ref(localStorage.getItem('tradeDetail_chartCollapsed') === 'true')
const commentsSectionCollapsed = ref(localStorage.getItem('tradeDetail_commentsCollapsed') === 'true')

function toggleChartSection() {
  chartSectionCollapsed.value = !chartSectionCollapsed.value
  localStorage.setItem('tradeDetail_chartCollapsed', chartSectionCollapsed.value.toString())
}

function toggleCommentsSection() {
  commentsSectionCollapsed.value = !commentsSectionCollapsed.value
  localStorage.setItem('tradeDetail_commentsCollapsed', commentsSectionCollapsed.value.toString())
}

// Non-Pro accounts may still have a monthly AI credit allowance, so the
// Pro badge and upgrade prompt wait for /ai/credits instead of assuming
// AI is Pro only.
const aiCreditsChecked = ref(false)
const aiAnalysisLocked = computed(() =>
  showProLock.value && aiCreditsChecked.value && isAITierRestricted(aiStore.credits)
)
const hasAITradeAccess = computed(() =>
  isProUser.value || (showProLock.value && aiCreditsChecked.value && !aiAnalysisLocked.value)
)
let aiCreditsRequested = false
watch(showProLock, async locked => {
  if (!locked || aiCreditsRequested) return
  aiCreditsRequested = true
  try {
    await aiStore.fetchCredits()
  } catch (error) {
    // The panel reports its own credit errors; don't lock the user out here.
    console.error('[TRADE DETAIL] Failed to load AI credits:', error)
  } finally {
    aiCreditsChecked.value = true
  }
}, { immediate: true })

function toggleAIPanel() {
  aiStore.enter(`trade:${trade.value.id}`)
  showAIPanel.value = !showAIPanel.value
  aiStore.setPanelOpen(showAIPanel.value)
}

// Reopen the panel for an analysis that was left running, finished while the
// user was elsewhere, or was still open when they left this trade.
async function resumeAIPanel() {
  aiStore.enter(`trade:${trade.value.id}`)
  if (await aiStore.resume()) showAIPanel.value = true
}

// Answers can arrive long after the panel asked, or while it is hidden.
watch(() => aiStore.generating, (generating, was_generating) => {
  if (was_generating && !generating) loadStoredAIAnalyses()
})

// Load a stored analysis into the live panel so the user can keep asking
// questions; the backend reopens expired sessions with fresh market data.
async function continueStoredAIAnalysis(analysis) {
  if (!analysis?.id || aiStore.generating) return
  try {
    await aiStore.loadSession(analysis.id)
    aiStore.setPanelOpen(true)
    showAIPanel.value = true
    await nextTick()
    aiPanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  } catch (error) {
    showError('Error', 'Could not load that AI analysis')
  }
}

// Computed property to check if quality calculation is incomplete
const hasIncompleteQuality = computed(() => {
  if (!trade.value || !trade.value.qualityMetrics) {
    return false
  }

  const metrics = trade.value.qualityMetrics

  // Check if any of the key metrics are null or undefined
  const hasNullMetrics =
    metrics.newsSentiment === null || metrics.newsSentiment === undefined ||
    metrics.gap === null || metrics.gap === undefined ||
    metrics.relativeVolume === null || metrics.relativeVolume === undefined ||
    metrics.float === null || metrics.float === undefined ||
    metrics.price === null || metrics.price === undefined

  return hasNullMetrics
})

function buildChecklistResponses(playbook, existingReview = null) {
  const storedResponses = new Map(
    (existingReview?.checklistResponses || []).map(response => [response.checklistItemId, response])
  )

  return (playbook?.checklistItems || []).map(item => ({
    checklistItemId: item.id,
    label: item.label,
    checked: storedResponses.get(item.id)?.checked === true,
    score: Number(storedResponses.get(item.id)?.score ?? 0),
    isRequired: item.isRequired === true,
    weight: item.weight ?? 1
  }))
}

function syncReviewForm(playbook, review, form, includeFollowedPlan = false) {
  if (!playbook) {
    form.checklistResponses = []
    if (includeFollowedPlan && 'followedPlan' in form) {
      form.followedPlan = ''
    }
    form.reviewNotes = ''
    return
  }

  form.checklistResponses = buildChecklistResponses(playbook, review)
  if (includeFollowedPlan && 'followedPlan' in form) {
    form.followedPlan = review?.followedPlan === true ? 'true' : review?.followedPlan === false ? 'false' : ''
  }
  form.reviewNotes = review?.reviewNotes || ''
}

function syncAdherenceReviewForm() {
  syncReviewForm(selectedAdherencePlaybook.value, selectedAdherenceReview.value, adherenceReviewForm, true)
}

function syncManualGradingReviewForm() {
  syncReviewForm(selectedManualGradingProfile.value, selectedManualGradingReview.value, manualGradingReviewForm, false)
}

async function loadPlaybooks() {
  if (!isPlaybookFeatureAvailable.value) {
    playbooks.value = []
    selectedAdherencePlaybookId.value = ''
    selectedManualGradingProfileId.value = ''
    syncAdherenceReviewForm()
    syncManualGradingReviewForm()
    return
  }

  const uid = syncDetailMetaCacheUser()
  try {
    loadingPlaybooks.value = true
    if (uid && detailMetaCache.playbooksAt > 0 && Date.now() - detailMetaCache.playbooksAt < DETAIL_META_CACHE_TTL_MS) {
      playbooks.value = detailMetaCache.playbooks
    } else {
      const response = await api.get('/playbooks', { params: { includeArchived: true } })
      playbooks.value = response.data.playbooks || []
      if (uid) {
        detailMetaCache.playbooks = playbooks.value
        detailMetaCache.playbooksAt = Date.now()
      }
    }

    if (trade.value?.playbookAdherenceReview?.playbookId) {
      selectedAdherencePlaybookId.value = trade.value.playbookAdherenceReview.playbookId
    } else if (trade.value?.suggestedPlaybookId && adherencePlaybooks.value.some(playbook => playbook.id === trade.value.suggestedPlaybookId)) {
      selectedAdherencePlaybookId.value = trade.value.suggestedPlaybookId
    } else if (selectedAdherencePlaybookId.value && adherencePlaybooks.value.some(playbook => playbook.id === selectedAdherencePlaybookId.value)) {
      selectedAdherencePlaybookId.value = selectedAdherencePlaybookId.value
    } else {
      selectedAdherencePlaybookId.value = ''
    }

    if (trade.value?.manualGradingReview?.playbookId) {
      selectedManualGradingProfileId.value = trade.value.manualGradingReview.playbookId
    } else if (
      trade.value?.suggestedManualGradingProfileId
      && manualGradingProfiles.value.some(playbook => playbook.id === trade.value.suggestedManualGradingProfileId)
    ) {
      selectedManualGradingProfileId.value = trade.value.suggestedManualGradingProfileId
    } else if (
      selectedManualGradingProfileId.value
      && manualGradingProfiles.value.some(playbook => playbook.id === selectedManualGradingProfileId.value)
    ) {
      selectedManualGradingProfileId.value = selectedManualGradingProfileId.value
    } else {
      selectedManualGradingProfileId.value = ''
    }

    syncAdherenceReviewForm()
    syncManualGradingReviewForm()
  } catch (error) {
    console.error('Failed to load profiles:', error)
    showError('Error', 'Failed to load profiles')
  } finally {
    loadingPlaybooks.value = false
  }
}

function onAdherencePlaybookChange() {
  syncAdherenceReviewForm()
}

function onManualGradingProfileChange() {
  syncManualGradingReviewForm()
}

async function saveTradeReview(reviewType) {
  const isManualGrading = reviewType === 'manual_grading'
  const selectedPlaybookId = isManualGrading ? selectedManualGradingProfileId.value : selectedAdherencePlaybookId.value
  const selectedPlaybook = isManualGrading ? selectedManualGradingProfile.value : selectedAdherencePlaybook.value
  const reviewForm = isManualGrading ? manualGradingReviewForm : adherenceReviewForm
  const savingRef = isManualGrading ? savingManualGradingReview : savingAdherenceReview

  if (!trade.value?.id || !selectedPlaybookId) {
    showError('Validation', `Select a ${isManualGrading ? 'manual grading profile' : 'playbook'} before saving`)
    return
  }

  const isScoreMode = selectedPlaybook?.reviewMode === 'score'
  if (isScoreMode) {
    const invalidScore = reviewForm.checklistResponses.some(item => {
      const score = Number(item.score)
      return !Number.isFinite(score) || score < 0 || score > 5
    })
    if (invalidScore) {
      showError('Validation', 'Criterion scores must be between 0 and 5')
      return
    }
  }

  try {
    savingRef.value = true
    const response = await api.put(`/playbooks/trades/${trade.value.id}/review`, {
      playbookId: selectedPlaybookId,
      checklistResponses: reviewForm.checklistResponses.map(item => ({
        checklistItemId: item.checklistItemId,
        ...(isScoreMode
          ? { score: Number(item.score) || 0 }
          : { checked: item.checked === true })
      })),
      followedPlan: isManualGrading
        ? null
        : reviewForm.followedPlan === ''
          ? null
          : reviewForm.followedPlan === 'true',
      reviewNotes: reviewForm.reviewNotes?.trim() || null
    })

    if (isManualGrading) {
      trade.value.manualGradingReview = response.data.review
      trade.value.manualGradingProfileId = response.data.review.playbookId
      trade.value.suggestedManualGradingProfile = null
      trade.value.suggestedManualGradingProfileId = null
      syncManualGradingReviewForm()
      showSuccess('Success', 'Manual grading saved')
    } else {
      trade.value.playbookId = response.data.review.playbookId
      trade.value.playbookReview = response.data.review
      trade.value.playbookAdherenceReview = response.data.review
      trade.value.suggestedPlaybook = null
      trade.value.suggestedPlaybookId = null
      syncAdherenceReviewForm()
      showSuccess('Success', 'Playbook review saved')
    }
  } catch (error) {
    console.error(`Failed to save ${reviewType} review:`, error)
    showError('Error', error.response?.data?.error || `Failed to save ${isManualGrading ? 'manual grading' : 'playbook review'}`)
  } finally {
    savingRef.value = false
  }
}

// Ref to track if chart image failed to load
const chartImageFailed = ref(false)

// Computed property to extract TradingView snapshot image URL
const tradingViewImageUrl = computed(() => {
  if (chartImageFailed.value) return null

  const chartUrl = trade.value?.chart_url || trade.value?.chartUrl
  if (!chartUrl) return null

  // TradingView snapshot URLs: https://www.tradingview.com/x/ABCD1234/
  // Proxy image through backend to avoid intermittent cross-origin blocking
  const snapshotMatch = chartUrl.match(/tradingview\.com\/x\/([a-zA-Z0-9]+)/i)
  if (snapshotMatch) {
    return `${apiBaseUrl}/trades/tradingview/snapshot/${snapshotMatch[1]}`
  }

  // If it's already a direct image URL, use it
  if (chartUrl.match(/\.(png|jpg|jpeg|gif|webp)(\?.*)?$/i)) {
    return chartUrl
  }

  return null
})

// Dumb mapper: read engine-stamped realized_pnl off each execution.
// trade.pnl is canonical (= SUM of realized_pnl); displayPnl is just trade.pnl.
const processedExecutions = computed(() => {
  if (!trade.value) return []

  const isOption = trade.value.instrument_type === 'option'
  const isFuture = trade.value.instrument_type === 'future'
  const contractSize = isOption ? (trade.value.contract_size || 100) : 1
  const pointValue = isFuture ? (trade.value.point_value || 1) : 1
  const valueMultiplier = isFuture ? pointValue : contractSize
  const tradeSide = trade.value.side

  if (!Array.isArray(trade.value.executions) || trade.value.executions.length === 0) {
    const quantity = parseFloat(trade.value.quantity) || 0
    const entryPrice = parseFloat(trade.value.entry_price) || 0
    const rawExitPrice = trade.value.exit_price
    const exitPrice = rawExitPrice != null && rawExitPrice !== '' ? parseFloat(rawExitPrice) : null
    const commission = parseFloat(trade.value.commission) || 0
    const fees = parseFloat(trade.value.fees) || 0

    let grossPnl = null
    let netPnl = null
    if (exitPrice != null && quantity > 0) {
      grossPnl = tradeSide === 'short'
        ? (entryPrice - exitPrice) * quantity * valueMultiplier
        : (exitPrice - entryPrice) * quantity * valueMultiplier
      netPnl = grossPnl - commission - fees
    }

    return [{
      native_prices: trade.value.native_prices,
      price_currency: trade.value.price_currency,
      side: tradeSide,
      action: tradeSide,
      quantity,
      entryPrice,
      exitPrice,
      entryTime: trade.value.entry_time,
      exitTime: trade.value.exit_time || null,
      commission,
      fees,
      grossPnl,
      netPnl,
      pnl: netPnl ?? (trade.value.pnl ?? 0)
    }]
  }

  const executions = trade.value.executions
  const isGroupedFormat = executions.some((e) =>
    e && (e.entryPrice !== undefined || e.entry_price !== undefined || e.entryTime !== undefined || e.entry_time !== undefined)
  )

  let runningPosition = 0
  return executions.map((execution, execution_index) => {
    if (!execution) {
      return { action: 'N/A', quantity: 0, price: 0, value: 0, commission: 0, fees: 0, runningPosition: 0, avgCost: null, datetime: null, grossPnl: null, netPnl: null, pnl: null }
    }

    const native_prices = trade.value.native_prices?.executions?.[execution_index]
    const price_currency = trade.value.price_currency
    const quantity = parseFloat(execution.quantity) || 0
    const commission = parseFloat(execution.commission) || 0
    const fees = parseFloat(execution.fees) || 0
    const realizedPnl = execution.realized_pnl != null ? parseFloat(execution.realized_pnl) : null

    if (isGroupedFormat) {
      const entryPrice = parseFloat(execution.entryPrice ?? execution.entry_price) || 0
      const executionExitTime = execution.exitTime ?? execution.exit_time
      const rawExit = execution.exitPrice
        ?? execution.exit_price
        ?? (executionExitTime && Number(trade.value.exit_price) === 0 ? 0 : null)
      const exitPrice = rawExit != null ? parseFloat(rawExit) : null
      const grossPnl = execution.gross_realized_pnl != null
        ? parseFloat(execution.gross_realized_pnl)
        : (exitPrice != null && quantity > 0)
          ? (tradeSide === 'short' ? (entryPrice - exitPrice) * quantity * valueMultiplier : (exitPrice - entryPrice) * quantity * valueMultiplier)
          : null

      return {
        ...execution,
        native_prices,
        price_currency,
        action: execution.side || tradeSide,
        quantity,
        price: entryPrice,
        value: quantity * entryPrice * valueMultiplier,
        commission,
        fees,
        datetime: execution.entryTime ?? execution.entry_time,
        runningPosition: 0,
        avgCost: entryPrice,
        entryPrice,
        exitPrice,
        entryTime: execution.entryTime ?? execution.entry_time,
        exitTime: executionExitTime,
        grossPnl,
        netPnl: realizedPnl ?? (grossPnl != null ? grossPnl - commission - fees : null),
        pnl: realizedPnl ?? (grossPnl != null ? grossPnl - commission - fees : null)
      }
    }

    const action = execution.action || execution.side || 'unknown'
    const price = parseFloat(execution.price) || parseFloat(execution.entryPrice) || parseFloat(execution.entry_price) || parseFloat(execution.exitPrice) || parseFloat(execution.exit_price) || 0
    const value = quantity * price * valueMultiplier
    const datetime = execution.datetime || execution.entry_time
    const isOpening = (tradeSide === 'long' && (action === 'buy' || action === 'long')) ||
                      (tradeSide === 'short' && (action === 'sell' || action === 'short'))

    if (action === 'buy' || action === 'long') runningPosition += quantity
    else if (action === 'sell' || action === 'short') runningPosition -= quantity

    return {
      ...execution,
      price_currency,
      native_prices: native_prices ? {
        entry_price: native_prices.entry_price ?? (isOpening ? native_prices.price : null),
        exit_price: native_prices.exit_price ?? (isOpening ? null : native_prices.price)
      } : undefined,
      action,
      quantity,
      price,
      value,
      commission,
      fees,
      datetime,
      runningPosition,
      avgCost: isOpening ? price : null,
      entryPrice: execution.entryPrice ?? execution.entry_price ?? (isOpening ? price : null),
      exitPrice: execution.exitPrice ?? execution.exit_price ?? (isOpening ? null : price),
      entryTime: execution.entryTime ?? execution.entry_time ?? (isOpening ? datetime : null),
      exitTime: execution.exitTime ?? execution.exit_time ?? (isOpening ? null : datetime),
      grossPnl: null,
      netPnl: realizedPnl,
      pnl: realizedPnl ?? (execution.pnl ?? execution.p_l ?? execution.profit_loss ?? null)
    }
  })
})

const displayPnl = computed(() => trade.value?.pnl ?? null)

// Open option positions can have a user-entered current premium stored by the
// dashboard's Open Positions table (localStorage key matches DashboardView).
// Read it here so the trade detail surfaces the same unrealized P&L instead of
// just showing "Open".
const manualOptionPrice = computed(() => {
  if (!trade.value) return null
  const isOption = trade.value.instrument_type === 'option'
  const isOpen = !trade.value.exit_time
  if (!isOption || !isOpen) return null
  try {
    const stored = localStorage.getItem('tradetally_manual_option_prices')
    if (!stored) return null
    const map = JSON.parse(stored)
    const price = map[trade.value.symbol]
    return typeof price === 'number' && !Number.isNaN(price) ? price : null
  } catch (e) {
    return null
  }
})

const openOptionUnrealizedPnL = computed(() => {
  if (manualOptionPrice.value === null) return null
  const t = trade.value
  if (!t) return null
  const quantity = Number(t.quantity || 0)
  const multiplier = Number(t.contract_size || 100)
  const entryPrice = Number(t.entry_price || 0)
  if (!quantity || !entryPrice) return null
  const currentValue = manualOptionPrice.value * quantity * multiplier
  const entryValue = entryPrice * quantity * multiplier
  return t.side === 'short' ? entryValue - currentValue : currentValue - entryValue
})

const openOptionUnrealizedPnLPercent = computed(() => {
  if (openOptionUnrealizedPnL.value === null) return null
  const t = trade.value
  const entryValue = Number(t.entry_price || 0) * Number(t.quantity || 0) * Number(t.contract_size || 100)
  if (!entryValue) return null
  return (openOptionUnrealizedPnL.value / entryValue) * 100
})

// Unrealized P&L for ANY open position. Stocks/futures use the live quote the
// backend now attaches (trade.unrealizedPnl / currentPrice); options use the
// manually-entered premium from the dashboard's Open Positions table.
// A missing quote arrives as null, and Number(null) is 0: keep it unknown so
// the page says "Open" instead of a zero gain.
const quotedNumber = (value) => {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const openCurrentPrice = computed(() => {
  const t = trade.value
  if (!t || t.exit_time) return null
  if (t.instrument_type === 'option') return manualOptionPrice.value
  const p = Number(t.currentPrice ?? t.current_price)
  return Number.isFinite(p) && p > 0 ? p : null
})

const openUnrealizedPnL = computed(() => {
  const t = trade.value
  if (!t || t.exit_time) return null
  if (t.instrument_type === 'option') return openOptionUnrealizedPnL.value
  return quotedNumber(t.unrealizedPnl)
})

const openUnrealizedPnLPercent = computed(() => {
  const t = trade.value
  if (!t || t.exit_time) return null
  if (t.instrument_type === 'option') return openOptionUnrealizedPnLPercent.value
  return quotedNumber(t.unrealizedPnlPercent)
})

const executionSummary = computed(() => {
  if (!processedExecutions.value || !Array.isArray(processedExecutions.value)) return {
    totalVolume: 0,
    totalShareQuantity: 0,
    totalCommission: 0,
    totalFees: 0,
    finalPosition: 0
  }

  // Options trade in contract_size units, futures in point_value units.
  const valueMultiplier = trade.value.instrument_type === 'option'
    ? (Number(trade.value.contract_size) || 100)
    : tradeValueMultiplier.value

  let totalVolume = 0
  let totalShareQuantity = 0
  let totalCommission = 0
  let totalFees = 0
  let finalPosition = 0

  processedExecutions.value.forEach(execution => {
    if (!execution) return

    const quantity = parseFloat(execution.quantity) || 0
    const price = parseFloat(execution.price) || parseFloat(execution.entryPrice) || parseFloat(execution.entry_price) || parseFloat(execution.exitPrice) || parseFloat(execution.exit_price) || 0  // Use price from execution, fallback to entry_price from trade record
    const commission = parseFloat(execution.commission) || 0
    const fees = parseFloat(execution.fees) || 0
    const action = execution.action || execution.side || 'unknown'  // Use action from execution, fallback to side from trade record

    totalVolume += quantity * price * valueMultiplier
    totalShareQuantity += Math.abs(quantity)  // Sum of all absolute quantities
    totalCommission += commission
    totalFees += fees

    // Round-trip rows (have both entry and exit) close out — no position contribution
    const isClosedRoundTrip = (execution.entryPrice ?? execution.entry_price) != null
      && (execution.exitPrice ?? execution.exit_price) != null
    if (isClosedRoundTrip) {
      return
    }

    if (action === 'buy' || action === 'long') {
      finalPosition += quantity
    } else if (action === 'sell' || action === 'short') {
      finalPosition -= quantity
    }
  })

  return {
    totalVolume,
    totalShareQuantity,
    totalCommission,
    totalFees,
    finalPosition
  }
})

// Units still held in an open trade. A short runs negative, so compare sizes.
const heldQuantity = computed(() => (
  trade.value && !trade.value.exit_time
    ? Math.round(Math.abs(executionSummary.value.finalPosition) * 1e8) / 1e8
    : 0
))

const displayedQuantity = computed(() => {
  if (heldQuantity.value > 0) return heldQuantity.value
  if (trade.value?.exit_time && trade.value.instrument_type === 'option') return trade.value.quantity
  return executionSummary.value.totalShareQuantity > 0 ? executionSummary.value.totalShareQuantity : trade.value?.quantity
})

const detailCommission = computed(() => {
  const tradeCommission = parseFloat(trade.value?.commission) || 0
  return processedExecutions.value?.length ? executionSummary.value.totalCommission : tradeCommission
})

const detailFees = computed(() => {
  const tradeFees = parseFloat(trade.value?.fees) || 0
  return processedExecutions.value?.length ? executionSummary.value.totalFees : tradeFees
})

function formatNumber(num, decimals = 2) {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  }).format(num || 0)
}

function formatPercentValue(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return '0%'
  return `${Math.round(numeric * 100)}%`
}

// Redact account identifier for privacy (show only last 4 characters)
function redactAccountId(accountId) {
  if (!accountId) return null
  const str = String(accountId).trim()
  if (str.length <= 4) return str
  return '****' + str.slice(-4)
}

function formatQuantity(num) {
  if (!num && num !== 0) return '0'
  // If it's a whole number, show no decimals
  if (num % 1 === 0) {
    return new Intl.NumberFormat('en-US').format(num)
  }
  // Otherwise, show up to 4 decimal places, removing trailing zeros
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4
  }).format(num)
}

function formatDate(date) {
  if (!date) return 'N/A'
  try {
    const dateOnlyParts = getTradeDateOnlyParts(date)
    if (dateOnlyParts) {
      const { year, month, day } = dateOnlyParts
      // Create date in local timezone (month is 0-indexed)
      const dateObj = new Date(year, month - 1, day)
      return format(dateObj, 'MMM d, yyyy')
    }

    // For datetime strings with non-midnight times, use as-is
    const dateObj = new Date(date)
    if (isNaN(dateObj.getTime())) return 'Invalid Date'
    return format(dateObj, 'MMM d, yyyy')
  } catch (error) {
    console.error('Date formatting error:', error, 'for date:', date)
    return 'Invalid Date'
  }
}

function formatDateTime(date) {
  if (!date) return 'N/A'
  // Use timezone-aware formatting from composable
  return formatDateTimeTz(date)
}

function formatFileSize(bytes) {
  if (!bytes) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

function formatAIModelLabel(metadata) {
  if (!metadata) return ''
  const provider = metadata.provider ? String(metadata.provider) : ''
  const model = metadata.model ? String(metadata.model) : ''
  if (provider && model) return `${provider} / ${model}`
  return model || provider
}

function formatAIContextSources(metadata) {
  const sources = Array.isArray(metadata?.context_sources) ? metadata.context_sources : []
  const labels = sources
    .map(source => ({
      automated_setup_quality: 'Setup Quality',
      playbook_assessment: 'Playbook',
      manual_grading_profile: 'Manual Grade'
    }[source]))
    .filter(Boolean)

  return labels.length ? `Context: ${labels.join(', ')}` : ''
}

function formatPositionGroupLabel(group) {
  if (!group) return ''
  const label = (group.strategy_label || 'multi-leg strategy').replace(/\b\w/g, c => c.toUpperCase())
  return group.leg_count ? `${label} (${group.leg_count} legs)` : label
}

function calculateRiskReward() {
  const isLongSide = trade.value.side === 'long'

  // Open position: show the move from entry to the live current price.
  if (!trade.value.exit_time) {
    const entry = Number(trade.value.entry_price)
    const current = openCurrentPrice.value
    if (!Number.isFinite(entry) || entry === 0 || current === null) return 'Open'
    const move = isLongSide
      ? ((current - entry) / entry) * 100
      : ((entry - current) / entry) * 100
    if (move > 0) return `${formatDecimal(move, { digits: 1, showSign: true })}%`
    if (move < 0) return `${formatDecimal(move, { digits: 1 })}%`
    return 'Breakeven'
  }

  // For closed trades, we can't calculate a true risk/reward ratio without stop-loss/target levels
  // Instead, we'll show the actual outcome as a ratio
  const entryPrice = trade.value.entry_price
  const exitPrice = trade.value.exit_price
  const isLong = trade.value.side === 'long'

  // Calculate the price movement as a percentage
  const priceChange = isLong
    ? ((exitPrice - entryPrice) / entryPrice) * 100
    : ((entryPrice - exitPrice) / entryPrice) * 100

  if (priceChange > 0) {
    return `${formatDecimal(priceChange, { digits: 1, showSign: true })}%`
  } else if (priceChange < 0) {
    return `${formatDecimal(priceChange, { digits: 1 })}%`
  } else {
    return 'Breakeven'
  }
}

function calculateDuration() {
  if (!trade.value.exit_time) return 'Open'
  
  try {
    const entry = new Date(trade.value.entry_time)
    const exit = new Date(trade.value.exit_time)
    
    if (isNaN(entry.getTime()) || isNaN(exit.getTime())) {
      return 'Invalid Date'
    }
    
    return formatDistance(entry, exit)
  } catch (error) {
    console.error('Duration calculation error:', error)
    return 'Invalid Date'
  }
}

function formatCommentDate(date) {
  if (!date) return 'N/A'
  
  try {
    const dateObj = new Date(date)
    if (isNaN(dateObj.getTime())) return 'Invalid Date'
    
    const now = new Date()
    const diffInHours = (now - dateObj) / (1000 * 60 * 60)
    
    if (diffInHours < 24) {
      return formatTimeTz(date)
    } else if (diffInHours < 48) {
      return 'Yesterday'
    } else if (diffInHours < 168) { // 7 days
      return format(dateObj, 'EEEE')
    } else {
      return format(dateObj, 'MMM dd')
    }
  } catch (error) {
    console.error('Comment date formatting error:', error, 'for date:', date)
    return 'Invalid Date'
  }
}

function formatNewsDate(date) {
  if (!date) return 'N/A'
  
  try {
    const dateObj = new Date(date)
    if (isNaN(dateObj.getTime())) return 'Invalid Date'
    
    const now = new Date()
    const diffInHours = (now - dateObj) / (1000 * 60 * 60)
    
    if (diffInHours < 1) {
      return 'Just now'
    } else if (diffInHours < 24) {
      return `${Math.floor(diffInHours)}h ago`
    } else if (diffInHours < 48) {
      return 'Yesterday'
    } else {
      return formatDateTimeTz(date)
    }
  } catch (error) {
    console.error('News date formatting error:', error, 'for date:', date)
    return 'Invalid Date'
  }
}

async function loadComments() {
  try {
    loadingComments.value = true
    const response = await api.get(`/trades/${trade.value.id}/comments`)
    comments.value = response.data.comments
  } catch (error) {
    console.error('Failed to load comments:', error)
    showError('Error', 'Failed to load comments')
  } finally {
    loadingComments.value = false
  }
}

async function submitComment() {
  if (!newComment.value.trim() || submittingComment.value) return

  try {
    submittingComment.value = true
    const response = await api.post(`/trades/${trade.value.id}/comments`, {
      comment: newComment.value.trim()
    })
    
    // Add the new comment to the list
    comments.value.unshift({
      ...response.data.comment,
      username: authStore.user?.username || 'You',
      avatar_url: authStore.user?.avatar_url || null
    })
    
    newComment.value = ''
    showSuccess('Success', 'Comment posted successfully')
  } catch (error) {
    console.error('Failed to post comment:', error)
    showError('Error', 'Failed to post comment')
  } finally {
    submittingComment.value = false
  }
}

function startEditComment(comment) {
  editingCommentId.value = comment.id
  editCommentText.value = comment.comment
}

function cancelEditComment() {
  editingCommentId.value = null
  editCommentText.value = ''
}

async function saveEditComment(commentId) {
  if (!editCommentText.value.trim() || submittingComment.value) return
  
  try {
    submittingComment.value = true
    const response = await api.put(`/trades/${trade.value.id}/comments/${commentId}`, {
      comment: editCommentText.value.trim()
    })
    
    // Update the comment in the list
    const index = comments.value.findIndex(c => c.id === commentId)
    if (index !== -1) {
      comments.value[index] = response.data.comment
    }
    
    editingCommentId.value = null
    editCommentText.value = ''
    showSuccess('Success', 'Comment updated successfully')
  } catch (error) {
    console.error('Failed to update comment:', error)
    showError('Error', 'Failed to update comment')
  } finally {
    submittingComment.value = false
  }
}

async function deleteTradeComment(commentId) {
  showConfirmation(
    'Delete Comment',
    'Are you sure you want to delete this comment?',
    async () => {
      try {
        await api.delete(`/trades/${trade.value.id}/comments/${commentId}`)
        
        // Remove the comment from the list
        comments.value = comments.value.filter(c => c.id !== commentId)
        
        showSuccess('Success', 'Comment deleted successfully')
      } catch (error) {
        console.error('Failed to delete comment:', error)
        showError('Error', 'Failed to delete comment')
      }
    }
  )
}

function handleCommentKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    submitComment()
  }
}

function handleEditKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    const commentId = editingCommentId.value
    if (commentId) {
      saveEditComment(commentId)
    }
  }
}

async function deleteTrade() {
  showConfirmation(
    'Delete Trade',
    'Are you sure you want to delete this trade? This action cannot be undone.',
    async () => {
      try {
        await tradesStore.deleteTrade(trade.value.id)
        showSuccess('Success', 'Trade deleted successfully')
        router.push('/trades')
      } catch (error) {
        showError('Error', 'Failed to delete trade')
      }
    }
  )
}

const entryAction = computed(() => {
  if (!trade.value) return 'buy'
  return trade.value.side === 'long' ? 'buy' : 'sell'
})

const entryExecutionIndices = computed(() => {
  if (!trade.value?.executions || !Array.isArray(trade.value.executions)) return []
  return trade.value.executions
    .map((e, i) => ({ index: i, action: e.action }))
    .filter(e => e.action === entryAction.value)
    .map(e => e.index)
})

function isEntryExecution(execution) {
  const action = (execution.action || execution.side || '').toLowerCase()
  return action === entryAction.value
}

function toggleExecution(index) {
  const next = new Set(selectedExecutions.value)
  if (next.has(index)) {
    next.delete(index)
  } else {
    next.add(index)
  }
  selectedExecutions.value = next
}

async function splitSelectedTrades() {
  const count = selectedExecutions.value.size
  const allSelected = count === entryExecutionIndices.value.length
  const msg = allSelected
    ? `This will split all ${count} entry fills into individual trades and delete the original. This cannot be undone.`
    : `This will split ${count} selected entry fill(s) into new trade(s) and update the original with the remaining entries. This cannot be undone.`

  showConfirmation(
    'Split Trade',
    msg,
    async () => {
      try {
        splittingTrade.value = true
        const indices = Array.from(selectedExecutions.value)
        await api.post(`/trades/${trade.value.id}/split`, { execution_indices: indices })
        showSuccess('Success', `Trade split successfully`)
        await tradesStore.fetchTrades()
        router.push('/trades')
      } catch (error) {
        console.error('Failed to split trade:', error)
        showError('Error', error.response?.data?.error || 'Failed to split trade')
      } finally {
        splittingTrade.value = false
        splitMode.value = false
        selectedExecutions.value = new Set()
      }
    }
  )
}

async function calculateQuality() {
  if (!trade.value || calculatingQuality.value) return

  try {
    calculatingQuality.value = true
    const response = await api.post(`/trades/${trade.value.id}/quality`)

    if (response.data.success) {
      // Update the trade with the new quality data
      trade.value.qualityGrade = response.data.quality.grade
      trade.value.qualityScore = response.data.quality.score
      trade.value.qualityMetrics = response.data.quality.metrics

      trade.value.setupQuality = {
        grade: response.data.quality.grade,
        score: response.data.quality.score,
        metrics: response.data.quality.metrics
      }

      showSuccess('Success', `Setup quality calculated: ${response.data.quality.grade}`)
    } else {
      showError('Error', 'Failed to calculate setup quality')
    }
  } catch (error) {
    console.error('Error calculating quality:', error)
    const partialQuality = error.response?.data?.quality
    if (partialQuality?.metrics) {
      trade.value.qualityGrade = null
      trade.value.qualityScore = null
      trade.value.qualityMetrics = partialQuality.metrics
      trade.value.setupQuality = {
        grade: null,
        score: null,
        metrics: partialQuality.metrics
      }
    }
    showError('Error', error.response?.data?.error || 'Failed to calculate setup quality')
  } finally {
    calculatingQuality.value = false
  }
}

async function loadTrade() {
  try {
    loading.value = true
    chartImageFailed.value = false // Reset chart image state for new trade
    // Seed immediately from tradesStore list when navigating from TradeListView
    // so the header & summary paint with zero spinner delay while full detail loads.
    const cachedRow = Array.isArray(tradesStore.trades)
      ? tradesStore.trades.find(t => String(t.id) === String(route.params.id))
      : null
    if (cachedRow) {
      trade.value = { ...cachedRow }
      initialLoading.value = false
    }

    trade.value = await tradesStore.fetchTrade(route.params.id)
    if (!trade.value.setupQuality) {
      trade.value.setupQuality = {
        grade: trade.value.qualityGrade || null,
        score: trade.value.qualityScore || null,
        metrics: trade.value.qualityMetrics || null
      }
    }
    // Unblock initial paint as soon as the trade itself arrives; load secondary
    // owner metadata in parallel without gating the page on /playbooks.
    initialLoading.value = false
    loading.value = false
    if (trade.value && authStore.isAuthenticated) {
      loadPlaybooks()
      loadComments()
      loadStoredAIAnalyses()
      resumeAIPanel()
      fetchQualityWeights()
      loadTradeAllocationFeature()
    }
  } catch (error) {
    // A guest hitting a private/non-existent trade gets a 404; send them to login
    // (the owner can sign in and come back). Authenticated users go to their list.
    if (!authStore.isAuthenticated) {
      router.push({ name: 'login', query: { redirect: route.fullPath } })
    } else {
      showError('Error', 'Failed to load trade')
      router.push('/trades')
    }
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

async function loadStoredAIAnalyses() {
  const tradeId = trade.value?.id || route.params.id
  if (!tradeId) return

  try {
    loadingStoredAIAnalyses.value = true
    const response = await api.get(`/ai/trades/${tradeId}/analyses`)
    storedAIAnalyses.value = response.data.analyses || []
  } catch (error) {
    console.error('Failed to load stored AI analyses:', error)
  } finally {
    loadingStoredAIAnalyses.value = false
  }
}

function clearStoredAIAnalyses() {
  const tradeId = trade.value?.id || route.params.id
  if (!tradeId || clearingStoredAIAnalyses.value) return

  showDangerConfirmation(
    'Clear stored AI responses',
    'This permanently deletes all stored AI analysis responses for this trade. It does not delete the trade or refund AI credits.',
    async () => {
      try {
        clearingStoredAIAnalyses.value = true
        const response = await api.delete(`/ai/trades/${tradeId}/analyses`)
        storedAIAnalyses.value = []
        storedAIExpanded.value = false
        showSuccess('Success', `${response.data.deleted_count || 0} stored AI analysis session${response.data.deleted_count === 1 ? '' : 's'} deleted`)
      } catch (error) {
        showError('Error', error.response?.data?.message || 'Failed to clear stored AI responses')
      } finally {
        clearingStoredAIAnalyses.value = false
      }
    },
    { confirmText: 'Clear responses' }
  )
}

function deleteStoredAIAnalysis(analysis) {
  const tradeId = trade.value?.id || route.params.id
  if (!tradeId || !analysis?.id || deletingStoredAIAnalysisId.value) return

  showDangerConfirmation(
    'Delete stored AI analysis',
    'This permanently deletes this stored AI analysis session and its responses.',
    async () => {
      try {
        deletingStoredAIAnalysisId.value = analysis.id
        await api.delete(`/ai/trades/${tradeId}/analyses/${analysis.id}`)
        await loadStoredAIAnalyses()
        showSuccess('Success', 'Stored AI analysis deleted')
      } catch (error) {
        showError('Error', error.response?.data?.message || 'Failed to delete stored AI analysis')
      } finally {
        deletingStoredAIAnalysisId.value = null
      }
    }
  )
}

function handleImageDeleted(imageId) {
  if (trade.value && trade.value.attachments) {
    trade.value.attachments = trade.value.attachments.filter(img => img.id !== imageId)
  }
}

function handleChartDeleted(chartId) {
  if (trade.value && trade.value.charts) {
    trade.value.charts = trade.value.charts.filter(chart => chart.id !== chartId)
  }
}

async function copyChartUrl() {
  const chartUrl = trade.value?.chart_url || trade.value?.chartUrl
  if (chartUrl) {
    try {
      await navigator.clipboard.writeText(chartUrl)
      // Could add a toast notification here if desired
    } catch (err) {
      console.error('Failed to copy chart URL:', err)
    }
  }
}

onMounted(async () => {
  const saved_scroll_y = consumeReloadScrollPosition(
    window.sessionStorage,
    reloadScrollStorageKey()
  )
  window.addEventListener('pagehide', saveTradeDetailScroll)

  await loadTrade()
  if (trade.value) await restoreTradeDetailScroll(saved_scroll_y)
})

onBeforeUnmount(() => {
  window.removeEventListener('pagehide', saveTradeDetailScroll)
})
</script>
