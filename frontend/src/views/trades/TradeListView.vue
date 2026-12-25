<template>
  <div :class="[isFullWidth ? 'max-w-full px-4 sm:px-6 lg:px-12 mx-auto' : 'content-wrapper', 'py-8 transition-all duration-300']">
    <StickyFilterBar
      :filters="tradesStore.filters"
      :anchor="titleRowRef"
      v-model:overlay-open="showFiltersModal"
      overlay
    >
      <TradeFilters :auto-apply-on-mount="false" @filter="handleFilter" />
    </StickyFilterBar>

    <!-- Title with filters + Add trade actions -->
    <div ref="titleRowRef" class="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 class="heading-page">Trades</h1>
        <p class="mt-2 text-sm text-gray-700 dark:text-gray-300">
          A list of all your trades including their details and performance.
        </p>
      </div>
      <div class="flex items-center gap-2">
        <FilterButton :open="showFiltersModal" :has-active-filters="hasActiveFilters" @click="showFiltersModal = true" />
        <router-link to="/trades/new" class="btn-primary">
          Add trade
        </router-link>
      </div>
    </div>
    
    <!-- Back link: only for drill-downs (e.g. dashboard cards linking here
         with query filters). Trades is a primary nav destination otherwise. -->
    <div v-if="hasUrlFilters" class="mb-4">
      <button
        @click="goBack"
        class="btn-ghost btn-sm"
      >
        <svg class="w-4 h-4 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"></path>
        </svg>
        Back
      </button>
    </div>

    <!-- Total P/L Summary for Filtered Results (moved to top) -->
    <div v-if="tradesStore.trades.length > 0" class="mb-6">
      <div class="card p-4">
        <!-- Mobile Layout: a two-column metric grid so the first trade
             stays close to the top of the screen. -->
        <div class="sm:hidden">
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-label">
              P&L Summary ({{ tradesStore.totalTrades }} {{ tradesStore.totalTrades === 1 ? 'trade' : 'trades' }})
            </h3>
            <!-- Fullwidth Toggle (Mobile) -->
            <button
              @click="toggleFullWidth"
              class="btn-icon p-2"
              :title="isFullWidth ? 'Exit fullwidth mode' : 'Enter fullwidth mode'"
            >
              <svg v-if="!isFullWidth" class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4"></path>
              </svg>
              <svg v-else class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5l5.25 5.25"></path>
              </svg>
            </button>
          </div>
          <dl class="grid grid-cols-2 gap-x-4 gap-y-3">
            <div>
              <dt class="text-xs text-gray-500 dark:text-gray-400">Gross</dt>
              <dd class="stat-value stat-value-sm" :class="pnlClass(tradesStore.totalGrossPnL)">
                {{ formatSignedCurrency(tradesStore.totalGrossPnL) }}
              </dd>
            </div>
            <div>
              <dt class="text-xs text-gray-500 dark:text-gray-400">Net</dt>
              <dd class="stat-value stat-value-sm" :class="pnlClass(tradesStore.totalNetPnL)">
                {{ formatSignedCurrency(tradesStore.totalNetPnL) }}
              </dd>
            </div>
            <div>
              <dt class="text-xs text-gray-500 dark:text-gray-400">Win Rate</dt>
              <dd class="stat-value stat-value-sm" :class="winRateClass(tradesStore.winRate)">
                {{ formatPercent(tradesStore.winRate) }}<span class="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">incl. BE</span>
              </dd>
              <dd class="text-xs text-gray-500 dark:text-gray-400">{{ formatPercent(tradesStore.winRateExcludingBreakeven) }} excl. BE</dd>
            </div>
            <div v-if="isUnrealizedColumnVisible">
              <dt class="text-xs text-gray-500 dark:text-gray-400">{{ unrealizedLabel }}</dt>
              <dd class="stat-value stat-value-sm" :class="pnlClass(totalUnrealizedPnl)">
                {{ formatSignedCurrency(totalUnrealizedPnl) }}
              </dd>
            </div>
          </dl>
        </div>

        <!-- Desktop Layout: Side by side -->
        <div class="hidden sm:flex items-center justify-between">
          <div class="flex items-center space-x-6">
            <h3 class="text-label">
              P&L Summary ({{ tradesStore.totalTrades }} {{ tradesStore.totalTrades === 1 ? 'trade' : 'trades' }})
            </h3>
            <div class="flex items-baseline gap-6">
              <div class="text-center">
                <div class="text-xs text-gray-500 dark:text-gray-400 mb-0.5">Gross</div>
                <div class="stat-value" :class="[
                  pnlClass(tradesStore.totalGrossPnL)
                ]">
                  {{ formatSignedCurrency(tradesStore.totalGrossPnL) }}
                </div>
              </div>
              <div class="text-center">
                <div class="text-xs text-gray-500 dark:text-gray-400 mb-0.5">Net</div>
                <div class="stat-value" :class="[
                  pnlClass(tradesStore.totalNetPnL)
                ]">
                  {{ formatSignedCurrency(tradesStore.totalNetPnL) }}
                </div>
              </div>
              <div v-if="isUnrealizedColumnVisible" class="text-center">
                <div class="text-xs text-gray-500 dark:text-gray-400 mb-0.5">{{ unrealizedLabel }}</div>
                <div class="stat-value" :class="[
                  pnlClass(totalUnrealizedPnl)
                ]">
                  {{ formatSignedCurrency(totalUnrealizedPnl) }}
                </div>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-6">
            <div class="text-right">
              <div class="text-sm text-gray-500 dark:text-gray-400">Win Rate</div>
              <div class="stat-value" :class="winRateClass(tradesStore.winRate)">
                {{ formatPercent(tradesStore.winRate) }}<span class="ml-1 text-xs font-normal text-gray-500 dark:text-gray-400">incl. BE</span>
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400">{{ formatPercent(tradesStore.winRateExcludingBreakeven) }} excl. BE</div>
            </div>
            <!-- Fullwidth Toggle -->
            <button
              @click="toggleFullWidth"
              class="btn-icon p-2"
              :title="isFullWidth ? 'Exit fullwidth mode' : 'Enter fullwidth mode'"
            >
              <svg v-if="!isFullWidth" class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4"></path>
              </svg>
              <svg v-else class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5l5.25 5.25"></path>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Enrichment Status -->
    <EnrichmentStatus />

    <div class="mt-2">
      <div v-if="tradesStore.initialLoading" class="flex justify-center py-12">
        <div class="spinner spinner-lg"></div>
      </div>

      <!-- A failed fetch must not masquerade as an empty journal -->
      <div v-else-if="tradesStore.error && tradesStore.trades.length === 0" class="text-center py-12">
        <ExclamationTriangleIcon class="mx-auto h-12 w-12 text-warning" />
        <h3 class="heading-sub mt-2">Couldn't load your trades</h3>
        <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
          {{ tradesStore.error }}
        </p>
        <div class="mt-6">
          <button class="btn-primary" @click="tradesStore.fetchTrades()">
            Try again
          </button>
        </div>
      </div>

      <div v-else-if="tradesStore.trades.length === 0 && !tradesStore.loading" class="text-center py-12">
        <DocumentTextIcon class="mx-auto h-12 w-12 text-gray-400" />
        <h3 class="heading-sub mt-2">No trades</h3>
        <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Import from your broker or add a trade manually to get started.
        </p>
        <div class="mt-6 flex items-center justify-center gap-3">
          <router-link to="/import" class="btn-primary">
            Import trades
          </router-link>
          <router-link to="/broker-sync" class="btn-secondary">
            Connect broker
          </router-link>
          <router-link to="/trades/new" class="btn-secondary">
            Add manually
          </router-link>
        </div>
      </div>

      <!-- Show trades when available -->
      <div v-else>
        <!-- Bulk Actions Bar -->
        <div v-if="selectedTrades.length > 0" class="mb-6 p-4 bg-primary-50 dark:bg-primary-900/20 border border-primary-200 dark:border-primary-800 rounded-lg">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <span class="text-sm text-primary-800 dark:text-primary-200">
              {{ selectedTrades.length }} trade{{ selectedTrades.length === 1 ? '' : 's' }} selected
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                @click="clearSelection"
                class="btn-ghost btn-sm"
              >
                Clear selection
              </button>
              <button
                @click="showBulkTagModal = true"
                class="btn-primary"
              >
                Add tags
              </button>
              <button
                @click="showBulkEditModal = true"
                class="btn-primary"
              >
                Edit selected
              </button>
              <button @click="showBulkStopsModal = true" class="btn-primary">
                Set stops / R
              </button>
              <button @click="showBulkChartsModal = true" class="btn-primary">
                Add chart link
              </button>
              <button
                v-if="allocationEnabled && allocationGroups.length >= 2"
                @click="showBulkAllocationModal = true"
                class="btn-primary"
              >
                Allocate
              </button>
              <button
                @click="confirmBulkDelete"
                class="btn-danger"
              >
                Delete selected
              </button>
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-end gap-3 mb-4">
          <button v-if="currentSort.sortBy" type="button" class="btn-ghost btn-sm" @click="sortPnl(null)">Newest first</button>
          <ExcursionUnitSelect />
        </div>

        <!-- Mobile Column Customizer -->
        <div class="md:hidden mb-4 flex items-center justify-between">
          <button type="button" class="btn-ghost btn-sm" @click="sortPnl('pnl')">
            Net P&amp;L {{ sortIcon('pnl') }}
          </button>
          <ColumnCustomizer
            :columns="tableColumns"
            @update:columns="handleColumnsUpdate"
            @reset-widths="resetColumnWidths"
          />
        </div>

        <!-- Mobile view (cards) -->
        <div class="block md:hidden space-y-4">
        <div v-for="trade in tradesStore.trades" :key="trade.id" 
             class="card p-4 transition-shadow">
          <div class="flex items-start space-x-3 mb-3">
            <input
              type="checkbox"
              :value="trade.id"
              v-model="selectedTrades"
              @click.stop
              class="checkbox mt-1"
            />
            <div
              class="flex-1 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900 rounded"
              role="button"
              tabindex="0"
              :aria-label="`View trade details for ${trade.symbol}`"
              @click="$router.push(`/trades/${trade.id}`)"
              @keydown.enter.prevent="$router.push(`/trades/${trade.id}`)"
              @keydown.space.prevent="$router.push(`/trades/${trade.id}`)"
            >
            <div class="flex justify-between items-start mb-3">
              <div class="flex items-center space-x-2">
                <div class="text-lg font-semibold text-gray-900 dark:text-white">
                  {{ trade.symbol }}
                  <IBKRReconciliationStatus :status="trade.ibkr_reconciliation_status" />
                </div>
                <span class="badge"
                  :class="[
                    trade.side === 'long' 
                      ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                      : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                  ]">
                  {{ trade.side }}
                </span>
                <TradeMarketSessionBadge :trade="trade" />
                <TradeImportWarningBadge :trade="trade" />
                <!-- News badge for mobile -->
                <span v-if="trade.has_news"
                  :class="tradeBadgeClass(newsBadgeTone(trade.news_sentiment))"
                  class="inline-flex items-center"
                  :title="`${trade.news_event_count ?? trade.news_events?.length ?? 0} news article(s) - ${trade.news_sentiment || 'neutral'} sentiment`">
                  <MdiIcon :icon="newspaperIcon" :size="14" class="mr-1" />
                  <span>{{ trade.news_event_count ?? trade.news_events?.length ?? 0 }}</span>
                </span>
              </div>
            <span class="badge"
              :class="isTradeOpen(trade) ? 'badge-primary' : 'badge-neutral'">
              {{ isTradeOpen(trade) ? 'Open' : 'Closed' }}
            </span>
          </div>
          
          <div class="grid grid-cols-2 gap-4 text-sm">
            <div>
              <div class="table-card-label">Entry Date</div>
              <div class="table-card-value text-left">{{ trade.entry_time ? formatDate(trade.entry_time) : '-' }}</div>
            </div>
            <div>
              <div class="table-card-label">Exit Date</div>
              <div class="table-card-value text-left">{{ trade.exit_time ? formatDate(trade.exit_time) : '-' }}</div>
            </div>
            <div>
              <div class="table-card-label">Entry</div>
              <div class="table-card-value text-left">{{ formatTradePrice(trade, 'entry_price') }}</div>
            </div>
            <div>
              <div class="table-card-label">Exit</div>
              <div class="table-card-value text-left">
                {{ trade.exit_price !== null && trade.exit_price !== undefined ? formatTradePrice(trade, 'exit_price') : '-' }}
              </div>
            </div>
            <div>
              <div class="text-gray-500 dark:text-gray-400">Net P&L</div>
              <div v-if="!isTradeOpen(trade)" class="font-medium" :class="[
                pnlClass(trade.pnl)
              ]">
                {{ formatTradeSignedCurrency(trade.pnl, trade) }}
                <span v-if="trade.pnl_percent" class="text-xs ml-1">
                  ({{ formatDecimal(Number(trade.pnl_percent), { digits: 1, showSign: true }) }}%)
                </span>
              </div>
              <div v-else class="font-medium text-gray-400 dark:text-gray-500">-</div>
            </div>
            <div>
              <div class="text-gray-500 dark:text-gray-400">Gross P&L</div>
              <div v-if="!isTradeOpen(trade)" class="font-medium" :class="[
                pnlClass(getTradeGrossPnl(trade))
              ]">
                {{ formatTradeSignedCurrency(getTradeGrossPnl(trade), trade) }}
              </div>
              <div v-else class="font-medium text-gray-400 dark:text-gray-500">-</div>
            </div>
            <div v-if="trade.unrealizedPnl !== null && trade.unrealizedPnl !== undefined">
              <div class="text-gray-500 dark:text-gray-400">Unrealized</div>
              <div class="font-medium" :class="[
                pnlClass(trade.unrealizedPnl)
              ]">
                {{ formatTradeSignedCurrency(trade.unrealizedPnl, trade) }}
                <span v-if="trade.unrealizedPnlPercent !== null && trade.unrealizedPnlPercent !== undefined" class="text-xs ml-1">
                  ({{ formatDecimal(Number(trade.unrealizedPnlPercent), { digits: 1, showSign: true }) }}%)
                </span>
              </div>
            </div>
          </div>
          
          <!-- Confidence Level -->
          <div v-if="trade.confidence" class="mt-3 pt-2 border-t border-gray-200 dark:border-gray-700">
            <div class="flex items-center justify-between">
              <div class="text-xs text-gray-500 dark:text-gray-400">Confidence</div>
              <ConfidenceMeter :value="Number(trade.confidence)" />
            </div>
          </div>

          <!-- Quality Grade -->
          <div v-if="trade.qualityGrade" class="mt-3 pt-2 border-t border-gray-200 dark:border-gray-700">
            <div class="flex items-center justify-between">
              <div class="text-xs text-gray-500 dark:text-gray-400">Quality</div>
              <span class="badge"
                :class="{ 'bg-primary-700 text-white dark:bg-primary-700 dark:text-white': trade.qualityGrade === 'A', 'bg-white text-primary-700 ring-1 ring-inset ring-primary-400 dark:bg-gray-800 dark:text-primary-300 dark:ring-primary-500': trade.qualityGrade === 'B', 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300': trade.qualityGrade === 'C', 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300': trade.qualityGrade === 'D', 'bg-yellow-200 text-yellow-900 dark:bg-yellow-900/60 dark:text-yellow-200': trade.qualityGrade === 'F' }">
                {{ trade.qualityGrade }}
              </span>
            </div>
          </div>

          <!-- Sector Information -->
          <div v-if="trade.sector" class="mt-3 pt-2 border-t border-gray-200 dark:border-gray-700">
            <div class="text-xs text-gray-500 dark:text-gray-400">Sector</div>
            <div class="text-sm text-gray-900 dark:text-white">{{ trade.sector }}</div>
          </div>
          
          <div class="flex justify-between items-center mt-3 pt-3 border-t border-gray-200 dark:border-gray-700">
            <button
              @click.stop="openComments(trade)"
              class="btn-link"
            >
              <ChatBubbleLeftIcon class="h-4 w-4 mr-1" />
              <span class="text-sm">{{ trade.comment_count || 0 }}</span>
            </button>
            <svg class="h-5 w-5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
            </svg>
          </div>
        </div>
        </div>
        </div>
        </div>

        <!-- Desktop view (table) -->
        <div class="hidden md:block card overflow-hidden">
        <!-- Top scroll bar wrapper -->
        <div ref="topScroll" class="overflow-x-auto overflow-y-hidden" @scroll="syncBottomScroll">
          <div :style="{width: tableScrollWidth, height: '1px'}"></div>
        </div>
        <!-- Main table wrapper -->
        <div ref="bottomScroll" class="overflow-x-auto relative" @scroll="syncTopScroll">
          <table class="trade-list-table w-full divide-y divide-gray-200 dark:divide-gray-700" :style="tableLayoutStyle">
          <!-- Widths live on the colgroup so a drag on one header moves that
               column only, the way a spreadsheet behaves. -->
          <colgroup>
            <col v-if="isCheckboxColumnVisible" style="width: 30px;" />
            <col style="width: 30px;" />
            <col v-for="column in visibleDataColumns" :key="`col-${column.key}`" :style="columnWidthStyle(column.key)" />
            <col v-if="hasCustomColumnWidths" />
          </colgroup>
          <thead class="table-head">
            <tr ref="headerRow">
              <!-- Checkbox Column -->
              <th v-if="isCheckboxColumnVisible" class="table-th control-cell" :class="[getCheckboxPadding, 'text-left']">
                <input
                  type="checkbox"
                  :checked="isAllSelected"
                  @change="toggleSelectAll"
                  class="checkbox"
                />
              </th>
              <!-- Column Customizer immediately after checkbox -->
              <th class="control-cell pl-0 pr-2 text-center relative table-th py-2">
                <ColumnCustomizer
                  :columns="tableColumns"
                  @update:columns="handleColumnsUpdate"
                  @reset-widths="resetColumnWidths"
                />
              </th>
              <!-- All other columns -->
              <th v-for="column in visibleDataColumns"
                  :key="column.key"
                  :data-column-key="column.key"
                  :aria-sort="ariaSort(column.key)"
                  draggable="true"
                  :title="pnlSortColumns.has(column.key) ? 'Click to sort, drag to reorder' : 'Drag to reorder'"
                  @dragstart="startHeaderDrag(column.key, $event)"
                  @dragover.prevent="overHeaderDrag(column.key, $event)"
                  @drop.prevent="dropHeaderDrag(column.key)"
                  @dragend="endHeaderDrag"
                  :class="[
                    column.key === 'symbol' ? 'pl-0 pr-2 py-3' : getHeaderPadding,
                    'group relative table-th cursor-grab',
                    numericColumnKeys.has(column.key) ? 'text-right pr-4' : (column.key === 'comments' || column.key === 'quality') ? 'text-center' : 'text-left',
                    draggedHeaderKey === column.key ? 'opacity-50' : '',
                    headerDropKey === column.key && draggedHeaderKey && draggedHeaderKey !== column.key ? 'bg-primary-50 dark:bg-primary-900/30' : ''
                  ]">
                <button v-if="pnlSortColumns.has(column.key)" type="button"
                  class="flex w-full items-center justify-end gap-1 truncate rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500"
                  :aria-label="`Sort ${column.label} ${currentSort.sortBy === column.key && currentSort.sortOrder === 'asc' ? 'highest first' : 'lowest first'}`"
                  @click.stop="sortPnl(column.key)">
                  <span class="truncate">{{ column.label }}</span>
                  <span aria-hidden="true" class="text-xs" :class="currentSort.sortBy === column.key ? 'text-primary-700 dark:text-primary-400' : 'text-gray-400'">{{ sortIcon(column.key) }}</span>
                </button>
                <span v-else class="block truncate">{{ column.label }}</span>
                <span
                  class="absolute inset-y-0 right-0 z-10 flex w-2 cursor-col-resize touch-none items-stretch justify-end focus-inset"
                  role="separator"
                  aria-orientation="vertical"
                  tabindex="0"
                  :aria-label="`Resize ${column.label} column`"
                  title="Drag to resize. Double-click to auto-fit."
                  @mousedown.stop.prevent="startColumnResize(column.key, $event)"
                  @dblclick.stop.prevent="clearColumnWidth(column.key)"
                  @click.stop
                  @keydown.left.prevent="nudgeColumnWidth(column.key, -16)"
                  @keydown.right.prevent="nudgeColumnWidth(column.key, 16)"
                >
                  <span
                    class="my-2 w-px bg-gray-300 opacity-0 transition-opacity group-hover:opacity-100 dark:bg-gray-600"
                    :class="{ 'opacity-100 bg-primary-500 dark:bg-primary-500': resizingColumn === column.key }"
                  ></span>
                </span>
              </th>
              <th v-if="hasCustomColumnWidths" class="table-th"></th>
            </tr>
          </thead>
          <tbody class="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
            <tr v-for="trade in tradesStore.trades" :key="trade.id"
                class="hover:bg-gray-50 dark:hover:bg-gray-800">
              <!-- Checkbox Column -->
              <td v-if="isCheckboxColumnVisible" :class="[getCheckboxPadding, 'control-cell whitespace-nowrap']">
                <input
                  type="checkbox"
                  :value="trade.id"
                  v-model="selectedTrades"
                  class="checkbox"
                />
              </td>
              <!-- Empty cell to align with column customizer -->
              <td class="pl-0 pr-2 px-4 py-3"></td>

              <template v-for="column in tableColumns.filter(c => c.key !== 'checkbox')" :key="`${trade.id}-${column.key}`">

                <!-- Symbol Column -->
                <td v-if="column.visible && column.key === 'symbol'"
                    :class="[getSymbolPadding, 'cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="flex items-center gap-2">
                    <StockLogo
                      :symbol="trade.symbol"
                      size-class="w-8 h-8"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-sm font-medium text-gray-900 dark:text-white" :title="trade.symbol">
                        {{ trade.symbol }}
                      </div>
                      <IBKRReconciliationStatus :status="trade.ibkr_reconciliation_status" />
                      <div v-if="hasSymbolBadgeRow(trade)" class="mt-0.5 flex flex-wrap items-center gap-1">
                        <!-- Instrument type badge -->
                        <span v-if="getInstrumentType(trade) === 'option'"
                          :class="tradeBadgeClass('option')"
                          :title="`${trade.option_type?.toUpperCase()} - Strike: ${formatTradePrice(trade, 'strike_price')} - Exp: ${trade.expiration_date}`">
                          OPT
                        </span>
                        <span v-else-if="getInstrumentType(trade) === 'future'"
                          :class="tradeBadgeClass('future')"
                          :title="`Futures contract`">
                          FUT
                        </span>
                        <TradeMarketSessionBadge :trade="trade" />
                        <TradeImportWarningBadge :trade="trade" />
                        <!-- Position group strategy badge -->
                        <span v-if="trade.group_detected_strategy"
                          :class="tradeBadgeClass('strategy')"
                          :title="`Auto-detected strategy: ${formatGroupStrategy(trade.group_detected_strategy)} (${trade.group_leg_count}-leg position)`">
                          <span class="truncate">{{ formatGroupStrategy(trade.group_detected_strategy) }}</span>
                        </span>
                        <!-- News badge -->
                        <span v-if="trade.has_news"
                          :class="tradeBadgeClass(newsBadgeTone(trade.news_sentiment))"
                          :title="`${trade.news_event_count ?? trade.news_events?.length ?? 0} news article(s) - ${trade.news_sentiment || 'neutral'} sentiment`">
                          <MdiIcon :icon="newspaperIcon" :size="11" />
                          <span>{{ trade.news_event_count ?? trade.news_events?.length ?? 0 }}</span>
                        </span>
                      </div>
                    </div>
                  </div>
                </td>

                <!-- Entry Date Column -->
                <td v-else-if="column.visible && column.key === 'entryDate'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="trade.entry_time" class="text-sm text-gray-900 dark:text-white leading-tight">
                    <div class="whitespace-nowrap">{{ formatDateMonthDay(trade.entry_time) }}, <span class="text-gray-500 dark:text-gray-400">{{ formatDateYear(trade.entry_time) }}</span></div>
                  </div>
                  <div v-else class="text-sm text-gray-500 dark:text-gray-400">-</div>
                </td>

                <!-- Exit Date Column -->
                <td v-else-if="column.visible && column.key === 'exitDate'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="trade.exit_time" class="text-sm text-gray-900 dark:text-white leading-tight">
                    <div class="whitespace-nowrap">{{ formatDateMonthDay(trade.exit_time) }}, <span class="text-gray-500 dark:text-gray-400">{{ formatDateYear(trade.exit_time) }}</span></div>
                  </div>
                  <div v-else class="text-sm text-gray-500 dark:text-gray-400">-</div>
                </td>

                <!-- Entry Time Column -->
                <td v-else-if="column.visible && column.key === 'entryTime'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="text-sm text-gray-900 dark:text-white">
                    {{ trade.entry_time ? formatTime(trade.entry_time) : '-' }}
                  </div>
                </td>

                <!-- Side Column -->
                <td v-else-if="column.visible && column.key === 'side'" 
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span class="badge"
                    :class="[
                      trade.side === 'long' 
                        ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                        : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                    ]">
                    {{ trade.side }}
                  </span>
                </td>
                
                <!-- Entry Column -->
                <td v-else-if="column.visible && column.key === 'entry'" 
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ formatTradePrice(trade, 'entry_price') }}
                </td>

                <!-- Exit Column -->
                <td v-else-if="column.visible && column.key === 'exit'" 
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.exit_price !== null && trade.exit_price !== undefined ? formatTradePrice(trade, 'exit_price') : '-' }}
                </td>

                <!-- Net P&L Column -->
                <td v-else-if="column.visible && column.key === 'pnl'" 
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="!isTradeOpen(trade) && trade.pnl_percent" class="relative min-h-14">
                    <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 text-sm font-medium" :class="[
                      pnlClass(trade.pnl)
                    ]">
                      {{ formatTradeSignedCurrency(trade.pnl, trade) }}
                    </div>
                    <div class="absolute inset-x-0 bottom-0 text-xs text-gray-500 dark:text-gray-400">
                      {{ formatDecimal(Number(trade.pnl_percent), { digits: 1, showSign: true }) }}%
                    </div>
                  </div>
                  <div v-else-if="!isTradeOpen(trade)" class="text-sm font-medium" :class="[
                    pnlClass(trade.pnl)
                  ]">
                    {{ formatTradeSignedCurrency(trade.pnl, trade) }}
                  </div>
                  <div v-else class="text-sm text-gray-400 dark:text-gray-500">-</div>
                </td>

                <!-- Gross P&L Column -->
                <td v-else-if="column.visible && column.key === 'grossPnl'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="!isTradeOpen(trade)" class="text-sm font-medium" :class="[
                    pnlClass(getTradeGrossPnl(trade))
                  ]">
                    {{ formatTradeSignedCurrency(getTradeGrossPnl(trade), trade) }}
                  </div>
                  <div v-else class="text-sm text-gray-400 dark:text-gray-500">-</div>
                </td>

                <!-- Unrealized P&L Column -->
                <td v-else-if="column.visible && column.key === 'unrealizedPnl'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="trade.unrealizedPnl !== null && trade.unrealizedPnl !== undefined && trade.unrealizedPnlPercent !== null && trade.unrealizedPnlPercent !== undefined" class="relative min-h-14">
                    <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 text-sm font-medium" :class="[
                      pnlClass(trade.unrealizedPnl)
                    ]">
                      {{ formatTradeSignedCurrency(trade.unrealizedPnl, trade) }}
                    </div>
                    <div class="absolute inset-x-0 bottom-0 text-xs text-gray-500 dark:text-gray-400">
                      {{ formatDecimal(Number(trade.unrealizedPnlPercent), { digits: 1, showSign: true }) }}%
                    </div>
                  </div>
                  <div v-else-if="trade.unrealizedPnl !== null && trade.unrealizedPnl !== undefined">
                    <div class="text-sm font-medium" :class="[
                      pnlClass(trade.unrealizedPnl)
                    ]">
                      {{ formatTradeSignedCurrency(trade.unrealizedPnl, trade) }}
                    </div>
                  </div>
                  <div v-else class="text-sm text-gray-400 dark:text-gray-500">-</div>
                </td>
                
                <!-- Confidence Column -->
                <td v-else-if="column.visible && column.key === 'confidence'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <ConfidenceMeter v-if="trade.confidence" :value="Number(trade.confidence)" compact />
                  <div v-else class="text-sm text-gray-500 dark:text-gray-400">-</div>
                </td>

                <!-- Quality Column -->
                <td v-else-if="column.visible && column.key === 'quality'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer text-center']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.qualityGrade"
                    class="badge"
                    :class="{ 'bg-primary-700 text-white dark:bg-primary-700 dark:text-white': trade.qualityGrade === 'A', 'bg-white text-primary-700 ring-1 ring-inset ring-primary-400 dark:bg-gray-800 dark:text-primary-300 dark:ring-primary-500': trade.qualityGrade === 'B', 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300': trade.qualityGrade === 'C', 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300': trade.qualityGrade === 'D', 'bg-yellow-200 text-yellow-900 dark:bg-yellow-900/60 dark:text-yellow-200': trade.qualityGrade === 'F' }">
                    {{ trade.qualityGrade }}
                  </span>
                  <span v-else class="text-sm text-gray-500 dark:text-gray-400">-</span>
                </td>

                <!-- Playbook Review Column (issue #435) -->
                <td v-else-if="column.visible && column.key === 'playbookReview'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    data-testid="playbook-review-cell"
                    :title="playbookReviewTitle(trade.playbookReview)"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <!-- Wrapped in a div: the scoped `td > span` rule would turn
                       the badge into an inline-block and stack the icon. -->
                  <div v-if="trade.playbookReview">
                    <span
                      class="max-w-[14rem]"
                      :class="trade.playbookReview.followedPlan === false ? 'badge-warning' : 'badge-primary'">
                      <CheckIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span class="truncate min-w-0">{{ playbookReviewLabel(trade.playbookReview) }}</span>
                    </span>
                  </div>
                  <span v-else class="text-sm text-gray-500 dark:text-gray-400">Not reviewed</span>
                </td>

                <!-- Sector Column -->
                <td v-else-if="column.visible && column.key === 'sector'" 
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="text-sm text-gray-900 dark:text-white">
                    {{ trade.sector || '-' }}
                  </div>
                </td>
                
                <!-- Status Column -->
                <td v-else-if="column.visible && column.key === 'status'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span class="badge"
                    :class="isTradeOpen(trade) ? 'badge-primary' : 'badge-neutral'">
                    {{ isTradeOpen(trade) ? 'Open' : 'Closed' }}
                  </span>
                </td>
                
                <!-- Comments Column -->
                <td v-else-if="column.visible && column.key === 'comments'" 
                    :class="[getCellPadding, 'whitespace-nowrap text-center']">
                  <button
                    @click.stop="openComments(trade)"
                    class="btn-link"
                  >
                    <ChatBubbleLeftIcon class="h-4 w-4 mr-1" />
                    <span class="text-sm">{{ trade.comment_count || 0 }}</span>
                  </button>
                </td>
                
                <!-- Additional Columns -->
                <td v-else-if="column.visible && column.key === 'quantity'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ formatQuantity(trade.quantity) || '-' }}
                </td>
                
                <td v-else-if="column.visible && column.key === 'commission'" 
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.commission ? formatTradeCurrency(trade.commission, trade) : '-' }}
                </td>
                
                <td v-else-if="column.visible && column.key === 'fees'" 
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.fees ? formatTradeCurrency(trade.fees, trade) : '-' }}
                </td>
                
                <td v-else-if="column.visible && column.key === 'strategy'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.strategy" class="text-gray-900 dark:text-white">{{ trade.strategy }}</span>
                  <span v-else-if="trade.group_detected_strategy"
                    class="text-primary-700 dark:text-primary-400"
                    :title="`Auto-detected from ${trade.group_leg_count}-leg position group`">
                    {{ formatGroupStrategy(trade.group_detected_strategy) }}
                  </span>
                  <span v-else class="text-gray-500 dark:text-gray-400">-</span>
                </td>

                <td v-else-if="column.visible && column.key === 'setup'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.setup || '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'broker'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.broker || '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'account'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ redactAccountId(trade.account_identifier) || '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'tags'" 
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="flex flex-wrap gap-1">
                    <span v-for="tag in (trade.tags || [])" :key="tag" 
                          class="badge-neutral">
                      {{ tag }}
                    </span>
                    <span v-if="!trade.tags || trade.tags.length === 0" class="text-sm text-gray-500 dark:text-gray-400">-</span>
                  </div>
                </td>
                
                <td v-else-if="column.visible && column.key === 'notes'" 
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  <!-- One-line preview; the title tooltip shows the full note.
                       Capped until the user drags the column to a width of
                       their own (inline style beats the scoped td > * rule). -->
                  <div class="truncate" :style="columnWidths.notes ? null : { maxWidth: NOTES_PREVIEW_MAX_WIDTH }" :title="trade.notes">
                    {{ trade.notes || '-' }}
                  </div>
                </td>
                
                <td v-else-if="column.visible && column.key === 'holdTime'" 
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']" 
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ formatHoldTime(trade) }}
                </td>
                
                <td v-else-if="column.visible && column.key === 'roi'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="text-sm font-medium" :class="[
                    (trade.pnl_percent || pnlClass(0))
                  ]">
                    {{ trade.pnl_percent != null ? `${formatDecimal(Number(trade.pnl_percent), { digits: 1, showSign: true })}%` : '-' }}
                  </div>
                </td>

                <!-- Risk Management Fields -->
                <td v-else-if="column.visible && column.key === 'stopLoss'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="text-sm text-gray-900 dark:text-white text-mono-num">
                    {{ (trade.stop_loss || trade.stopLoss) ? formatTradePrice(trade, 'stop_loss') : '-' }}
                  </div>
                </td>

                <td v-else-if="column.visible && column.key === 'takeProfit'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div class="text-sm text-gray-900 dark:text-white text-mono-num">
                    {{ (trade.take_profit || trade.takeProfit) ? formatTradePrice(trade, 'take_profit') : '-' }}
                  </div>
                </td>

                <td v-else-if="column.visible && column.key === 'rValue'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <div v-if="trade.rValue != null && trade.rValue !== undefined" class="text-sm font-medium" :class="[
                    trade.rValue >= 2 ? 'text-green-700 dark:text-green-400' :
                    trade.rValue >= 0 ? 'text-red-600 dark:text-red-400' :
                    'text-red-600 dark:text-red-400'
                  ]">
                    {{ formatR(trade.rValue) }}
                  </div>
                  <div v-else class="text-sm text-gray-500">-</div>
                </td>

                <td v-else-if="column.visible && column.key === 'mae'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.mae != null" class="text-sm text-mono-num text-red-600 dark:text-red-400">{{ formatExcursionValue(trade, 'mae') }}</span>
                  <span v-else class="text-sm text-gray-400">—</span>
                </td>

                <td v-else-if="column.visible && column.key === 'mfe'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.mfe != null" class="text-sm text-mono-num text-green-700 dark:text-green-400">{{ formatExcursionValue(trade, 'mfe') }}</span>
                  <span v-else class="text-sm text-gray-400">—</span>
                </td>

                <!-- Options/Futures Fields -->
                <td v-else-if="column.visible && column.key === 'instrumentType'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.instrument_type" class="capitalize">{{ trade.instrument_type }}</span>
                  <span v-else>Stock</span>
                </td>

                <td v-else-if="column.visible && column.key === 'underlyingSymbol'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.underlying_symbol || '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'optionType'"
                    :class="[getCellPadding, 'whitespace-nowrap cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  <span v-if="trade.option_type"
                        class="badge"
                        :class="[
                          trade.option_type === 'call'
                            ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                            : 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                        ]">
                    {{ trade.option_type }}
                  </span>
                  <span v-else class="text-sm text-gray-500 dark:text-gray-400">-</span>
                </td>

                <td v-else-if="column.visible && column.key === 'strikePrice'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.strike_price ? formatTradePrice(trade, 'strike_price') : '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'expirationDate'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.expiration_date ? formatDate(trade.expiration_date) : '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'contractSize'"
                    :class="[getCellPadding, 'text-right pr-4 whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.contract_size || '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'heartRate'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.heart_rate ? `${Math.round(trade.heart_rate)} BPM` : '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'sleepHours'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.sleep_hours ? `${formatDecimal(Number(trade.sleep_hours), { digits: 1 })}h` : '-' }}
                </td>

                <td v-else-if="column.visible && column.key === 'sleepScore'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm text-gray-900 dark:text-white cursor-pointer']"
                    @click="$router.push(`/trades/${trade.id}`)">
                  {{ trade.sleep_score ? Math.round(trade.sleep_score) : '-' }}
                </td>

                <!-- Uploaded images -->
                <td v-else-if="column.visible && column.key === 'images'"
                    :class="[getCellPadding, 'whitespace-nowrap text-sm']">
                  <div v-if="trade.attachment_urls?.length" class="flex flex-wrap gap-x-2 gap-y-1">
                    <button
                      v-for="(url, index) in trade.attachment_urls"
                      :key="url"
                      type="button"
                      :aria-label="`View image ${index + 1} for ${trade.symbol}`"
                      class="rounded text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300 hover:underline focus:outline-none focus:ring-2 focus:ring-primary-500"
                      @click.stop="selected_image = { id: url, file_url: url, file_name: `${trade.symbol} — Image ${index + 1}` }"
                    >Image {{ index + 1 }}</button>
                  </div>
                  <span v-else class="text-gray-500 dark:text-gray-400">-</span>
                </td>

                <!-- Chart and video links -->
                <td v-else-if="column.visible && column.key === 'tradingviewLink'"
                    :class="[getCellPadding, 'whitespace-nowrap']">
                  <div v-if="trade.chart_urls && trade.chart_urls.length > 0" class="text-sm">
                    <template v-for="(url, index) in trade.chart_urls" :key="index">
                      <a
                        :href="url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-primary-700 hover:text-primary-800 dark:text-primary-400 dark:hover:text-primary-300 hover:underline"
                        @click.stop
                      >{{ isYouTubeLink(url) ? 'Video' : 'Chart' }} {{ index + 1 }}</a><span v-if="index < trade.chart_urls.length - 1">, </span>
                    </template>
                  </div>
                  <span v-else class="text-sm text-gray-500 dark:text-gray-400">-</span>
                </td>
              </template>
              <td v-if="hasCustomColumnWidths"></td>
            </tr>
          </tbody>
          </table>
        </div>
        </div>
      </div>
        
      <!-- Pagination (shared for both mobile and desktop) -->
      <div v-if="tradesStore.pagination.totalPages > 1" class="mt-4">
        <div class="card px-4 py-3 flex items-center justify-between sm:px-6">
          <div class="flex-1 flex justify-between sm:hidden">
            <button 
              @click="prevPage"
              :disabled="tradesStore.pagination.page === 1"
              class="btn-secondary relative"
            >
              Previous
            </button>
            <button 
              @click="nextPage"
              :disabled="tradesStore.pagination.page === tradesStore.pagination.totalPages"
              class="btn-secondary ml-3 relative"
            >
              Next
            </button>
          </div>
          <div class="hidden sm:flex-1 sm:flex sm:items-center sm:justify-between">
            <div>
              <p class="text-sm text-gray-700 dark:text-gray-300">
                Showing
                <span class="font-medium">{{ (tradesStore.pagination.page - 1) * tradesStore.pagination.limit + 1 }}</span>
                to
                <span class="font-medium">{{ Math.min(tradesStore.pagination.page * tradesStore.pagination.limit, tradesStore.pagination.total) }}</span>
                of
                <span class="font-medium">{{ tradesStore.pagination.total }}</span>
                results
              </p>
            </div>
            <div>
              <nav class="relative z-0 inline-flex rounded-md shadow-sm -space-x-px" aria-label="Pagination">
                <button 
                  @click="prevPage"
                  :disabled="tradesStore.pagination.page === 1"
                  class="relative inline-flex items-center px-2 py-2 rounded-l-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-sm font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span class="sr-only">Previous</span>
                  <svg class="h-5 w-5" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                    <path fill-rule="evenodd" d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" clip-rule="evenodd" />
                  </svg>
                </button>
                
                <button
                  v-for="page in visiblePages"
                  :key="page"
                  @click="goToPage(page)"
                  :class="[ page === tradesStore.pagination.page ? 'z-10 bg-primary-50 dark:bg-primary-900/20 border-primary-500 text-primary-700 dark:text-primary-400' : 'bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700', 'relative inline-flex items-center px-4 py-2 border text-sm font-medium' ]"
                >
                  {{ page }}
                </button>
                
                <button 
                  @click="nextPage"
                  :disabled="tradesStore.pagination.page === tradesStore.pagination.totalPages"
                  class="relative inline-flex items-center px-2 py-2 rounded-r-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-sm font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span class="sr-only">Next</span>
                  <svg class="h-5 w-5" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                    <path fill-rule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clip-rule="evenodd" />
                  </svg>
                </button>
              </nav>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Comments Dialog -->
    <TradeCommentsDialog
      v-if="selectedTrade"
      :is-open="showCommentsDialog"
      :trade-id="selectedTrade.id"
      @close="showCommentsDialog = false"
      @comment-added="handleCommentAdded"
      @comment-deleted="handleCommentDeleted"
    />

    <!-- Delete Confirmation Dialog -->
    <div v-if="showDeleteConfirm" class="modal-overlay flex items-center justify-center overflow-y-auto p-4">
      <div role="dialog" aria-modal="true" class="modal-panel p-6 w-full max-w-md">
        <div class="mt-3 text-center">
          <h3 class="modal-title">Delete Trades</h3>
          <div class="mt-2 px-7 py-3">
            <p class="text-sm text-gray-500 dark:text-gray-400">
              Are you sure you want to delete {{ selectedTrades.length }} trade{{ selectedTrades.length === 1 ? '' : 's' }}?
              This action cannot be undone.
            </p>
          </div>
          <div class="flex justify-center space-x-4 px-4 py-3">
            <button
              @click="showDeleteConfirm = false"
              class="btn-tint"
            >
              Cancel
            </button>
            <button
              @click="executeBulkDelete"
              class="btn-danger"
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Bulk Tag Modal -->
    <div v-if="showBulkTagModal" class="modal-overlay flex items-center justify-center overflow-y-auto p-4" @click.self="showBulkTagModal = false">
      <div role="dialog" aria-modal="true" class="modal-panel p-6 w-full max-w-md">
        <div class="flex justify-between items-center mb-4">
          <h3 class="modal-title">Add Tags to {{ selectedTrades.length }} Trade{{ selectedTrades.length === 1 ? '' : 's' }}</h3>
          <button
            @click="showBulkTagModal = false"
            class="btn-icon"
          >
            <svg class="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path>
            </svg>
          </button>
        </div>

        <div class="mb-4">
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
            Select tags to add
          </label>
          <TagManagement v-model="bulkTagsToAdd" />
        </div>

        <div class="modal-footer">
          <button
            @click="showBulkTagModal = false"
            class="btn-secondary"
          >
            Cancel
          </button>
          <button
            @click="executeBulkAddTags"
            :disabled="bulkTagsToAdd.length === 0"
            class="btn-primary"
          >
            Add Tags
          </button>
        </div>
      </div>
    </div>

    <TradeImageViewer v-if="selected_image" :image="selected_image" @close="selected_image = null" />
    <BulkTradeAllocationModal
      v-if="allocationEnabled"
      :open="showBulkAllocationModal"
      :groups="allocationGroups"
      :trade-ids="selectedTrades"
      @close="showBulkAllocationModal = false"
      @saved="handleBulkAllocationSaved"
    />
    <BulkTradeEditModal
      :open="showBulkEditModal"
      :trade-ids="selectedTrades"
      @close="showBulkEditModal = false"
      @saved="handleBulkEditSaved"
    />
    <BulkTradeStopsModal :open="showBulkStopsModal" :trade-ids="selectedTrades" :trades="tradesStore.trades"
      @close="showBulkStopsModal = false" @saved="handleBulkStopsSaved" />
    <BulkTradeChartsModal :open="showBulkChartsModal" :trade_ids="selectedTrades"
      @close="showBulkChartsModal = false" @saved="handleBulkChartsSaved" />
  </div>
</template>

<script setup>
import IBKRReconciliationStatus from '@/components/trades/IBKRReconciliationStatus.vue'
import ExcursionUnitSelect from '@/components/trades/ExcursionUnitSelect.vue'
import { useExcursionDisplay } from '@/composables/useExcursionDisplay'
import { pnlClass, winRateClass } from '@/utils/metricTone'
import { formatDecimal, formatPercent } from '@/utils/formatters'
import { formatR } from '@/utils/rFormat'
import { onMounted, onUnmounted, computed, watch, ref, nextTick, defineAsyncComponent } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useTradesStore } from '@/stores/trades'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { useNotification } from '@/composables/useNotification'
import { DocumentTextIcon, ChatBubbleLeftIcon, ExclamationTriangleIcon, CheckIcon } from '@heroicons/vue/24/outline'
// TradeFilters only ever renders inside the filters modal (mounted only while open),
// so lazy-load it to keep its ~50 KB out of the TradeListView entry chunk.
const TradeFilters = defineAsyncComponent(() => import('@/components/trades/TradeFilters.vue'))
const BulkTradeAllocationModal = defineAsyncComponent(() => import('@/components/trades/BulkTradeAllocationModal.vue'))
const BulkTradeEditModal = defineAsyncComponent(() => import('@/components/trades/BulkTradeEditModal.vue'))
const BulkTradeStopsModal = defineAsyncComponent(() => import('@/components/trades/BulkTradeStopsModal.vue'))
const BulkTradeChartsModal = defineAsyncComponent(() => import('@/components/trades/BulkTradeChartsModal.vue'))
import TradeCommentsDialog from '@/components/trades/TradeCommentsDialog.vue'
import FilterButton from '@/components/common/FilterButton.vue'
import StickyFilterBar from '@/components/common/StickyFilterBar.vue'
import ConfidenceMeter from '@/components/common/ConfidenceMeter.vue'
import EnrichmentStatus from '@/components/trades/EnrichmentStatus.vue'
import ColumnCustomizer from '@/components/trades/ColumnCustomizer.vue'
import { moveColumnByKey, serializeColumns } from '@/utils/columnOrder'
import TagManagement from '@/components/trades/TagManagement.vue'
import MdiIcon from '@/components/MdiIcon.vue'
import StockLogo from '@/components/common/StockLogo.vue'
import TradeMarketSessionBadge from '@/components/trades/TradeMarketSessionBadge.vue'
import TradeImageViewer from '@/components/trades/TradeImageViewer.vue'
import TradeImportWarningBadge from '@/components/trades/TradeImportWarningBadge.vue'
import { getTradeImportWarnings } from '@/utils/importWarnings'
import { mdiNewspaper } from '@mdi/js'
import api from '@/services/api'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { useTradePriceFormatter } from '@/composables/useTradePriceFormatter'
import { getTradeDateOnlyParts } from '@/utils/date'
import { getTradeGrossPnl, isTradeOpen } from '@/utils/tradePnl'
import { getTradeSessionBadge } from '@/utils/tradeMarketSession'
import { newsBadgeTone, tradeBadgeClass } from '@/utils/tradeBadges'
import { isYouTubeLink } from '@/utils/chartLinks'

const tradesStore = useTradesStore()
const uiPreferencesStore = useUiPreferencesStore()
const { showSuccess, showWarning, showError } = useNotification()
const { selectedAccount } = useGlobalAccountFilter()
const { formatCurrency, currencySymbol, formatSignedCurrency } = useCurrencyFormatter()
const { formatTradePrice } = useTradePriceFormatter()
const { formatTime: formatTimeTz, userTimezone } = useUserTimezone()
const route = useRoute()
const router = useRouter()
const pnlSortColumns = new Set(['pnl', 'grossPnl'])
const currentSort = computed(() => tradesStore.sorting || {})
const hasUrlFilters = computed(() => Object.keys(buildFiltersFromQuery(route.query)).length > 0)

function ariaSort(key) {
  if (!pnlSortColumns.has(key)) return undefined
  if (currentSort.value.sortBy !== key) return 'none'
  return currentSort.value.sortOrder === 'asc' ? 'ascending' : 'descending'
}

function sortIcon(key) {
  return { ascending: '↑', descending: '↓', none: '↕' }[ariaSort(key)]
}

function updateSort(key, direction, fetchRows) {
  if (currentSort.value.sortBy === key && currentSort.value.sortOrder === direction) return
  const previousPage = tradesStore.pagination.page
  tradesStore.setSort(key, direction)
  // Returning from a later page already triggers the page watcher.
  if (fetchRows && previousPage === 1) {
    tradesStore.fetchTrades({ suppressAnalytics: true, skipCountFetch: true })
  }
}

function sortPnl(key) {
  const direction = key && ariaSort(key) === 'ascending' ? 'desc' : 'asc'
  updateSort(key, direction, true)
  router.replace({ query: { ...route.query, sortBy: key || undefined, sortOrder: key ? direction : undefined } })
}

function applyQuerySort(fetchRows) {
  const { sortBy, sortOrder } = route.query
  const key = pnlSortColumns.has(sortBy) ? sortBy : null
  if (!key && !currentSort.value.sortBy) return
  updateSort(key, key && sortOrder === 'desc' ? 'desc' : 'asc', fetchRows)
}

watch([() => route.query.sortBy, () => route.query.sortOrder], () => applyQuerySort(true))

function getTradeCurrency(trade) {
  // Amounts are USD-normalized at import; the server converts responses to
  // the user's display currency and labels them (display_currency). Rows it
  // could not convert (e.g. native currency with no available rate) carry
  // their own effective_currency - honor it per row.
  return (trade?.effective_currency || tradesStore.tradesCurrency || 'USD').toUpperCase()
}

function formatTradeCurrency(value, trade, options = {}) {
  return formatCurrency(value, { ...options, currency: getTradeCurrency(trade) })
}

function formatTradeSignedCurrency(value, trade, options = {}) {
  return formatSignedCurrency(value, { ...options, currency: getTradeCurrency(trade) })
}

function getInstrumentType(trade) {
  return String(trade?.instrument_type ?? trade?.instrumentType ?? 'stock').toLowerCase()
}

function hasSymbolBadgeRow(trade) {
  const instrumentType = getInstrumentType(trade)
  if (instrumentType === 'option' || instrumentType === 'future') return true
  if (trade?.group_detected_strategy || trade?.has_news) return true
  if (getTradeImportWarnings(trade).length > 0) return true

  return Boolean(getTradeSessionBadge(trade))
}

const { formatExcursionValue } = useExcursionDisplay((value, current_trade) =>
  formatCurrency(value, { currency: getTradeCurrency(current_trade) }))

// MDI icons
const newspaperIcon = mdiNewspaper

// Fullwidth mode
const isFullWidth = ref(false)

// Scroll synchronization
const topScroll = ref(null)
const bottomScroll = ref(null)
const tableScrollWidth = ref('0px')

// Load fullwidth preference from localStorage
const loadFullWidthPreference = () => {
  const saved = localStorage.getItem('tradeListFullWidth')
  if (saved !== null) {
    isFullWidth.value = saved === 'true'
  }
}

// Toggle fullwidth mode
const toggleFullWidth = () => {
  isFullWidth.value = !isFullWidth.value
  localStorage.setItem('tradeListFullWidth', isFullWidth.value.toString())
  uiPreferencesStore.notifyChanged('tradeListFullWidth', isFullWidth.value)
}

// Scroll synchronization functions
const syncBottomScroll = () => {
  if (topScroll.value && bottomScroll.value) {
    bottomScroll.value.scrollLeft = topScroll.value.scrollLeft
  }
}

const syncTopScroll = () => {
  if (topScroll.value && bottomScroll.value) {
    topScroll.value.scrollLeft = bottomScroll.value.scrollLeft
  }
}

const updateTableScrollWidth = () => {
  if (bottomScroll.value) {
    const table = bottomScroll.value.querySelector('table')
    if (table) {
      tableScrollWidth.value = `${table.scrollWidth}px`
    }
  }
}

// Comments dialog
const showCommentsDialog = ref(false)
const selectedTrade = ref(null)
const selected_image = ref(null)

// Bulk selection
const selectedTrades = ref([])
const showDeleteConfirm = ref(false)
const showBulkTagModal = ref(false)
const bulkTagsToAdd = ref([])
const allocationEnabled = ref(false)
const allocationGroups = ref([])
const showBulkAllocationModal = ref(false)
const showBulkEditModal = ref(false)
const showBulkChartsModal = ref(false)
const showBulkStopsModal = ref(false)

// Filters modal
const showFiltersModal = ref(false)
const titleRowRef = ref(null)
const hasActiveFilters = ref(false)
// Column management
const tableColumns = ref([])

const isUnrealizedColumnVisible = computed(() => {
  return tableColumns.value.some(c => c.key === 'unrealizedPnl' && c.visible)
})

// Quotes are only fetched for the trades on screen, so unlike the figures next
// to it this one covers the current page.
const unrealizedLabel = computed(() => (
  tradesStore.pagination.totalPages > 1 ? 'Unrealized (this page)' : 'Unrealized'
))

const totalUnrealizedPnl = computed(() => {
  return tradesStore.trades.reduce((sum, trade) => {
    const unrealized = parseFloat(trade.unrealizedPnl) || 0
    return sum + unrealized
  }, 0)
})

const handleColumnsUpdate = (columns) => {
  tableColumns.value = columns
}

// Default width cap for the Notes preview when the user hasn't sized it.
const NOTES_PREVIEW_MAX_WIDTH = '15rem'

// Reorder columns by dragging a header onto another one. The resize handle
// stops mousedown, so dragging a column edge still resizes instead.
const draggedHeaderKey = ref(null)
const headerDropKey = ref(null)

function startHeaderDrag(key, event) {
  draggedHeaderKey.value = key
  if (event?.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    // Firefox only starts an HTML5 drag when data is set on the transfer.
    event.dataTransfer.setData('text/plain', key)
  }
}

function overHeaderDrag(key, event) {
  if (!draggedHeaderKey.value) return
  headerDropKey.value = key
  if (event?.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

function dropHeaderDrag(key) {
  const fromKey = draggedHeaderKey.value
  endHeaderDrag()
  if (!fromKey || fromKey === key) return

  const reordered = moveColumnByKey(tableColumns.value, fromKey, key)
  tableColumns.value = reordered
  const columnsToSave = serializeColumns(reordered)
  localStorage.setItem('tradeListColumns', JSON.stringify(columnsToSave))
  uiPreferencesStore.notifyChanged('tradeListColumns', columnsToSave)
  console.log('[COLUMNS] Reordered from header:', fromKey, 'moved to', key)
}

function endHeaderDrag() {
  draggedHeaderKey.value = null
  headerDropKey.value = null
}

// Cache the visible column count to avoid repeated array filtering
const visibleColumnCount = computed(() => {
  let count = 0
  for (const col of tableColumns.value) {
    if (col.visible) count++
  }
  return count
})

const isCheckboxColumnVisible = computed(
  () => tableColumns.value.find(c => c.key === 'checkbox')?.visible ?? false
)

// The columns the table actually renders, in order - the colgroup, the header
// row and the resize maths all have to walk the same list.
const visibleDataColumns = computed(
  () => tableColumns.value.filter(c => c.visible && c.key !== 'checkbox')
)

// Column resizing -----------------------------------------------------------
// Widths the user dragged, keyed by column key and measured in pixels.
const COLUMN_WIDTHS_KEY = 'tradeListColumnWidths'
const MIN_COLUMN_WIDTH = 48
const LEADING_COLUMNS_WIDTH = 60 // checkbox + column customizer, 30px each

const columnWidths = ref({})
const resizingColumn = ref(null)
const headerRow = ref(null)
let resizeState = null

const hasCustomColumnWidths = computed(() => Object.keys(columnWidths.value).length > 0)

// Total of the pinned widths, or null while any visible column is still
// auto-sized - the browser has to keep distributing space in that case.
const pinnedTableWidth = computed(() => {
  const columns = visibleDataColumns.value
  if (!columns.length || !hasCustomColumnWidths.value) return null

  let total = isCheckboxColumnVisible.value ? LEADING_COLUMNS_WIDTH : LEADING_COLUMNS_WIDTH - 30
  for (const column of columns) {
    const width = columnWidths.value[column.key]
    if (!width) return null
    total += width
  }
  return total
})

function columnWidthStyle(key) {
  const width = columnWidths.value[key]
  return width ? { width: `${width}px` } : {}
}

function loadColumnWidths() {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLUMN_WIDTHS_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const widths = {}
    for (const [key, value] of Object.entries(parsed)) {
      const width = Number(value)
      if (Number.isFinite(width) && width >= MIN_COLUMN_WIDTH) widths[key] = Math.round(width)
    }
    columnWidths.value = widths
  } catch (e) {
    console.warn('[COLUMNS] Ignoring unreadable column widths:', e?.message)
  }
}

function persistColumnWidths() {
  const widths = columnWidths.value
  if (Object.keys(widths).length === 0) {
    localStorage.removeItem(COLUMN_WIDTHS_KEY)
    uiPreferencesStore.notifyChanged(COLUMN_WIDTHS_KEY, null)
  } else {
    localStorage.setItem(COLUMN_WIDTHS_KEY, JSON.stringify(widths))
    uiPreferencesStore.notifyChanged(COLUMN_WIDTHS_KEY, widths)
  }
  nextTick(() => updateTableScrollWidth())
}

// Pin every column at its current rendered width before the first drag,
// otherwise switching to a fixed layout would reshuffle all the others.
function pinRenderedWidths() {
  const row = headerRow.value
  if (!row) return

  const widths = { ...columnWidths.value }
  for (const cell of row.querySelectorAll('th[data-column-key]')) {
    const key = cell.dataset.columnKey
    if (!key || widths[key]) continue
    const measured = Math.round(cell.getBoundingClientRect().width)
    if (measured > 0) widths[key] = Math.max(MIN_COLUMN_WIDTH, measured)
  }
  columnWidths.value = widths
}

function setColumnWidth(key, width) {
  columnWidths.value = { ...columnWidths.value, [key]: Math.max(MIN_COLUMN_WIDTH, Math.round(width)) }
}

function startColumnResize(key, event) {
  const previousWidths = columnWidths.value
  pinRenderedWidths()
  resizeState = {
    key,
    previousWidths,
    moved: false,
    startX: event.clientX,
    startWidth: columnWidths.value[key] ?? MIN_COLUMN_WIDTH
  }
  resizingColumn.value = key
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', handleColumnResize)
  window.addEventListener('mouseup', stopColumnResize)
}

function handleColumnResize(event) {
  if (!resizeState) return
  resizeState.moved = true
  setColumnWidth(resizeState.key, resizeState.startWidth + (event.clientX - resizeState.startX))
}

function stopColumnResize() {
  if (!resizeState) return
  const { moved, previousWidths } = resizeState
  resizeState = null
  resizingColumn.value = null
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  window.removeEventListener('mousemove', handleColumnResize)
  window.removeEventListener('mouseup', stopColumnResize)

  // A click that never moved shouldn't quietly pin every column.
  if (!moved) {
    columnWidths.value = previousWidths
    return
  }
  persistColumnWidths()
}

function nudgeColumnWidth(key, delta) {
  pinRenderedWidths()
  setColumnWidth(key, (columnWidths.value[key] ?? MIN_COLUMN_WIDTH) + delta)
  persistColumnWidths()
}

// Double-click hands one column back to the browser to size on its own.
function clearColumnWidth(key) {
  const { [key]: _dropped, ...rest } = columnWidths.value
  columnWidths.value = rest
  persistColumnWidths()
}

function resetColumnWidths() {
  columnWidths.value = {}
  persistColumnWidths()
}

// Dynamic table layout based on visible columns
const tableLayoutStyle = computed(() => {
  // Dragged widths only hold under a fixed layout. The table still spans the
  // card; the trailing filler column soaks up whatever the pinned columns
  // leave over, so a column the user narrowed stays narrow.
  if (hasCustomColumnWidths.value) {
    const pinned = pinnedTableWidth.value
    return pinned
      ? { tableLayout: 'fixed', width: '100%', minWidth: `${pinned}px` }
      : { tableLayout: 'fixed', minWidth: '100%' }
  }

  const count = visibleColumnCount.value

  // Use auto layout for better scaling, only force fixed when there are many columns
  if (count <= 8) {
    return { tableLayout: 'auto' }
  } else if (count <= 12) {
    return { tableLayout: 'fixed', minWidth: '100%' }
  } else {
    // For many columns, allow horizontal scroll
    // Let the table size to its columns; the wrapper scrolls when it must.
    return { tableLayout: 'auto', minWidth: '100%' }
  }
})

// Dynamic cell padding based on visible columns
// Numeric columns are right-aligned (header and cells) so prices and P&L
// line up on the decimal like a broker blotter.
const numericColumnKeys = new Set(['entry', 'exit', 'pnl', 'grossPnl', 'unrealizedPnl', 'quantity', 'commission', 'fees', 'roi', 'stopLoss', 'takeProfit', 'rValue', 'mae', 'mfe', 'strikePrice', 'contractSize'])

// One density regardless of how many columns are shown, so toggling a column
// never changes row height.
const getCellPadding = computed(() => 'px-2 py-3')

const getHeaderPadding = computed(() => 'px-2 py-2')

// Special padding for checkbox column to minimize space
const getCheckboxPadding = computed(() => {
  return 'pl-3 pr-0 py-4'
})

// Special padding for symbol column (first data column after checkbox)
const getSymbolPadding = computed(() => {
  return 'pl-0 pr-2 py-4'
})

// Dynamic text size for better fit
const getTextSize = computed(() => {
  const count = visibleColumnCount.value
  if (count <= 8) return 'text-sm'
  return 'text-xs'
})

// Pagination computed properties
const visiblePages = computed(() => {
  const current = tradesStore.pagination.page
  const total = tradesStore.pagination.totalPages
  const pages = []
  
  // Show 5 pages around current page
  const start = Math.max(1, current - 2)
  const end = Math.min(total, current + 2)
  
  for (let i = start; i <= end; i++) {
    pages.push(i)
  }
  
  return pages
})

// Bulk selection computed properties
const isAllSelected = computed(() => {
  return tradesStore.trades.length > 0 && selectedTrades.value.length === tradesStore.trades.length
})

// React to the global account selector here in the view. TradeFilters has its
// own watch on selectedAccount, but it lives inside the filters modal
// (mounted only while open) which is unmounted on page load — so its watcher is
// dormant whenever the modal is closed (the normal state). Without this, the
// trades list ignored global account switches until a full page reload, while
// the dashboard (which watches selectedAccount directly) updated correctly
// (issue #353). When the modal IS open, TradeFilters owns the re-apply, so skip
// to avoid a redundant double-fetch.
watch(selectedAccount, () => {
  if (showFiltersModal.value) return
  console.log('[TradeListView] Global account filter changed to:', selectedAccount.value || 'All Accounts')
  tradesStore.setFilters({ ...tradesStore.filters, accounts: selectedAccount.value || '' })
  tradesStore.fetchTrades()
})

// Watch for trades changes to update scroll width
watch(
  () => tradesStore.trades.length,
  () => {
    setTimeout(updateTableScrollWidth, 100)
  }
)

// Watch for column changes to update scroll width (uses cached visibleColumnCount)
watch(visibleColumnCount, () => {
  setTimeout(updateTableScrollWidth, 100)
})

function formatGroupStrategy(strategy) {
  if (!strategy) return ''
  return strategy.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
}

function formatNumber(num) {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(num || 0)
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

// Format a UTC datetime in the user's configured timezone (not the browser's).
// Date-only inputs (no time component) are parsed as-is.
function dateOnlyParts(date) {
  return getTradeDateOnlyParts(date)
}

function formatInUserTimezone(date, options) {
  const parts = dateOnlyParts(date)
  if (parts) {
    return new Intl.DateTimeFormat('en-US', options).format(new Date(parts.year, parts.month - 1, parts.day))
  }
  const dateObj = new Date(date)
  if (isNaN(dateObj.getTime())) return null
  return new Intl.DateTimeFormat('en-US', { timeZone: userTimezone.value, ...options }).format(dateObj)
}

function formatDate(date) {
  if (!date) return 'N/A'
  try {
    return formatInUserTimezone(date, { year: 'numeric', month: 'short', day: '2-digit' }) ?? 'Invalid Date'
  } catch (error) {
    console.error('Date formatting error:', error, 'for date:', date)
    return 'Invalid Date'
  }
}

// Playbook Review column: "Playbook · score" for checklist reviews, the grade
// for 0-5 score playbooks.
function playbookReviewLabel(review) {
  if (!review) return ''
  const name = review.playbookName || 'Playbook'
  let result = null
  if (review.reviewMode === 'score' && review.grade) {
    result = review.grade
  } else if (review.adherenceScore !== null && review.adherenceScore !== undefined && Number.isFinite(Number(review.adherenceScore))) {
    result = Math.round(Number(review.adherenceScore))
  }
  return result === null ? name : `${name} · ${result}`
}

function playbookReviewTitle(review) {
  if (!review) return 'No playbook review yet'
  const parts = [review.playbookName || 'Playbook']
  if (review.reviewedAt) parts.push(`reviewed ${formatDate(review.reviewedAt)}`)
  if (review.followedPlan === false) parts.push('broke plan')
  return parts.join(' · ')
}

function formatDateMonthDay(date) {
  if (!date) return 'N/A'
  try {
    return formatInUserTimezone(date, { month: 'short', day: '2-digit' }) ?? 'N/A'
  } catch (error) {
    console.error('Date formatting error:', error, 'for date:', date)
    return 'N/A'
  }
}

function formatDateYear(date) {
  if (!date) return ''
  try {
    return formatInUserTimezone(date, { year: 'numeric' }) ?? ''
  } catch (error) {
    console.error('Date formatting error:', error, 'for date:', date)
    return ''
  }
}

function formatHoldTime(trade) {
  // Use hold_time_minutes if available
  if (trade.hold_time_minutes != null) {
    const minutes = trade.hold_time_minutes
    if (minutes < 60) return `${Math.floor(minutes)}m`
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${Math.floor(minutes % 60)}m`
    const days = Math.floor(minutes / 1440)
    if (days === 1) return '1 day'
    return `${days} days`
  }

  // Fallback to calculating from dates
  if (!trade.entry_time || !trade.exit_time) return '-'
  const start = new Date(trade.entry_time)
  const end = new Date(trade.exit_time)
  const minutes = Math.floor((end - start) / (1000 * 60))
  if (minutes < 60) return `${minutes}m`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${Math.floor(minutes % 60)}m`
  const days = Math.floor(minutes / 1440)
  if (days === 1) return '1 day'
  return `${days} days`
}

function formatTime(datetime) {
  if (!datetime) return '-'
  // Use timezone-aware formatting from composable
  return formatTimeTz(datetime)
}

function isMeaningfulFilter(key, value) {
  if (value === null || value === undefined || value === '') return false
  if (Array.isArray(value) && value.length === 0) return false
  if (typeof value === 'object' && !Array.isArray(value)) {
    return Object.values(value).some((v) => v !== null && v !== undefined && v !== '')
  }
  const defaultKeywords = new Set(['all', 'All'])
  if (defaultKeywords.has(value)) return false
  return true
}

function handleFilter(filters) {
  hasActiveFilters.value = Object.entries(filters || {}).some(([key, value]) =>
    isMeaningfulFilter(key, value)
  )
  tradesStore.setFilters(filters)
  tradesStore.fetchTrades() // fetchTrades now includes analytics in parallel
  showFiltersModal.value = false
}

function goToPage(page) {
  tradesStore.setPage(page)
}

function nextPage() {
  tradesStore.nextPage()
}

function prevPage() {
  tradesStore.prevPage()
}

function openComments(trade) {
  selectedTrade.value = trade
  showCommentsDialog.value = true
}

function handleCommentAdded() {
  // Increment the comment count for the trade
  const tradeIndex = tradesStore.trades.findIndex(t => t.id === selectedTrade.value.id)
  if (tradeIndex !== -1) {
    tradesStore.trades[tradeIndex].comment_count = (tradesStore.trades[tradeIndex].comment_count || 0) + 1
  }
}

function handleCommentDeleted() {
  // Decrement the comment count for the trade
  const tradeIndex = tradesStore.trades.findIndex(t => t.id === selectedTrade.value.id)
  if (tradeIndex !== -1) {
    tradesStore.trades[tradeIndex].comment_count = Math.max((tradesStore.trades[tradeIndex].comment_count || 0) - 1, 0)
  }
}

function goBack() {
  // Use the browser's back button to preserve scroll position and state
  window.history.back()
}

function clearStrategyFilter() {
  // Navigate to trades page without strategy query parameters
  router.push({ path: '/trades' })
}

// Bulk selection functions
function toggleSelectAll() {
  if (isAllSelected.value) {
    selectedTrades.value = []
  } else {
    selectedTrades.value = tradesStore.trades.map(trade => trade.id)
  }
}

function clearSelection() {
  selectedTrades.value = []
}

function confirmBulkDelete() {
  if (selectedTrades.value.length === 0) return
  showDeleteConfirm.value = true
}

async function executeBulkDelete() {
  try {
    await tradesStore.bulkDeleteTrades(selectedTrades.value)
    selectedTrades.value = []
    showDeleteConfirm.value = false
    // Refresh the trades list
    await tradesStore.fetchTrades()
  } catch (error) {
    console.error('Failed to delete trades:', error)
  }
}

async function executeBulkAddTags() {
  if (bulkTagsToAdd.value.length === 0) return

  try {
    const response = await api.post('/trades/bulk/tags', {
      tradeIds: selectedTrades.value,
      tags: bulkTagsToAdd.value
    })

    console.log('[SUCCESS]', response.data.message)

    // Reset state
    selectedTrades.value = []
    bulkTagsToAdd.value = []
    showBulkTagModal.value = false

    // Refresh the trades list
    await tradesStore.fetchTrades()
  } catch (error) {
    console.error('[ERROR] Failed to add tags:', error)
    showError('Tags not added', error.response?.data?.message || 'Failed to add tags to trades')
  }
}

async function loadAllocationFeature() {
  try {
    const cachedSettings = authStore.user?.settings
    if (cachedSettings && (cachedSettings.trade_allocations_enabled !== undefined || cachedSettings.tradeAllocationsEnabled !== undefined)) {
      allocationEnabled.value = (cachedSettings.trade_allocations_enabled ?? cachedSettings.tradeAllocationsEnabled) === true
    } else {
      const settingsResponse = await api.get('/settings')
      allocationEnabled.value = settingsResponse.data?.settings?.tradeAllocationsEnabled === true
    }
    if (!allocationEnabled.value) return
    const groupsResponse = await api.get('/trade-allocations/groups')
    allocationGroups.value = groupsResponse.data.groups || []
  } catch (error) {
    console.error('[TRADE-LIST] Failed to load allocation feature:', error)
  }
}

function handleBulkAllocationSaved() {
  selectedTrades.value = []
  showBulkAllocationModal.value = false
}

function handleBulkEditSaved(result) {
  // Capture the ids before clearing selection so a refresh retry can still
  // refresh an open trade detail if needed.
  const editedIds = [...selectedTrades.value]
  const count = result?.updated_trade_count
  selectedTrades.value = []
  showBulkEditModal.value = false

  if (result?.refresh_failed) {
    // The edit itself succeeded; only the list refresh failed. Offer a
    // retry that refreshes without submitting the edit again.
    showWarning('Trades updated', `Updated ${count ?? editedIds.length} trade${count === 1 ? '' : 's'}, but the list could not be refreshed.`, {
      duration: 15000,
      actions: [
        {
          label: 'Retry refresh',
          style: 'primary',
          onClick: () => {
            tradesStore.refreshAfterBulkUpdate(editedIds).catch(() => {
              showWarning('Refresh failed', 'The list could not be refreshed. Try reloading the page.', { duration: 15000 })
            })
          }
        }
      ]
    })
  } else {
    showSuccess('Trades updated', `Updated ${count ?? editedIds.length} trade${count === 1 ? '' : 's'}.`)
  }
}

function handleBulkStopsSaved(result) {
  showBulkStopsModal.value = false
  handleBulkEditSaved(result)
}

function handleBulkChartsSaved(result) {
  showBulkChartsModal.value = false
  handleBulkEditSaved(result)
}

// Get news badge classes based on sentiment

// Map URL query params to store filter keys. The view owns this so deep links
// (e.g. holdings "View Trades" -> /trades?status=open&symbol=X) load correctly
// even though TradeFilters now lives in a modal that isn't mounted on page load.
function buildFiltersFromQuery(query) {
  const f = {}
  if (query.symbol) f.symbol = query.symbol
  if (query.symbolExact) f.symbolExact = query.symbolExact === 'true' || query.symbolExact === true
  if (query.status) f.status = query.status
  if (query.startDate) f.startDate = query.startDate
  if (query.endDate) f.endDate = query.endDate
  if (query.pnlType) f.pnlType = query.pnlType
  if (query.holdTime) f.holdTime = query.holdTime
  if (query.minHoldTime) f.minHoldTime = parseInt(query.minHoldTime)
  if (query.maxHoldTime) f.maxHoldTime = parseInt(query.maxHoldTime)
  if (query.sector) f.sector = query.sector
  if (query.sectors) f.sectors = String(query.sectors).split(',').filter(Boolean)
  if (query.strategy) { f.strategy = query.strategy; f.strategies = [query.strategy] }
  if (query.strategies) f.strategies = String(query.strategies).split(',').filter(Boolean)
  if (query.broker) { f.broker = query.broker; f.brokers = [query.broker] }
  if (query.brokers) f.brokers = String(query.brokers).split(',').filter(Boolean)
  if (query.tags) f.tags = String(query.tags).split(',').filter(Boolean)
  if (query.minPrice) f.minPrice = parseFloat(query.minPrice)
  if (query.maxPrice) f.maxPrice = parseFloat(query.maxPrice)
  if (query.minQuantity) f.minQuantity = parseInt(query.minQuantity)
  if (query.maxQuantity) f.maxQuantity = parseInt(query.maxQuantity)
  if (query.daysOfWeek) f.daysOfWeek = String(query.daysOfWeek).split(',').map(Number)
  if (query.instrumentTypes) f.instrumentTypes = String(query.instrumentTypes).split(',').filter(Boolean)
  if (query.optionTypes) f.optionTypes = String(query.optionTypes).split(',').filter(Boolean)
  if (query.qualityGrades) f.qualityGrades = String(query.qualityGrades).split(',').filter(Boolean)
  if (query.playbook_review === 'reviewed' || query.playbook_review === 'unreviewed') f.playbook_review = query.playbook_review
  if (query.importId) f.importId = query.importId
  if (query.needs_review === 'true') f.needs_review = 'true'
  if (query.includeArchived === 'true' || query.includeArchived === true) f.includeArchived = true
  return f
}

onMounted(() => {
  // Load fullwidth preference
  loadFullWidthPreference()
  loadColumnWidths()

  // Add debug function to window for testing
  window.debugSymbol = async (symbol) => {
    try {
      const response = await fetch(`/api/trades/debug-symbol?symbol=${symbol}`, {
      });
      const data = await response.json();
      console.log('Debug Symbol Results:', data);
      return data;
    } catch (error) {
      console.error('Debug failed:', error);
    }
  };

  // Apply any URL filter params and load trades. We must NOT defer this to
  // TradeFilters: it now lives inside a modal (mounted only while open) that is
  // closed on page load, so it never mounts to parse the URL — which left deep
  // links (e.g. holdings "View Trades" -> /trades?status=open&symbol=X) stuck on
  // the loading spinner forever. The view owns the initial fetch instead.
  applyQuerySort(false)
  const urlFilters = buildFiltersFromQuery(route.query)
  if (Object.keys(urlFilters).length > 0) {
    hasActiveFilters.value = Object.entries(urlFilters).some(([key, value]) => isMeaningfulFilter(key, value))
    // setFilters already folds in the global account from localStorage when the
    // URL doesn't specify accounts, so this branch is covered.
    tradesStore.setFilters(urlFilters)
  } else {
    // The trades store keeps its filters in memory across SPA navigation, so a
    // global account change made on another page (e.g. the dashboard) wouldn't
    // reach the trades list on arrival — the user had to reload or toggle the
    // account to force it (issue #353). Reconcile the store's account filter
    // with the current global selection here. Only re-apply when it actually
    // differs so we don't needlessly reset pagination on every visit.
    const globalAccount = selectedAccount.value || ''
    const storeAccount = Array.isArray(tradesStore.filters.accounts)
      ? tradesStore.filters.accounts.filter(Boolean).join(',')
      : (tradesStore.filters.accounts || '')
    if (globalAccount !== storeAccount || tradesStore.filters.includeArchived) {
      tradesStore.setFilters({ ...tradesStore.filters, accounts: globalAccount, includeArchived: false })
    }
  }
  // Reconcile the initial sort and filters before observing page changes.
  // A page reset during mount must not cancel the full fetch below.
  watch(
    () => tradesStore.pagination.page,
    () => tradesStore.fetchTrades({ suppressAnalytics: true, skipCountFetch: true })
  )
  tradesStore.fetchTrades() // fetchTrades now includes analytics in parallel

  // Initialize table scroll width after component is mounted
  setTimeout(() => updateTableScrollWidth(), 200)
})

onUnmounted(() => {
  // A drag that outlives the view would leave the listeners and the body
  // cursor behind.
  stopColumnResize()
})
</script>

<style scoped>
.trade-list-table th,
.trade-list-table td {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Narrow cells that only hold a control; clipping would cut its focus ring. */
.trade-list-table .control-cell {
  overflow: visible;
}

.trade-list-table td > * {
  max-width: 100%;
  min-width: 0;
}

.trade-list-table td > span {
  display: inline-block;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}
</style>
