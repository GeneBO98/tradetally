<template>
  <div class="content-wrapper py-8">
    <!-- Date range has its own header control, so the bar adds it as a lead
         chip and the advanced filters skip dates -->
    <StickyFilterBar
      :filters="stickyBarFilters"
      :anchor="dashboardHeaderRef"
      :extra-chips="stickyBarRangeChips"
      :include-dates="false"
      v-model:overlay-open="showFiltersModal"
      overlay
    >
      <TradeFilters :auto-apply-on-mount="false" :hide-time-period="true" @filter="handleAdvancedFilter" />
    </StickyFilterBar>

    <!-- Header with Filters -->
    <div ref="dashboardHeaderRef" class="mb-8">
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="heading-page">Dashboard</h1>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Trading performance analytics and insights
          </p>
          <div
            v-if="selectedAccount"
            class="callout-info mt-2 inline-flex max-w-full items-center text-xs font-medium"
          >
            Viewing: <span class="ml-1 truncate">{{ selectedAccountLabel }}</span>
          </div>
          
          <!-- Market Status and Refresh Indicator -->
          <div class="mt-2 flex items-center space-x-4 text-xs">
            <div class="flex items-center space-x-2">
              <div class="flex items-center">
                <div 
                  class="w-2 h-2 rounded-full mr-2"
                  :class="[ marketStatus.isOpen ? 'bg-green-500' : 'bg-red-500' ]"
                ></div>
                <span class="text-gray-600 dark:text-gray-400">
                  {{ marketStatus.status }}
                </span>
              </div>
            </div>
            
            <div v-if="isAutoUpdating" class="text-gray-500 dark:text-gray-400">
              <span>refresh in {{ nextRefreshIn }}s</span>
            </div>
          </div>
        </div>
        
        <!-- Filters and Customization Controls — icon-only to keep the header
             clean. Filter button shows a dot when a non-default range is
             active. Customize button highlights primary when in edit mode. -->
        <div class="mt-4 sm:mt-0 flex flex-wrap gap-2 items-center justify-end">
          <div class="relative" data-dropdown="timeRange">
            <button
              @click.stop="showTimeRangeDropdown = !showTimeRangeDropdown"
              class="btn-icon-outline relative"
              type="button"
              :title="`Date range: ${getSelectedTimeRangeText()}`"
              aria-label="Date range filter"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 4h18M6 8h12M10 12h4M11 16h2" />
              </svg>
              <span
                v-if="filters.timeRange !== 'all'"
                class="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-primary-500 ring-2 ring-white dark:ring-gray-900"
                aria-hidden="true"
              />
            </button>
            <div v-if="showTimeRangeDropdown" class="dropdown-menu absolute right-0 z-10 mt-1 w-44 max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
              <div
                v-for="option in timeRangeOptions"
                :key="option.value"
                @click="selectTimeRange(option.value)"
                class="px-3 py-2 cursor-pointer text-sm"
                :class="filters.timeRange === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
              >
                {{ option.label }}
              </div>
            </div>
          </div>

          <!-- Custom Date Range Inputs -->
          <div v-if="filters.timeRange === 'custom'" class="flex gap-2">
            <BaseDatePicker
              v-model="filters.startDate"
              @change="applyFilters"
              placeholder="Start Date" size="sm" />
            <BaseDatePicker
              v-model="filters.endDate"
              @change="applyFilters"
              placeholder="End Date" size="sm" />
          </div>

          <FilterButton
            :open="showFiltersModal"
            :count="activeAdvancedFilterCount"
            icon-on-mobile
            :title="activeAdvancedFilterCount > 0 ? `${activeAdvancedFilterCount} filter${activeAdvancedFilterCount === 1 ? '' : 's'} active` : 'More filters'"
            aria-label="More filters"
            @click="showFiltersModal = true"
          />

          <button
            data-tour="session-wrap-up"
            @click="showSessionWrapUp = true"
            class="h-10 px-3 inline-flex items-center justify-center gap-1.5 rounded-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors text-sm font-medium"
            type="button"
            title="Wrap up today's session in 60 seconds"
            aria-label="Wrap up today's session"
          >
            <svg class="w-4 h-4 text-primary-700 dark:text-primary-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span class="hidden sm:inline">Wrap up</span>
          </button>

          <button
            v-if="isCustomizing"
            @click="resetDashboardLayout"
            class="px-3 h-10 text-sm font-medium border rounded-md transition-colors bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
            title="Reset layout to defaults"
          >
            Reset
          </button>
          <button
            @click="isCustomizing = !isCustomizing"
            class="btn-icon-outline"
            :class="isCustomizing ? '!bg-primary-700 !text-white !border-primary-700 hover:!bg-primary-800' : ''"
            :title="isCustomizing ? 'Exit customize mode' : 'Customize dashboard'"
            :aria-label="isCustomizing ? 'Exit customize mode' : 'Customize dashboard'"
          >
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path v-if="!isCustomizing" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path v-if="!isCustomizing" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              <path v-else stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
            </svg>
          </button>
          <!-- Account filter is now global in the navbar -->
        </div>
      </div>
    </div>

    <!-- At most one promotional or guidance banner shows at a time; see
         activePrompt and utils/dashboardPrompts.js for the priority order.
         Review setup waits for closed sessions and a free prompt slot. It
         stays mounted while hidden so it never refetches and reflows. -->
    <PracticeReview
      v-if="onboardingStatus?.has_imported && !isDemoAccount"
      :key="authStore.user?.id"
      :first="onboardingStatus.is_new"
      :user-id="authStore.user?.id"
      :hidden="onboardingBusy || initialLoading"
      :suppress-setup="activePrompt !== 'review-focus'"
      @setup-prompt="practiceSetupPrompt = $event"
    />
    <YearWrappedBanner v-if="activePrompt === 'year-wrapped'" />

    <OnboardingCard
      v-if="activePrompt === 'resume-tour'"
      :step="authStore.onboardingStep"
      :total-steps="5"
      title="Continue your tour"
      :description="resumeStep.description"
      :cta-label="resumeStep.label"
      :cta-route="resumeStep.route"
    />

    <!-- First real-trade review can resume after the import step. -->
    <OnboardingCard
      v-if="activePrompt === 'first-analytics'"
      :next-step="3"
      :step="2"
      :total-steps="5"
      title="Your trading results"
      description="All time · Your trades only"
      cta-label="Next: Trading Journal"
      cta-route="diary"
    >
      <FirstAnalyticsGuide :summary="firstAnalyticsData?.summary" :r-mode="dashboardRMode" @highlight="firstAnalyticsTarget = $event" />
    </OnboardingCard>

    <!-- Sample data banner: shown whenever sample trades remain, not gated on
         finishing the tour, so users who imported before completing the tour can
         always remove sample trades sitting beside their own. -->
    <div
      v-if="!initialLoading && hasSampleData && !isDemoAccount"
      class="card bg-yellow-50 dark:bg-yellow-900/20 border-yellow-200 dark:border-yellow-800 mb-6"
      data-testid="sample-data-banner"
    >
      <div class="card-body">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div v-if="onboardingStatus?.has_imported">
            <p class="text-sm font-medium text-yellow-900 dark:text-yellow-100">Sample trades are mixed in with yours.</p>
            <p class="mt-0.5 text-sm text-yellow-700 dark:text-yellow-300">The example stock trades (AAPL, NVDA, TSLA and others) are not yours. Remove them so your stats show only your own trades.</p>
          </div>
          <div v-else>
            <p v-if="activating" class="text-xs font-medium mb-1">Step 2 of 5</p>
            <p class="text-sm font-medium text-yellow-900 dark:text-yellow-100">You're exploring with sample data.</p>
            <p class="mt-0.5 text-sm text-yellow-700 dark:text-yellow-300">{{ activating ? 'Check the sample P&L and win rate below, then open your journal.' : 'Import your own trades or remove the samples when ready.' }}</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <template v-if="activating && !showFirstAnalyticsGuide">
              <button class="btn-primary btn-sm" @click="continueWithSamples">Next: Trading Journal</button>
              <button class="btn-ghost btn-sm" @click="authStore.skipOnboarding()">Skip tour</button>
            </template>
            <RouterLink
              v-if="!activating && !onboardingStatus?.has_imported"
              :to="{ name: 'import' }"
              class="btn-primary text-sm"
            >
              Import Trades
            </RouterLink>
            <button
              type="button"
              class="btn-secondary text-red-600 dark:text-red-400 border-red-300 dark:border-red-700 hover:bg-red-50 dark:hover:bg-red-900/20"
              :disabled="removingSampleData"
              @click="removeSampleData"
            >
              {{ removingSampleData ? 'Removing...' : 'Remove Sample Data' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Step one stays actionable until a trade or sample exists. -->
    <div
      v-if="activePrompt === 'activation'"
      class="card bg-primary-50 dark:bg-primary-900/20 border-primary-200 dark:border-primary-800 mb-6"
    >
      <div class="card-body">
        <div class="flex items-start gap-3">
          <div class="flex-shrink-0 p-2 rounded-lg bg-primary-100 dark:bg-primary-900/40">
            <svg class="w-5 h-5 text-primary-700 dark:text-primary-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
            </svg>
          </div>
          <div class="flex-1 min-w-0">
            <p v-if="activating" class="text-xs font-medium mb-1">Step 1 of 5</p>
            <h3 class="heading-sub text-primary-900 dark:text-primary-100">Get started with TradeTally</h3>
            <p class="mt-1 text-sm text-primary-700 dark:text-primary-300">
              Import your first trades to see your P&L, win rate, and analytics here.
            </p>
            <div class="mt-3 flex flex-wrap gap-2">
              <RouterLink
                :to="{ name: 'import' }"
                class="btn-primary btn-sm"
              >
                Import your first trades
              </RouterLink>
              <button v-if="onboardingStatus?.desktop_link_available && !isDemoAccount" type="button"
                class="btn-secondary btn-sm md:hidden" :disabled="sendingLink" @click="sendDesktopLink">
                Email me a desktop import link
              </button>
              <span class="md:hidden" role="status">{{ desktopMessage }}</span>
              <RouterLink
                :to="{ name: 'broker-sync' }"
                class="inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-md border border-primary-600 text-primary-700 dark:text-primary-300 dark:border-primary-500 hover:bg-primary-50 dark:hover:bg-primary-900/30"
              >
                Connect a broker
              </RouterLink>
              <button
                v-if="!hasSampleData && !isDemoAccount"
                type="button"
                class="inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-md border border-primary-300 dark:border-primary-700 text-primary-700 dark:text-primary-300 hover:bg-primary-50 dark:hover:bg-primary-900/30"
                data-testid="load-sample-trades-btn"
                :disabled="loadingSampleData"
                @click="loadSampleData"
              >
                {{ loadingSampleData ? 'Adding sample trades...' : 'Explore with sample trades' }}
              </button>
              <button
                type="button"
                class="inline-flex items-center px-3 py-1.5 text-sm text-primary-700 dark:text-primary-400 hover:underline"
                @click="dismissActivation"
              >
                {{ activating ? 'Skip tour' : 'Dismiss' }}
              </button>
            </div>
            <p v-if="sampleDataError" class="mt-2 text-xs text-red-600 dark:text-red-400" role="alert">
              {{ sampleDataError }}
            </p>
          </div>
          <button
            type="button"
            class="btn-icon p-1"
            aria-label="Dismiss"
            @click="dismissActivation"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>
    </div>

    <!-- Year Wrapped Modal -->
    <YearWrappedModal />

    <!-- Trial countdown: show when on active trial -->
    <div
      v-if="activePrompt === 'trial'"
      class="card bg-primary-50 dark:bg-primary-900/20 border-primary-200 dark:border-primary-800 mb-6"
    >
      <div class="card-body">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <span class="badge-primary">
              Pro Trial
            </span>
            <span class="text-sm text-primary-800 dark:text-primary-200">
              {{ subscription.trial.days_remaining }} day{{ subscription.trial.days_remaining === 1 ? '' : 's' }} left. Upgrade before your trial ends to keep Pro features.
            </span>
          </div>
          <div class="flex items-center gap-2">
            <RouterLink
              :to="{ name: 'billing' }"
              class="btn-primary btn-sm"
            >
              Upgrade before trial ends
            </RouterLink>
            <button
              type="button"
              class="btn-icon p-1"
              aria-label="Dismiss"
              @click="trialBannerDismissed = true"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Post-trial expiry: show when trial ended and user is on free tier -->
    <div
      v-if="activePrompt === 'post-trial'"
      class="card bg-gray-50 dark:bg-gray-800/80 border-gray-200 dark:border-gray-700 mb-6"
    >
      <div class="card-body">
        <div class="flex items-center justify-between gap-3">
          <div>
            <p class="text-sm font-medium text-gray-900 dark:text-white">Your trial ended</p>
            <p class="text-sm text-gray-600 dark:text-gray-400 mt-0.5">
              Upgrade to Pro to keep advanced analytics, AI insights, and more.
            </p>
          </div>
          <div class="flex items-center gap-2">
            <RouterLink
              :to="{ name: 'billing' }"
              class="btn-primary btn-sm"
            >
              View Pro plans
            </RouterLink>
            <button
              type="button"
              class="btn-icon p-1"
              aria-label="Dismiss"
              @click="postTrialBannerDismissed = true"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Full page spinner only on initial load -->
    <div v-if="initialLoading" class="flex justify-center py-12">
      <div class="spinner spinner-lg"></div>
    </div>

    <!-- Content with optional refresh indicator -->
    <div v-else class="space-y-8">
      <div
        v-if="!hasVisibleDashboardSections"
        class="card border-primary-200 bg-primary-50 dark:border-primary-800 dark:bg-primary-900/20"
      >
        <div class="card-body flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 class="heading-card">Dashboard Sections Hidden</h2>
            <p class="mt-1 text-sm text-primary-700 dark:text-primary-300">
              Your saved dashboard layout is hiding every section. Reset the layout to restore the default dashboard.
            </p>
          </div>
          <div class="flex gap-2">
            <button
              type="button"
              class="btn-secondary"
              @click="isCustomizing = true"
            >
              Customize
            </button>
            <button
              type="button"
              class="btn-primary"
              @click="resetDashboardLayout"
            >
              Reset Layout
            </button>
          </div>
        </div>
      </div>

      <!-- Customize-mode banner -->
      <div
        v-if="isCustomizing"
        class="mb-4 card bg-primary-50 dark:bg-primary-900/20 border border-primary-200 dark:border-primary-800"
      >
        <div class="card-body py-3">
          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-2 text-sm text-primary-900 dark:text-primary-100">
              <svg class="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <span>Drag sections by the handle to reorder · click the eye to show or hide</span>
            </div>
            <button
              type="button"
              class="text-sm font-medium text-primary-700 dark:text-primary-300 hover:text-primary-900 dark:hover:text-white"
              @click="isCustomizing = false"
            >
              Done
            </button>
          </div>
        </div>
      </div>

      <!-- Two-column layout: main draggable dashboard + sticky news rail.
           News + Earnings live in the rail, OUT of the dashboard flow, so
           they stay visible while the user scrolls and scroll their own
           internal content independently. -->
      <div class="flex flex-col lg:flex-row gap-6">
        <!-- Main column — all the draggable dashboard sections -->
        <div class="flex-1 min-w-0">
      <!-- Draggable Dashboard Sections.
           Auto-scroll while dragging is handled manually via @start/@end
           hooks because SortableJS 1.14's built-in scroll/bubbleScroll
           doesn't reliably scroll the window when there is no overflow
           scroll-parent in the chain. -->
      <draggable
        v-model="dashboardLayout"
        :disabled="!isCustomizing"
        item-key="id"
        class="space-y-6"
        handle=".drag-handle"
        @start="onSectionDragStart"
        @end="onSectionDragEnd"
        @change="onDragChange"
      >
        <template #item="{ element }">
          <div
            class="relative"
            :class="{ 'opacity-50': isCustomizing && !element.visible, 'hidden': getSectionDefinition(element.id)?.location === 'rail' || (!element.visible && !isCustomizing && !(element.id === 'hero-metrics' && firstAnalyticsTarget)) }"
          >
            <!-- Customize-mode header: drag handle, title, visibility toggle -->
            <div
              v-if="isCustomizing"
              class="flex items-center justify-between gap-2 px-3 py-1.5 mb-1.5 bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md"
            >
              <button
                type="button"
                class="drag-handle flex items-center gap-2 cursor-grab active:cursor-grabbing text-gray-500 hover:text-gray-900 dark:hover:text-white"
                title="Drag to reorder"
              >
                <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                  <circle cx="7" cy="5" r="1.5" />
                  <circle cx="13" cy="5" r="1.5" />
                  <circle cx="7" cy="10" r="1.5" />
                  <circle cx="13" cy="10" r="1.5" />
                  <circle cx="7" cy="15" r="1.5" />
                  <circle cx="13" cy="15" r="1.5" />
                </svg>
                <span class="text-xs font-medium">{{ getSectionDefinition(element.id)?.title || element.id }}</span>
              </button>
              <button
                type="button"
                class="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded transition-colors"
                :class="element.visible ? 'text-primary-700 dark:text-primary-400 hover:bg-primary-50 dark:hover:bg-primary-900/30' : 'text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700'"
                :title="element.visible ? 'Hide section' : 'Show section'"
                @click="toggleSectionVisibility(element.id)"
              >
                <svg v-if="element.visible" class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
                <svg v-else class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                </svg>
                <span class="hidden sm:inline">{{ element.visible ? 'Visible' : 'Hidden' }}</span>
              </button>
            </div>

            <!-- Hidden sections collapse to just their header row in customize
                 mode: the "Hidden" eye state already says everything, and nine
                 stacked placeholder cards (mostly legacy duplicates of visible
                 widgets) made the picker a wall of noise. Legacy entries get a
                 hint about which current section replaced them. -->
            <div
              v-if="!element.visible && isCustomizing && legacyReplacementHint(element.id)"
              class="px-3 pb-1.5 -mt-1 text-xs text-gray-400 dark:text-gray-500"
            >
              Replaced by {{ legacyReplacementHint(element.id) }} — enable only if you want both.
            </div>
            <template v-if="element.visible || (element.id === 'hero-metrics' && firstAnalyticsTarget)">
            <!-- Hero Metrics Ribbon -->
            <template v-if="element.id === 'hero-metrics'">
              <HeroMetricsRibbon :analytics="firstAnalyticsTarget ? firstAnalyticsData || emptyTourAnalytics : analytics" :range-label="firstAnalyticsTarget ? 'All time · Your trades' : heroRangeLabel" :spotlight="firstAnalyticsTarget" :r-mode="dashboardRMode" @update:r-mode="setDashboardRMode" />
            </template>

            <!-- AI Insight of the Day -->
            <template v-if="element.id === 'ai-insight'">
              <div v-if="showProLock" class="card" data-testid="ai-insight-locked">
                <div class="card-body">
                  <h3 class="heading-card">AI Insight</h3>
                  <ProUpgradePrompt
                    variant="compact"
                    feature="ai_analysis"
                    description="Get a daily AI insight on your trading patterns with TradeTally Pro."
                  />
                </div>
              </div>
              <AiInsightCard
                v-else-if="isProUser && !onboardingBusy"
                :insights="aiInsights"
                :loading="aiInsightLoading"
                :error="aiInsightError"
                @refresh="fetchAiInsight"
              />
            </template>

            <!-- Equity Curve + Calendar Heatmap -->
            <template v-if="element.id === 'equity-and-calendar'">
              <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div class="lg:col-span-2">
                  <div class="card-dense h-full flex flex-col">
                    <div class="px-4 py-3 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
                      <h3 class="heading-card">Cumulative P&amp;L</h3>
                      <span class="text-xs text-gray-500 dark:text-gray-400 text-mono-num">
                        {{ analytics?.dailyPnL?.length || 0 }} {{ analytics?.dailyPnL?.length === 1 ? 'day' : 'days' }}
                      </span>
                    </div>
                    <!-- Body grows to fill the card so the chart matches the
                         height of the calendar beside it. flex-1 + min-h-0
                         lets the chart container stretch; the 280px floor
                         keeps it usable when stacked on mobile. -->
                    <div class="card-dense-body flex-1 min-h-0 flex flex-col">
                      <div v-if="(analytics?.dailyPnL?.length || 0) === 0" class="flex-1 flex items-center justify-center text-center text-sm text-gray-500 dark:text-gray-400">
                        Your equity curve appears here once you log trades.
                      </div>
                      <div v-else class="flex-1 min-h-[280px]">
                        <EquityCurveChart
                          :daily-pn-l="analytics?.dailyPnL || []"
                          :currency-symbol="currencySymbol"
                          @select-date="navigateToTradesByDate"
                        />
                      </div>
                    </div>
                  </div>
                </div>
                <div>
                  <CalendarHeatmap :daily-pn-l="analytics?.dailyPnL || []" />
                </div>
              </div>
            </template>

            <!-- Momentum + Risk Signals (side-by-side) -->
            <template v-if="element.id === 'momentum-and-risk'">
              <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <StreakMomentumCard
                  :streaks="analytics?.streaks || null"
                  :daily-pn-l="analytics?.dailyPnL || []"
                />
                <BehavioralAlertsCard
                  :summary="behavioralSummary"
                  :loading="behavioralLoading"
                  :upgrade-required="behavioralUpgradeRequired"
                  :fetch-status="behavioralFetchStatus"
                  :error="behavioralError"
                />
              </div>
            </template>

            <!-- Recent Trades Timeline (standalone — legacy / power-user) -->
            <template v-if="element.id === 'recent-trades'">
              <RecentTradesTimeline :trades="recentTrades" :loading="recentTradesLoading" />
            </template>

            <!-- Recent Trades + Win/Loss Distribution (combined, default).
                 Split is 3fr / 2fr — Recent Trades stays larger but Win Rate
                 gets meaningfully more breathing room than a 2/1 split. -->
            <template v-if="element.id === 'recent-trades-and-distribution'">
              <div class="grid grid-cols-1 lg:grid-cols-5 gap-6">
                <div class="lg:col-span-3">
                  <RecentTradesTimeline :trades="recentTrades" :loading="recentTradesLoading" />
                </div>
                <div class="lg:col-span-2">
                  <WinLossPulse
                    :summary="analytics?.summary || {}"
                    @navigate="navigateToTradesByPnLType"
                  />
                </div>
              </div>
            </template>

            <!-- Market Risk Indicators (macro valuation/stress gauges) -->
            <template v-if="element.id === 'market-risk'">
              <MarketRiskCard />
            </template>

            <!-- News + Upcoming Earnings now render in the sticky right rail
                 outside the draggable area, not as a section. -->

            <!-- Today's Journal Entry -->
            <template v-if="element.id === 'journal-entry'">
              <TodaysJournalEntry :key="journalRefreshKey" />
            </template>

            <!-- Open Trades Section -->
            <template v-if="element.id === 'open-positions'">
              <div v-if="openTrades.length > 0" class="card">
                <div class="card-body">
                  <div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div class="flex items-center">
                      <h3 class="heading-card">Open Positions</h3>
                      <button 
                        @click="navigateToOpenTrades"
                        class="btn-link ml-3"
                      >
                        View all →
                      </button>
                    </div>
                    <div class="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:justify-end">
                      <div class="segmented min-w-0" role="group" aria-label="Open positions view">
                        <button
                          v-for="view in OPEN_POSITIONS_VIEWS"
                          :key="view.id"
                          type="button"
                          :aria-pressed="open_positions_view === view.id"
                          @click="set_open_positions_view(view.id)"
                          class="segment"
                          :class="open_positions_view === view.id ? 'segment-active' : ''"
                        >
                          {{ view.label }}
                        </button>
                      </div>
                      <div v-if="loading" class="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-400">
                        <div class="spinner spinner-xs h-3 w-3"></div>
                        <span>Updating...</span>
                      </div>
                      <span class="badge-primary">
                        {{ openTrades.length }} {{ openTrades.length === 1 ? 'position' : 'positions' }}
                      </span>
                    </div>
                  </div>
                  <!-- Mobile Card View -->
                  <div class="block lg:hidden space-y-3">
            <div v-for="position in displayedOpenTrades" :key="getOpenPositionKey(position)" class="table-card-item">
              <!-- Position Header -->
              <div class="flex justify-between items-start mb-3 pb-3 border-b border-gray-200 dark:border-gray-700">
                <div class="flex items-center gap-3">
                  <StockLogo
                    :symbol="position.symbol"
                    size-class="w-10 h-10"
                  />
                  <div>
                    <div class="text-lg font-bold text-gray-900 dark:text-white">
                      {{ position.symbol }}
                    </div>
                    <div v-if="formatOptionContract(position)" class="text-xs text-gray-500 dark:text-gray-400">
                      {{ formatOptionContract(position) }}
                    </div>
                    <span class="badge mt-1"
                      :class="[
                        position.side === 'long'
                          ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                          : position.side === 'short'
                          ? 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                          : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
                      ]">
                      {{ position.side === 'neutral' ? 'hedged' : position.side }}
                    </span>
                  </div>
                </div>
                <div v-if="position.requires_manual_price" class="text-right">
                  <template v-if="getOptionPnL(position).unrealizedPnL !== null">
                    <div class="text-lg font-bold" :class="[
                      pnlClass(getOptionPnL(position).unrealizedPnL)
                    ]">
                      {{ formatSignedPositionAmount(getOptionPnL(position).unrealizedPnL, position) }}
                    </div>
                    <div class="text-xs font-medium" :class="[ getOptionPnL(position).unrealizedPnLPercent >= 0 ? 'text-green-700 dark:text-green-400' : 'text-red-600 dark:text-red-400' ]">
                      {{ formatDecimal(getOptionPnL(position).unrealizedPnLPercent, { digits: 1, showSign: true, nullValue: '0.0' }) }}%
                    </div>
                  </template>
                  <span v-else class="text-xs text-gray-500 dark:text-gray-400">Enter premium below</span>
                </div>
                <div v-else-if="position.unrealizedPnL !== null" class="text-right">
                  <div class="text-lg font-bold" :class="[
                    pnlClass(position.unrealizedPnL)
                  ]">
                    {{ formatSignedPositionAmount(position.unrealizedPnL, position) }}
                  </div>
                  <div class="text-xs font-medium" :class="pnlClass(position.unrealizedPnLPercent)">
                    {{ formatDecimal(position.unrealizedPnLPercent, { digits: 1, showSign: true }) }}%
                  </div>
                </div>
              </div>

              <!-- Key Metrics Grid -->
              <div class="grid grid-cols-2 gap-3 mb-3">
                <div class="table-card-row">
                  <span class="table-card-label">Traded</span>
                  <span class="table-card-value">
                    {{ (position.totalSharesTraded || position.totalQuantity || 0).toLocaleString() }}
                  </span>
                </div>
                <div class="table-card-row">
                  <span class="table-card-label">Shares Held</span>
                  <span class="table-card-value">
                    {{ position.totalQuantity === 0 ? 'Hedged' : (position.totalQuantity || 0).toLocaleString() }}
                  </span>
                </div>
                <div class="table-card-row">
                  <span class="table-card-label">Avg Price</span>
                  <span class="table-card-value">{{ formatPositionPrice(position.avgPrice, position) }}</span>
                </div>
                <div class="table-card-row">
                  <span class="table-card-label">Total Cost</span>
                  <span class="table-card-value">{{ formatPositionAmount(position.totalCost, position) }}</span>
                </div>
                <div class="table-card-row">
                  <span class="table-card-label">{{ position.requires_manual_price ? 'Premium' : 'Current Price' }}<span v-if="position.quoteSource === 'alpaca'" class="ml-1 text-gray-400 font-normal">(via Alpaca)</span></span>
                  <span class="table-card-value">
                    <template v-if="position.requires_manual_price">
                      <div class="flex items-center space-x-1">
                        <span class="text-xs text-gray-500 dark:text-gray-400">{{ currencySymbol }}</span>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder="Enter"
                          :value="getManualOptionPrice(position) ?? ''"
                          @input="setManualOptionPrice(position, $event.target.value)"
                          class="input input-sm w-20 text-right font-bold"
                        />
                      </div>
                    </template>
                    <template v-else>
                      <span v-if="position.currentPrice !== null">{{ formatPositionPrice(position.currentPrice, position) }}</span>
                      <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                    </template>
                  </span>
                </div>
              </div>

              <div class="table-card-row mb-3" title="Price change since previous close × current holdings">
                <span class="table-card-label">Daily P&amp;L</span>
                <span v-if="daily_position_pnl(position) !== null" class="table-card-value" :class="pnlClass(daily_position_pnl(position))">
                  {{ formatSignedPositionAmount(daily_position_pnl(position), position) }}
                </span>
                <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
              </div>

              <div v-if="open_positions_view !== 'basic'" class="mb-3">
                <div class="table-card-label mb-1.5">{{ open_positions_view === 'range' ? '52-week range' : 'Stop → Target' }}</div>
                <PositionRangeBar
                  v-if="position_bars[getOpenPositionKey(position)]"
                  v-bind="bar_props(position)"
                />
                <div v-else-if="position_bar_loading(position)" class="space-y-1.5" aria-busy="true" data-testid="position-range-loading">
                  <span class="sr-only">Loading 52-week range</span>
                  <div class="skeleton h-2 w-full rounded-full"></div>
                  <div class="skeleton h-2.5 w-24 rounded"></div>
                </div>
                <span v-else class="text-xs text-gray-500 dark:text-gray-400">{{ position_bar_empty_text(position) }}</span>
              </div>

              <!-- Individual Trades (only show when position has multiple trades) -->
              <div v-if="position.trades.length > 1" class="pt-3 border-t border-gray-200 dark:border-gray-700">
                <div class="text-xs text-gray-500 dark:text-gray-400 mb-2">
                  {{ position.trades.length }} trades
                </div>
                <div class="space-y-2">
                  <div v-for="trade in position.trades" :key="trade.id"
                       class="flex justify-between items-center text-sm bg-gray-50 dark:bg-gray-900 rounded px-3 py-2">
                    <div class="flex items-center space-x-2">
                      <span class="text-xs text-gray-500">Trade #{{ trade.id }}</span>
                      <span class="badge"
                        :class="[
                          trade.side === 'long'
                            ? 'bg-green-50 text-green-700 dark:bg-green-900/10 dark:text-green-400'
                            : 'bg-red-50 text-red-700 dark:bg-red-900/10 dark:text-red-400'
                        ]">
                        {{ trade.side }}
                      </span>
                      <span class="text-xs text-gray-600 dark:text-gray-400">
                        {{ (trade.quantity || 0).toLocaleString() }} @ {{ formatPositionCurrency(trade.entry_price, position) }}
                      </span>
                    </div>
                    <router-link
                      :to="`/trades/${trade.id}`"
                      class="text-xs text-primary-700 hover:text-primary-900 dark:hover:text-primary-400 font-medium"
                    >
                      View →
                    </router-link>
                  </div>
                </div>
              </div>
              <!-- Single trade: just show a View link -->
              <div v-else class="pt-3 border-t border-gray-200 dark:border-gray-700">
                <router-link
                  :to="`/trades/${position.trades[0].id}`"
                  class="text-sm text-primary-700 hover:text-primary-900 dark:hover:text-primary-400 font-medium"
                >
                  View →
                </router-link>
              </div>
            </div>

            <!-- Total Summary Card -->
            <div class="bg-gray-50 dark:bg-gray-800 rounded-lg p-4 border-2 border-gray-300 dark:border-gray-600">
              <div class="flex justify-between items-center">
                <div class="text-sm font-bold text-gray-900 dark:text-white">Total Position</div>
                <div class="text-right">
                  <div class="text-sm font-bold text-gray-900 dark:text-white">
                    {{ totalOpenCostLabel }}
                  </div>
                  <div v-if="totalUnrealizedPnLAccount !== null" class="text-sm font-bold" :class="[
                    pnlClass(totalUnrealizedPnLAccount)
                  ]">
                    {{ totalUnrealizedPnLLabel }}
                  </div>
                </div>
              </div>
              <div v-if="total_daily_pnl !== null" class="flex justify-between items-center mt-2 pt-2 border-t border-gray-200 dark:border-gray-700 text-sm">
                <span class="text-gray-600 dark:text-gray-400">Daily P&amp;L<span v-if="daily_pnl_partial"> (partial)</span></span>
                <span class="font-bold whitespace-nowrap" :class="pnlClass(total_daily_pnl)">
                  {{ formatSignedCurrency(total_daily_pnl, { currency: accountCurrency }) }}
                </span>
              </div>
            </div>
                  </div>

                  <!-- Desktop Table View -->
                  <div class="hidden lg:block overflow-x-auto">
            <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
              <thead class="table-head">
                <tr class="table-th whitespace-nowrap">
                  <th class="px-3 py-2 text-left table-th">Symbol</th>
                  <th class="px-3 py-2 text-left table-th">Side</th>
                  <th class="px-3 py-2 text-right table-th">Shares</th>
                  <th class="px-3 py-2 text-right table-th">Avg Entry</th>
                  <th class="px-3 py-2 text-right table-th">Price</th>
                  <th v-if="open_positions_view === 'basic'" class="px-3 py-2 text-right table-th">Cost</th>
                  <th class="px-3 py-2 text-right table-th">Value</th>
                  <th class="px-3 py-2 text-right table-th">Unrealized P&amp;L</th>
                  <th class="px-3 py-2 text-right table-th" title="Price change since previous close × current holdings">Daily P&amp;L</th>
                  <th v-if="open_positions_view !== 'basic'" class="px-3 py-2 pl-6 text-left table-th">
                    {{ open_positions_view === 'range' ? '52-week range' : 'Stop → Target' }}
                  </th>
                  <th class="px-3 py-2 table-th"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200 dark:divide-gray-700 text-sm whitespace-nowrap tabular-nums">
                <template v-for="position in displayedOpenTrades" :key="getOpenPositionKey(position)">
                  <!-- Position Summary Row -->
                  <tr :class="position.trades.length > 1 ? 'bg-gray-50 dark:bg-gray-800/50' : ''">
                    <td class="px-3 py-2">
                      <div class="flex items-center gap-2.5">
                        <StockLogo
                          :symbol="position.symbol"
                          size-class="w-8 h-8"
                        />
                        <div>
                          <div class="font-semibold text-gray-900 dark:text-white">{{ position.symbol }}</div>
                          <div v-if="formatOptionContract(position)" class="text-xs text-gray-500 dark:text-gray-400">
                            {{ formatOptionContract(position) }}
                          </div>
                          <div v-else-if="position.trades.length > 1" class="text-xs text-gray-500 dark:text-gray-400">
                            {{ position.trades.length }} trades
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="px-3 py-2">
                      <span class="badge"
                        :class="[
                          position.side === 'long'
                            ? 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
                            : position.side === 'short'
                            ? 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
                            : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
                        ]">
                        {{ position.side === 'neutral' ? 'hedged' : position.side }}
                      </span>
                    </td>
                    <td class="text-right text-gray-900 dark:text-white px-3 py-2">
                      {{ position.totalQuantity === 0 ? 'Hedged' : (position.totalQuantity || 0).toLocaleString() }}
                      <div
                        v-if="Number(position.totalSharesTraded) && Number(position.totalSharesTraded) !== Number(position.totalQuantity)"
                        class="text-xs text-gray-500 dark:text-gray-400"
                      >
                        {{ Number(position.totalSharesTraded).toLocaleString() }} traded
                      </div>
                    </td>
                    <td class="text-right text-gray-900 dark:text-white px-3 py-2">
                      {{ formatPositionPrice(position.avgPrice, position) }}
                    </td>
                    <td class="text-right px-3 py-2">
                      <!-- Option: manual premium input -->
                      <template v-if="position.requires_manual_price">
                        <div class="flex items-center justify-end space-x-1">
                          <span class="text-xs text-gray-500 dark:text-gray-400">{{ currencySymbol }}</span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="Premium"
                            :value="getManualOptionPrice(position) ?? ''"
                            @input="setManualOptionPrice(position, $event.target.value)"
                            class="input input-sm w-20 text-right"
                          />
                        </div>
                      </template>
                      <!-- Stock/Future: quoted price -->
                      <template v-else>
                        <div v-if="position.currentPrice !== null" class="text-gray-900 dark:text-white">
                          {{ formatPositionPrice(position.currentPrice, position) }}
                          <div v-if="position.dayChangePercent !== undefined && position.dayChangePercent !== null" class="text-xs" :class="[
                            pnlClass(position.dayChangePercent)
                          ]" :title="position.dayChange !== undefined ? formatSignedPositionCurrency(position.dayChange, position) + ' today' : undefined">
                            {{ formatDecimal(position.dayChangePercent, { digits: 1, showSign: true }) }}%
                          </div>
                          <div v-if="position.quoteSource === 'alpaca'" class="text-xs text-gray-500 dark:text-gray-400">via Alpaca</div>
                        </div>
                        <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                      </template>
                    </td>
                    <td v-if="open_positions_view === 'basic'" class="text-right text-gray-900 dark:text-white px-3 py-2" :title="nativeAmountTitle(position.totalCost, position)">
                      {{ formatPositionAmount(position.totalCost, position) }}
                    </td>
                    <td class="text-right px-3 py-2">
                      <template v-if="position.requires_manual_price">
                        <span v-if="getOptionPnL(position).currentValue !== null" class="text-gray-900 dark:text-white" :title="nativeAmountTitle(getOptionPnL(position).currentValue, position)">
                          {{ formatPositionAmount(getOptionPnL(position).currentValue, position) }}
                        </span>
                        <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                      </template>
                      <template v-else>
                        <span v-if="position.currentValue !== null" class="text-gray-900 dark:text-white" :title="nativeAmountTitle(position.currentValue, position)">
                          {{ formatPositionAmount(position.currentValue, position) }}
                        </span>
                        <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                      </template>
                    </td>
                    <td class="text-right px-3 py-2">
                      <template v-if="position.requires_manual_price">
                        <div v-if="getOptionPnL(position).unrealizedPnL !== null" :title="nativeAmountTitle(getOptionPnL(position).unrealizedPnL, position)">
                          <div class="font-semibold" :class="pnlClass(getOptionPnL(position).unrealizedPnL)">
                            {{ formatSignedPositionAmount(getOptionPnL(position).unrealizedPnL, position) }}
                          </div>
                          <div class="text-xs" :class="pnlClass(getOptionPnL(position).unrealizedPnLPercent)">
                            {{ formatDecimal(getOptionPnL(position).unrealizedPnLPercent, { digits: 1, showSign: true, nullValue: '0.0' }) }}%
                          </div>
                        </div>
                        <span v-else class="text-xs text-gray-500 dark:text-gray-400">Enter premium</span>
                      </template>
                      <template v-else>
                        <div v-if="position.unrealizedPnL !== null" :title="nativeAmountTitle(position.unrealizedPnL, position)">
                          <div class="font-semibold" :class="pnlClass(position.unrealizedPnL)">
                            {{ formatSignedPositionAmount(position.unrealizedPnL, position) }}
                          </div>
                          <div class="text-xs" :class="pnlClass(position.unrealizedPnLPercent)">
                            {{ formatDecimal(position.unrealizedPnLPercent, { digits: 1, showSign: true }) }}%
                          </div>
                        </div>
                        <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                      </template>
                    </td>
                    <td class="text-right px-3 py-2">
                      <span
                        v-if="daily_position_pnl(position) !== null"
                        class="font-semibold"
                        :class="pnlClass(daily_position_pnl(position))"
                        :title="nativeAmountTitle(daily_position_pnl(position), position)"
                      >
                        {{ formatSignedPositionAmount(daily_position_pnl(position), position) }}
                      </span>
                      <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                    </td>
                    <td v-if="open_positions_view !== 'basic'" class="pl-6 min-w-[220px] w-[260px] px-3 py-2">
                      <PositionRangeBar
                        v-if="position_bars[getOpenPositionKey(position)]"
                        v-bind="bar_props(position)"
                      />
                      <div v-else-if="position_bar_loading(position)" class="space-y-1.5" aria-busy="true" data-testid="position-range-loading">
                        <span class="sr-only">Loading 52-week range</span>
                        <div class="skeleton h-2 w-full rounded-full"></div>
                        <div class="skeleton h-2.5 w-24 rounded"></div>
                      </div>
                      <span v-else class="text-xs text-gray-500 dark:text-gray-400">{{ position_bar_empty_text(position) }}</span>
                    </td>
                    <td class="text-right px-3 py-2">
                      <router-link
                        v-if="position.trades.length === 1"
                        :to="`/trades/${position.trades[0].id}`"
                        class="text-primary-700 hover:text-primary-900 dark:text-primary-400 dark:hover:text-primary-300 font-medium text-xs"
                      >
                        View
                      </router-link>
                    </td>
                  </tr>

                  <!-- Individual Trade Rows (only show when position has multiple trades) -->
                  <tr v-if="position.trades.length > 1" v-for="trade in position.trades" :key="trade.id" class="text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800">
                    <td class="px-3 py-2 pl-14 text-xs">
                      Trade #{{ trade.id }}
                      <span class="ml-1 text-gray-400">{{ formatDate(trade.trade_date) }}</span>
                    </td>
                    <td class="px-3 py-2">
                      <span class="badge"
                        :class="[
                          trade.side === 'long'
                            ? 'bg-green-50 text-green-700 dark:bg-green-900/10 dark:text-green-400'
                            : 'bg-red-50 text-red-700 dark:bg-red-900/10 dark:text-red-400'
                        ]">
                        {{ trade.side }}
                      </span>
                    </td>
                    <td class="px-3 py-2 text-right">{{ (trade.quantity || 0).toLocaleString() }}</td>
                    <td class="px-3 py-2 text-right">{{ formatPositionCurrency(trade.entry_price, position) }}</td>
                    <td class="text-right text-mono-num px-3 py-2"></td>
                    <td v-if="open_positions_view === 'basic'" class="px-3 py-2 text-right" :title="nativeAmountTitle(trade.entry_price * trade.quantity, position)">
                      {{ formatPositionAmount(trade.entry_price * trade.quantity, position) }}
                    </td>
                    <td class="text-right text-mono-num px-3 py-2"></td>
                    <td class="text-right text-mono-num px-3 py-2"></td>
                    <td class="text-right text-mono-num px-3 py-2"></td>
                    <td v-if="open_positions_view !== 'basic'" class="px-3 py-2"></td>
                    <td class="px-3 py-2 text-right">
                      <router-link
                        :to="`/trades/${trade.id}`"
                        class="text-primary-700 hover:text-primary-900 dark:text-primary-400 dark:hover:text-primary-300 font-medium text-xs"
                      >
                        View
                      </router-link>
                    </td>
                  </tr>
                </template>
              </tbody>
              <tfoot class="border-t-2 border-gray-300 dark:border-gray-600 text-sm whitespace-nowrap tabular-nums">
                <tr>
                  <td colspan="5" class="text-left font-semibold text-gray-900 dark:text-white px-3 py-2">
                    Total
                    <span
                      v-if="hasMixedCurrencies"
                      class="ml-1 font-normal text-xs text-gray-500 dark:text-gray-400"
                      :title="totalsArePartial
                        ? `Converted to ${accountCurrency}; positions with no exchange rate are excluded`
                        : `Positions converted to ${accountCurrency} at current rates`"
                    >
                      ({{ accountCurrency }}<template v-if="totalsArePartial">, partial</template>)
                    </span>
                  </td>
                  <td v-if="open_positions_view === 'basic'" class="text-right font-semibold text-gray-900 dark:text-white px-3 py-2">
                    {{ totalOpenCostLabel }}
                  </td>
                  <td class="text-right font-semibold text-gray-900 dark:text-white px-3 py-2">
                    <span v-if="totalCurrentValueLabel">{{ totalCurrentValueLabel }}</span>
                    <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                  </td>
                  <td class="text-right px-3 py-2">
                    <div v-if="totalUnrealizedPnLAccount !== null">
                      <div class="font-semibold" :class="pnlClass(totalUnrealizedPnLAccount)">
                        {{ totalUnrealizedPnLLabel }}
                      </div>
                      <div class="text-xs" :class="pnlClass(totalUnrealizedPnLPercent)">
                        {{ formatDecimal(totalUnrealizedPnLPercent, { digits: 1, showSign: true }) }}%
                      </div>
                    </div>
                    <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                  </td>
                  <td class="text-right px-3 py-2">
                    <span v-if="total_daily_pnl !== null" class="font-semibold" :class="pnlClass(total_daily_pnl)">
                      {{ formatSignedCurrency(total_daily_pnl, { currency: accountCurrency }) }}
                    </span>
                    <span v-else class="text-xs text-gray-500 dark:text-gray-400">-</span>
                    <div v-if="daily_pnl_partial && total_daily_pnl !== null" class="text-xs text-gray-500 dark:text-gray-400">Partial</div>
                  </td>
                  <td v-if="open_positions_view !== 'basic'" class="px-3 py-2"></td>
                  <td class="px-3 py-2"></td>
                </tr>
              </tfoot>
            </table>
                  </div>

                  <!-- Show all / Show less toggle. Only rendered when the
                       user actually has more positions than the preview cap,
                       to avoid a useless button when they have ≤5. -->
                  <div
                    v-if="hasMoreOpenTrades"
                    class="mt-4 pt-3 border-t border-gray-200 dark:border-gray-700 flex items-center justify-center"
                  >
                    <button
                      type="button"
                      class="btn-link"
                      @click="showAllOpenTrades = !showAllOpenTrades"
                    >
                      <template v-if="showAllOpenTrades">
                        Show less
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 15l7-7 7 7" />
                        </svg>
                      </template>
                      <template v-else>
                        Show all {{ openTrades.length }} positions
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
                        </svg>
                      </template>
                    </button>
                  </div>
                </div>
              </div>
            </template>

            <!-- Key Metrics Cards -->
            <template v-if="element.id === 'key-metrics'">
              <!-- Skeleton while analytics loads -->
              <div v-if="analyticsLoading" class="flex-card-container">
                <div v-for="n in 4" :key="n" class="card card-mobile-safe flex-1">
                  <div class="card-body">
                    <div class="skeleton h-4 w-20"></div>
                    <div class="skeleton mt-3 h-8 w-28"></div>
                    <div class="skeleton mt-3 h-3 w-24"></div>
                  </div>
                </div>
              </div>
              <div v-else class="flex-card-container">
                <div class="card card-mobile-safe flex-1">
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Total P&L
                    </dt>
                    <div class="mt-1 space-y-2">
                      <div>
                        <div class="text-label">Gross</div>
                        <dd class="stat-value whitespace-nowrap text-mono-num" :class="[
                          pnlClass(dashboardGrossPnl)
                        ]">
                          {{ formatCurrency(dashboardGrossPnl) }}
                        </dd>
                      </div>
                      <div>
                        <div class="text-label">Net</div>
                        <dd class="text-base sm:text-lg font-semibold whitespace-nowrap" :class="[
                          pnlClass(dashboardNetPnl)
                        ]">
                          {{ formatCurrency(dashboardNetPnl) }}
                        </dd>
                      </div>
                    </div>
                    <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      {{ calculationMethod }} net avg: {{ formatCurrency(dashboardAvgNetPnl) }}
                    </div>
                  </div>
                </div>

                <div class="card card-mobile-safe flex-1">
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Win Rate
                    </dt>
                    <dd class="mt-1 stat-value whitespace-nowrap" :class="[
                      winRateClass(analytics.summary.winRate)
                    ]">
                      {{ formatPercent(analytics.summary.winRate) }}%
                    </dd>
                    <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      {{ analytics.summary.winningTrades }}/{{ analytics.summary.totalTrades }} trades
                    </div>
                  </div>
                </div>

                <div class="card card-mobile-safe flex-1">
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Profit Factor
                    </dt>
                    <dd class="mt-1 stat-value whitespace-nowrap" :class="[
                      profitFactorClass(analytics.summary.profitFactor)
                    ]" :title="profitFactorTitle(analytics.summary.profitFactor)">
                      {{ formatProfitFactor(analytics.summary.profitFactor) }}
                    </dd>
                    <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      {{ analytics.summary.profitFactor >= 1 ? 'Profitable' : 'Unprofitable' }}
                    </div>
                  </div>
                </div>

                <div
                  class="card card-mobile-safe flex-1 cursor-pointer transition-shadow focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
                  role="button"
                  tabindex="0"
                  aria-label="View max drawdown trades"
                  @click="navigateToAnalytics('drawdown')"
                  @keydown.enter.prevent="navigateToAnalytics('drawdown')"
                  @keydown.space.prevent="navigateToAnalytics('drawdown')"
                >
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Max Drawdown
                    </dt>
                    <dd class="mt-1 stat-value text-red-600 dark:text-red-400 whitespace-nowrap">
                      {{ formatCurrency(analytics.summary.maxDrawdown, { abs: true }) }}
                    </dd>
                    <div class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      Peak decline
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <!-- Additional Metrics Row -->
            <template v-if="element.id === 'additional-metrics'">
              <div v-if="analyticsLoading" class="flex-card-container">
                <div v-for="n in 4" :key="n" class="card card-mobile-safe flex-1">
                  <div class="card-body">
                    <div class="skeleton h-4 w-20"></div>
                    <div class="skeleton mt-3 h-7 w-24"></div>
                  </div>
                </div>
              </div>
              <div v-else class="flex-card-container">
                <div
                  class="card card-mobile-safe flex-1 cursor-pointer transition-shadow focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
                  role="button"
                  tabindex="0"
                  :aria-label="`View ${calculationMethod} winning trades`"
                  @click="navigateToTradesFiltered('avgWin')"
                  @keydown.enter.prevent="navigateToTradesFiltered('avgWin')"
                  @keydown.space.prevent="navigateToTradesFiltered('avgWin')"
                >
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      {{ calculationMethod }} Win
                    </dt>
                    <dd class="stat-value stat-value-sm mt-1 text-green-700 dark:text-green-400 whitespace-nowrap">
                      {{ formatCurrency(analytics.summary.avgWin) }}
                    </dd>
                  </div>
                </div>

                <div
                  class="card card-mobile-safe flex-1 cursor-pointer transition-shadow focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
                  role="button"
                  tabindex="0"
                  :aria-label="`View ${calculationMethod} losing trades`"
                  @click="navigateToTradesFiltered('avgLoss')"
                  @keydown.enter.prevent="navigateToTradesFiltered('avgLoss')"
                  @keydown.space.prevent="navigateToTradesFiltered('avgLoss')"
                >
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      {{ calculationMethod }} Loss
                    </dt>
                    <dd class="stat-value stat-value-sm mt-1 text-red-600 dark:text-red-400 whitespace-nowrap">
                      {{ formatCurrency(analytics.summary.avgLoss, { abs: true }) }}
                    </dd>
                  </div>
                </div>

                <div
                  class="card card-mobile-safe flex-1 cursor-pointer transition-shadow focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
                  role="button"
                  tabindex="0"
                  aria-label="View best trade"
                  @click="navigateToTradesFiltered('best')"
                  @keydown.enter.prevent="navigateToTradesFiltered('best')"
                  @keydown.space.prevent="navigateToTradesFiltered('best')"
                >
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Best Trade
                    </dt>
                    <dd class="stat-value stat-value-sm mt-1 text-green-700 dark:text-green-400 whitespace-nowrap">
                      {{ formatCurrency(analytics.summary.bestTrade) }}
                    </dd>
                  </div>
                </div>

                <div
                  class="card card-mobile-safe flex-1 cursor-pointer transition-shadow focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-gray-900"
                  role="button"
                  tabindex="0"
                  aria-label="View worst trade"
                  @click="navigateToTradesFiltered('worst')"
                  @keydown.enter.prevent="navigateToTradesFiltered('worst')"
                  @keydown.space.prevent="navigateToTradesFiltered('worst')"
                >
                  <div class="card-body">
                    <dt class="text-data-secondary truncate">
                      Worst Trade
                    </dt>
                    <dd class="stat-value stat-value-sm mt-1 text-red-600 dark:text-red-400 whitespace-nowrap">
                      {{ formatCurrency(analytics.summary.worstTrade) }}
                    </dd>
                  </div>
                </div>
              </div>
            </template>

            <!-- Charts Row -->
            <template v-if="element.id === 'charts'">
              <!-- Equity curve moved to the equity-and-calendar section.
                   This section now hosts just the Win/Loss Distribution. -->
              <div v-if="analyticsLoading" class="grid grid-cols-1 gap-6">
                <div class="card">
                  <div class="card-body">
                    <div class="skeleton h-4 w-40 mb-4"></div>
                    <div class="skeleton h-64"></div>
                  </div>
                </div>
              </div>
              <div v-else class="grid grid-cols-1">
                <!-- Win/Loss Distribution -->
                <div class="card">
                  <div class="card-body">
                    <h3 class="heading-card mb-4">
                      Win/Loss Distribution
                    </h3>
                    <div class="h-64 relative">
                      <WinLossDistributionChart
                        :summary="analytics?.summary || {}"
                        @select-segment="navigateToTradesByPnLType"
                      />
                      <!-- Center label below the arc -->
                      <div class="absolute bottom-0 left-0 right-0 flex justify-center pointer-events-none" style="margin-bottom: 0.25rem;">
                        <div class="text-center">
                          <div class="stat-value text-gray-900 dark:text-white">
                            {{ computedWinRate }}%
                          </div>
                          <div class="table-th">
                            Win Rate
                          </div>
                        </div>
                      </div>
                    </div>
                    <!-- Custom legend -->
                    <div class="flex justify-center gap-5 mt-2">
                      <button
                        class="flex items-center gap-1.5 text-sm cursor-pointer hover:opacity-80 transition-opacity"
                        @click="navigateToTradesByPnLType('profit')"
                      >
                        <span class="w-2.5 h-2.5 rounded-full bg-green-500"></span>
                        <span class="text-gray-600 dark:text-gray-400">{{ parseInt(analytics?.summary?.winningTrades) || 0 }} Wins</span>
                      </button>
                      <button
                        class="flex items-center gap-1.5 text-sm cursor-pointer hover:opacity-80 transition-opacity"
                        @click="navigateToTradesByPnLType('loss')"
                      >
                        <span class="w-2.5 h-2.5 rounded-full bg-red-500"></span>
                        <span class="text-gray-600 dark:text-gray-400">{{ parseInt(analytics?.summary?.losingTrades) || 0 }} Losses</span>
                      </button>
                      <button
                        class="flex items-center gap-1.5 text-sm cursor-pointer hover:opacity-80 transition-opacity"
                        @click="navigateToTradesByPnLType('breakeven')"
                      >
                        <span class="w-2.5 h-2.5 rounded-full bg-gray-400"></span>
                        <span class="text-gray-600 dark:text-gray-400">{{ parseInt(analytics?.summary?.breakevenTrades) || 0 }} BE</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <!-- Daily Win Rate Chart Row -->
            <template v-if="element.id === 'win-rate-chart'">
              <div class="grid grid-cols-1 gap-8">
                <div class="card">
                  <div class="card-body">
                    <h3 class="heading-card mb-4">
                      Daily Win Rate &amp; P/L Ratio
                    </h3>
                    <div class="h-80">
                      <WinRateChart
                        :daily-win-rate="analytics?.dailyWinRate || []"
                        @select-date="navigateToTradesByDate"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <!-- Performance Tables Row -->
            <template v-if="element.id === 'performance-tables'">
              <div class="grid grid-cols-1 lg:grid-cols-2 gap-8">
                <!-- Performance by Symbol -->
                <div class="card min-w-0">
                  <div class="card-body">
                    <h3 class="heading-card mb-4">
                      Performance by Symbol
                    </h3>
                    <div class="overflow-x-auto">
                      <table class="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                        <thead class="table-head">
                          <tr>
                            <th class="px-3 py-2 text-left table-th">
                              Symbol
                            </th>
                            <th class="px-3 py-2 text-right table-th">
                              Trades
                            </th>
                            <th class="px-3 py-2 text-right table-th">
                              P&L
                            </th>
                            <th class="px-3 py-2 text-right table-th">
                              Avg
                            </th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
                          <tr v-for="symbol in analytics.performanceBySymbol.slice(0, 10)" :key="symbol.symbol" 
                              @click="navigateToTradesWithSymbol(symbol.symbol)"
                              class="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
                            <td class="px-3 py-2 text-sm font-medium text-gray-900 dark:text-white">
                              <div class="flex items-center gap-2">
                                <StockLogo
                                  :symbol="symbol.symbol"
                                  size-class="w-8 h-8"
                                />
                                <span>{{ symbol.symbol }}</span>
                              </div>
                            </td>
                            <td class="px-3 py-2 text-sm text-gray-500 dark:text-gray-400 text-right">
                              {{ symbol.trades }}
                            </td>
                            <td class="px-3 py-2 text-sm text-right" :class="[
                              pnlClass(symbol.total_pnl)
                            ]">
                              {{ formatCurrency(symbol.total_pnl) }}
                            </td>
                            <td class="px-3 py-2 text-sm text-gray-500 dark:text-gray-400 text-right">
                              {{ formatCurrency(symbol.avg_pnl) }}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                <!-- Best and Worst Trades -->
                <div class="card">
                  <div class="card-body">
                    <h3 class="heading-card mb-4">
                      Top Trades
                    </h3>
                    
                    <div class="space-y-4">
                      <div>
                        <h4 class="text-label mb-2">Best Trades</h4>
                        <div class="space-y-1">
                          <div v-for="trade in analytics.topTrades.best" :key="`best-${trade.id}-${trade.symbol}-${trade.trade_date}`"
                               @click="navigateToTradesBySymbolAndDate(trade.symbol, trade.trade_date)"
                               class="flex justify-between items-center text-sm cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 rounded p-2 transition-colors">
                            <span class="text-gray-900 dark:text-white flex items-center min-w-0">
                              <span class="truncate">{{ trade.symbol }} {{ formatDate(trade.trade_date) }}</span>
                              <span v-if="trade.group_detected_strategy"
                                class="badge-primary ml-2 flex-shrink-0"
                                :title="`Auto-detected strategy: ${formatGroupStrategy(trade.group_detected_strategy)} (${trade.group_leg_count}-leg position)`">
                                {{ formatGroupStrategy(trade.group_detected_strategy) }}
                              </span>
                            </span>
                            <span class="text-green-700 dark:text-green-400 font-medium">
                              {{ formatCurrency(trade.pnl) }}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div>
                        <h4 class="text-label mb-2">Worst Trades</h4>
                        <div class="space-y-1">
                          <div v-if="analytics.topTrades.worst && analytics.topTrades.worst.length > 0"
                               v-for="trade in analytics.topTrades.worst" :key="`worst-${trade.id}-${trade.symbol}-${trade.trade_date}`"
                               @click="navigateToTradesBySymbolAndDate(trade.symbol, trade.trade_date)"
                               class="flex justify-between items-center text-sm cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 rounded p-2 transition-colors">
                            <span class="text-gray-900 dark:text-white flex items-center min-w-0">
                              <span class="truncate">{{ trade.symbol }} {{ formatDate(trade.trade_date) }}</span>
                              <span v-if="trade.group_detected_strategy"
                                class="badge-primary ml-2 flex-shrink-0"
                                :title="`Auto-detected strategy: ${formatGroupStrategy(trade.group_detected_strategy)} (${trade.group_leg_count}-leg position)`">
                                {{ formatGroupStrategy(trade.group_detected_strategy) }}
                              </span>
                            </span>
                            <span :class="[
                              pnlClass(trade.pnl),
                              'font-medium'
                            ]">
                              {{ formatCurrency(trade.pnl) }}
                            </span>
                          </div>
                          <div v-else class="text-sm text-gray-500 dark:text-gray-400 italic py-2 flex items-center">
                            <MdiIcon :icon="mdiCheckCircle" :size="16" class="mr-1 text-green-700 dark:text-green-400" />
                            No losing trades found
                          </div>
                        </div>
                      </div>

                      <!-- Net P&L Difference -->
                      <div v-if="analytics.topTrades.best?.length && analytics.topTrades.worst?.length" class="border-t border-gray-200 dark:border-gray-600 pt-3">
                        <div class="flex justify-between items-center px-2">
                          <span class="text-sm font-semibold text-gray-900 dark:text-white">Net Difference</span>
                          <span class="text-sm font-semibold" :class="pnlClass(topTradesNetPnl)">
                            {{ formatCurrency(topTradesNetPnl) }}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </template>

            <!-- Additional Stats -->
            <template v-if="element.id === 'additional-stats'">
              <div class="card">
                <div class="card-body">
                  <h3 class="heading-card mb-4">
                    Additional Statistics
                  </h3>
                  <!-- Each cell is a flex column with the value pushed to the
                       bottom via mt-auto so values always align across the row
                       even when one label happens to wrap to two lines. -->
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
                    <div class="flex flex-col">
                      <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                        Sharpe Ratio
                      </dt>
                      <dd class="mt-auto pt-1 text-lg font-semibold text-gray-900 dark:text-white">
                        {{ formatNumber(analytics.summary.sharpeRatio) }}
                      </dd>
                    </div>
                    <div class="flex flex-col">
                      <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                        Commissions
                      </dt>
                      <dd class="mt-auto pt-1 text-lg font-semibold text-gray-900 dark:text-white">
                        {{ formatCurrency(analytics.summary.totalCosts) }}
                      </dd>
                    </div>
                    <div class="flex flex-col">
                      <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                        Symbols Traded
                      </dt>
                      <dd class="mt-auto pt-1 text-lg font-semibold text-gray-900 dark:text-white">
                        {{ analytics.summary.symbolsTraded }}
                      </dd>
                    </div>
                    <div class="flex flex-col">
                      <dt class="text-sm font-medium text-gray-500 dark:text-gray-400">
                        Trading Days
                      </dt>
                      <dd class="mt-auto pt-1 text-lg font-semibold text-gray-900 dark:text-white">
                        {{ analytics.summary.tradingDays }}
                      </dd>
                    </div>
                  </div>
                </div>
              </div>
            </template>
            </template>
          </div>
        </template>
      </draggable>
        </div>

        <!-- Pro sidebar stacks below the dashboard on small screens. -->
        <aside
          v-if="showNewsRail"
          class="lg:w-80 xl:w-96 shrink-0"
        >
          <div
            class="space-y-6 lg:sticky lg:top-16 lg:max-h-[calc(100vh-5rem)] lg:overflow-y-auto lg:pr-1"
          >
            <!-- Customize header on the rail — only visible in customize mode.
                 No drag handle (the rail isn't reorderable), just a title and
                 the visibility toggle so users can hide the whole rail. -->
            <div
              v-if="isCustomizing"
              class="flex items-center justify-between gap-2 px-3 py-1.5 bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-md"
            >
              <span class="text-xs font-medium text-gray-700 dark:text-gray-200">
                News &amp; Earnings (right rail)
              </span>
              <button
                type="button"
                class="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded transition-colors"
                :class="newsRailUserVisible ? 'text-primary-700 dark:text-primary-400 hover:bg-primary-50 dark:hover:bg-primary-900/30' : 'text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700'"
                :title="newsRailUserVisible ? 'Hide news rail' : 'Show news rail'"
                @click="toggleSectionVisibility('news-rail')"
              >
                <svg v-if="newsRailUserVisible" class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
                <svg v-else class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                </svg>
                <span class="hidden sm:inline">{{ newsRailUserVisible ? 'Visible' : 'Hidden' }}</span>
              </button>
            </div>

            <!-- Hidden-state placeholder shown only in customize mode so the
                 user has something visible to click the eye on. -->
            <div
              v-if="isCustomizing && !newsRailUserVisible"
              class="card-dense opacity-60"
            >
              <div class="card-dense-body text-center text-sm text-gray-500 dark:text-gray-400">
                The news rail is hidden. Click the eye icon above to show it.
              </div>
            </div>

            <template v-if="newsRailUserVisible">
              <TradeNewsSection :symbols="openTradeSymbols" />
              <UpcomingEarningsSection :symbols="openTradeSymbols" />
            </template>
          </div>
        </aside>
      </div>
    </div>

    <SessionWrapUpModal v-if="showSessionWrapUp" v-model="showSessionWrapUp" @saved="journalRefreshKey += 1" />
  </div>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { winRateClass, profitFactorClass, pnlClass } from '@/utils/metricTone'
import { tradePriceFractionDigits } from '@/composables/useTradePriceFormatter'
import { resolveDatePreset, monthPresetOptions } from '@/utils/datePresets'
import { inject, ref, onMounted, nextTick, watch, computed, onUnmounted, defineAsyncComponent } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useProAccess } from '@/composables/useProAccess'
import { isProTradeFilterKey } from '@/utils/proTradeFilters'
import { formatDateRange } from '@/utils/filterSummary'
import FilterButton from '@/components/common/FilterButton.vue'
import StickyFilterBar from '@/components/common/StickyFilterBar.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useRouter } from 'vue-router'
import { format } from 'date-fns'
import { formatTradeDate, formatLocalDate } from '@/utils/date'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'
// Above-the-fold sections stay statically imported so they render on the
// first paint without a chunk-fetch waterfall.
import TodaysJournalEntry from '@/components/diary/TodaysJournalEntry.vue'
import HeroMetricsRibbon from '@/components/dashboard/HeroMetricsRibbon.vue'
import PositionRangeBar from '@/components/dashboard/PositionRangeBar.vue'
import AiInsightCard from '@/components/dashboard/AiInsightCard.vue'
import MdiIcon from '@/components/MdiIcon.vue'
import { mdiCheckCircle } from '@mdi/js'
import { getRefreshInterval, shouldRefreshPrices, getMarketStatus } from '@/utils/marketHours'
import PracticeReview from '@/components/dashboard/PracticeReview.vue'
import YearWrappedBanner from '@/components/yearWrapped/YearWrappedBanner.vue'
import OnboardingCard from '@/components/onboarding/OnboardingCard.vue'
import FirstAnalyticsGuide from '@/components/onboarding/FirstAnalyticsGuide.vue'
import StockLogo from '@/components/common/StockLogo.vue'
// Below-the-fold dashboard sections and modal-only panels are lazy-loaded so
// their code (and deps like the news/earnings and chart helpers) drops out of
// the DashboardView entry chunk. They mount as the user scrolls / opens the
// modal — the load delay is invisible for content that isn't in the first
// viewport. (vuedraggable is deliberately NOT async: it wraps the above-fold
// hero ribbon, so deferring it would flash the primary content.)
const TradeNewsSection = defineAsyncComponent(() => import('@/components/dashboard/TradeNewsSection.vue'))
const UpcomingEarningsSection = defineAsyncComponent(() => import('@/components/dashboard/UpcomingEarningsSection.vue'))
const CalendarHeatmap = defineAsyncComponent(() => import('@/components/dashboard/CalendarHeatmap.vue'))
const StreakMomentumCard = defineAsyncComponent(() => import('@/components/dashboard/StreakMomentumCard.vue'))
const BehavioralAlertsCard = defineAsyncComponent(() => import('@/components/dashboard/BehavioralAlertsCard.vue'))
const SessionWrapUpModal = defineAsyncComponent(() => import('@/components/diary/SessionWrapUpModal.vue'))
const RecentTradesTimeline = defineAsyncComponent(() => import('@/components/dashboard/RecentTradesTimeline.vue'))
const WinLossPulse = defineAsyncComponent(() => import('@/components/dashboard/WinLossPulse.vue'))
const MarketRiskCard = defineAsyncComponent(() => import('@/components/dashboard/MarketRiskCard.vue'))
// Parent-managed Chart.js charts, extracted into self-contained children that
// own their own canvas + create/update/destroy lifecycle. Lazy-loaded so the
// Chart.js code drops out of the DashboardView entry chunk (matching the
// already-async CalendarHeatmap that shares the equity-and-calendar section).
const EquityCurveChart = defineAsyncComponent(() => import('@/components/dashboard/EquityCurveChart.vue'))
const WinLossDistributionChart = defineAsyncComponent(() => import('@/components/dashboard/WinLossDistributionChart.vue'))
const WinRateChart = defineAsyncComponent(() => import('@/components/dashboard/WinRateChart.vue'))
const YearWrappedModal = defineAsyncComponent(() => import('@/components/yearWrapped/YearWrappedModal.vue'))
const TradeFilters = defineAsyncComponent(() => import('@/components/trades/TradeFilters.vue'))
import { useYearWrappedStore } from '@/stores/yearWrapped'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { useTradesStore } from '@/stores/trades'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import { useVisibilityPolling } from '@/composables/useVisibilityPolling'
import { useUserTimezone } from '@/composables/useUserTimezone'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { formatDecimal, formatProfitFactor, profitFactorTitle } from '@/utils/formatters'
import {
  normalizeTradeFiltersForSharedState,
  loadTradeFiltersFromStorage
} from '@/utils/tradeFilterState'
import { legacyPositionKey, readManualPrice } from '@/utils/manualPriceKeys'
import {
  positionStatedCurrency,
  toAccountCurrency,
  positionsMissingRate,
  needsCurrencyNote,
  sumInAccountCurrency as sumPositionsInAccountCurrency
} from '@/utils/positionTotals'
import { daily_position_pnl } from '@/utils/dailyPositionPnl'
import { plan_bar, range_bar } from '@/utils/positionRangeBars'
import { rangeSymbols, sortOpenPositions } from '@/utils/openPositionsOrder'
import {
  pickDashboardPrompt,
  readDashboardStatusSnapshot,
  writeDashboardStatusSnapshot
} from '@/utils/dashboardPrompts'
import draggable from 'vuedraggable'

const { showError } = useNotification()

const authStore = useAuthStore()
const { isProUser, showProLock } = useProAccess()
const { formatTime: formatTimeTz } = useUserTimezone()
const { formatCurrency, currencySymbol, currencyCode, formatSignedCurrency } = useCurrencyFormatter()
const { selectedAccount, selectedAccountLabel } = useGlobalAccountFilter()
const yearWrappedStore = useYearWrappedStore()
const uiPreferencesStore = useUiPreferencesStore()
const tradesStore = useTradesStore()
const router = useRouter()

const loading = computed(() => analyticsLoading.value || quotesLoading.value)
const initialLoading = ref(true) // Track initial load separately to preserve scroll on refresh
const showSessionWrapUp = ref(false)
const journalRefreshKey = ref(0)
const userSettings = ref(null)
const analytics = ref({
  summary: {},
  performanceBySymbol: [],
  dailyPnL: [],
  dailyWinRate: [],
  topTrades: { best: [], worst: [] }
})

// Auto-update state
const lastRefresh = ref(null)
const nextRefreshIn = ref(0)
const isAutoUpdating = ref(false)
const marketStatus = ref({ isOpen: false, status: 'Market Closed' })

const calculationMethod = computed(() => {
  return userSettings.value?.statisticsCalculation === 'median' ? 'Median' : 'Average'
})
const openTrades = ref([])

// Open positions are capped at 5 by default to keep the card from
// dominating the dashboard when a user has many active positions.
// "Show all" expands to render the full list inline; "Show less"
// collapses back. Totals row stays unchanged (it computes across
// the full openTrades array, not the displayed slice).
const OPEN_TRADES_PREVIEW_COUNT = 5
const showAllOpenTrades = ref(false)
// Ordered by cost basis, which quotes never change, so rows do not jump when
// the quoted response (sorted by unrealized P&L on the server) replaces the
// fast one. Sorting happens before the preview slice.
const sortedOpenTrades = computed(() => sortOpenPositions(openTrades.value, getOpenPositionKey))
const displayedOpenTrades = computed(() => {
  if (showAllOpenTrades.value) return sortedOpenTrades.value
  return sortedOpenTrades.value.slice(0, OPEN_TRADES_PREVIEW_COUNT)
})
const hasMoreOpenTrades = computed(
  () => openTrades.value.length > OPEN_TRADES_PREVIEW_COUNT
)
const quotesLoading = ref(false) // True while Finnhub quotes are being fetched
const analyticsLoading = ref(true) // True while analytics data is being fetched
let openPositionsRequestId = 0
// Base currency the API normalised the position rates against.
const openPositionsAccountCurrency = ref(null)

// Manual option price tracking (persisted in localStorage)
const manualOptionPrices = ref({})

function loadManualOptionPrices() {
  try {
    const stored = localStorage.getItem('tradetally_manual_option_prices')
    if (stored) manualOptionPrices.value = JSON.parse(stored)
  } catch (e) {
    console.log('[DASHBOARD] Failed to load manual option prices:', e)
  }
}

function saveManualOptionPrices() {
  localStorage.setItem('tradetally_manual_option_prices', JSON.stringify(manualOptionPrices.value))
}

// Manual prices are keyed by position key so two contracts on the same
// underlying never share one input. Legacy entries were keyed by bare symbol;
// reads fall back to them and the first write retires them.
function setManualOptionPrice(position, value) {
  const key = getOpenPositionKey(position)
  const num = parseFloat(value)
  if (isNaN(num) || num < 0) {
    delete manualOptionPrices.value[key]
  } else {
    manualOptionPrices.value[key] = num
  }
  const legacy = legacyOpenPositionKey(position)
  if (legacy !== null && legacy !== key) delete manualOptionPrices.value[legacy]
  if (key !== position.symbol) {
    delete manualOptionPrices.value[position.symbol]
  }
  saveManualOptionPrices()
}

// Pure: this runs inside computed properties, so it must not write to
// manualOptionPrices — doing so invalidates the computed that is reading it.
// Rewriting old keys is done once by migrateManualOptionPriceKeys instead.
function getManualOptionPrice(position) {
  return readManualPrice(manualOptionPrices.value, getOpenPositionKey(position), position.symbol)
}

// Move values saved under a pre-currency-suffix key (or the older bare-symbol
// form) onto the current key. Called once when positions load, never on read.
function migrateManualOptionPriceKeys() {
  let migrated = false

  openTrades.value.filter(p => p.requires_manual_price).forEach(position => {
    const key = getOpenPositionKey(position)
    if (manualOptionPrices.value[key] !== undefined) return

    const inherited = readManualPrice(manualOptionPrices.value, key, position.symbol)
    if (inherited === undefined) return

    manualOptionPrices.value[key] = inherited
    const legacy = legacyOpenPositionKey(position)
    if (legacy !== null && legacy !== key) delete manualOptionPrices.value[legacy]
    if (key !== position.symbol) delete manualOptionPrices.value[position.symbol]
    migrated = true
  })

  if (migrated) saveManualOptionPrices()
}

function getOptionPnL(position) {
  const price = getManualOptionPrice(position)
  if (price === undefined || price === null) return { currentValue: null, unrealizedPnL: null, unrealizedPnLPercent: null }
  const multiplier = position.contractSize || 100
  const currentValue = price * position.totalQuantity * multiplier
  const unrealizedPnL = position.side === 'short'
    ? position.totalCost - currentValue
    : currentValue - position.totalCost
  const unrealizedPnLPercent = position.totalCost !== 0 ? (unrealizedPnL / position.totalCost) * 100 : 0
  return { currentValue, unrealizedPnL, unrealizedPnLPercent }
}

const filters = ref({
  timeRange: 'all',
  startDate: '',
  endDate: ''
})

// Hero ribbon display mode: false = dollars, true = R-multiples. Persisted +
// synced so the choice (e.g. hide dollar values when sharing) follows the user.
const dashboardRMode = ref(false)

function setDashboardRMode(value) {
  dashboardRMode.value = value
  try {
    localStorage.setItem('dashboardRMode', JSON.stringify(value))
    uiPreferencesStore.notifyChanged('dashboardRMode', value)
  } catch (e) {
    console.error('Failed to save dashboard R mode:', e)
  }
}

// Open positions indicator column: 'basic' (none), 'range' (52-week range)
// or 'plan' (stop to target). Persisted + synced like the R-mode toggle.
const OPEN_POSITIONS_VIEWS = [
  { id: 'basic', label: 'Basic' },
  { id: 'range', label: '52-week range' },
  { id: 'plan', label: 'Stop & target' }
]
const open_positions_view = ref('basic')
const position_ranges = ref({})

function set_open_positions_view(value) {
  open_positions_view.value = value
  try {
    localStorage.setItem('openPositionsView', value)
    uiPreferencesStore.notifyChanged('openPositionsView', value)
  } catch (e) {
    console.error('Failed to save open positions view:', e)
  }
}

// 52-week ranges are fetched only while the range view is showing, and only
// for symbols not already loaded or in flight; the backend caches them for a
// day. Every requested symbol is recorded (null when there is no data), so
// the row can tell "loading" from "no data".
const RANGE_REQUEST_LIMIT = 50
const ranges_in_flight = ref([])
async function load_position_ranges() {
  if (open_positions_view.value !== 'range') return
  const symbols = rangeSymbols(openTrades.value)
    .filter(symbol => !(symbol in position_ranges.value) && !ranges_in_flight.value.includes(symbol))
  if (symbols.length === 0) return
  ranges_in_flight.value = [...ranges_in_flight.value, ...symbols]
  const loaded = {}
  try {
    for (let i = 0; i < symbols.length; i += RANGE_REQUEST_LIMIT) {
      const batch = symbols.slice(i, i + RANGE_REQUEST_LIMIT)
      try {
        const response = await api.get('/trades/open-positions-ranges', { params: { symbols: batch.join(',') } })
        const ranges = response.data?.ranges || {}
        for (const symbol of batch) loaded[symbol] = ranges[symbol] ?? ranges[symbol.toUpperCase()] ?? null
      } catch (error) {
        console.warn('[DASHBOARD] Failed to load 52-week ranges:', error.message)
        for (const symbol of batch) loaded[symbol] = null
      }
    }
  } finally {
    position_ranges.value = { ...position_ranges.value, ...loaded }
    ranges_in_flight.value = ranges_in_flight.value.filter(symbol => !symbols.includes(symbol))
  }
}

// Keyed on the sorted symbol set, so a reordered refresh of the same
// positions does not trigger a second request.
watch(
  () => [open_positions_view.value, rangeSymbols(openTrades.value).join(',')],
  () => load_position_ranges()
)

// Show a placeholder, not "No 52-week data", until the range (and the quote
// it is drawn against) has had a chance to arrive.
function position_bar_loading(position) {
  if ((position.instrumentType ?? position.instrument_type) === 'option') return false
  if (open_positions_view.value !== 'range') return false
  if (position.currentPrice === null && quotesLoading.value) return true
  return !(position.symbol in position_ranges.value)
}

// One bar per position, keyed like the rows, so the template does not
// recompute the geometry for every cell that reads it.
const position_bars = computed(() => {
  const bars = {}
  for (const position of openTrades.value) {
    const key = getOpenPositionKey(position)
    if (open_positions_view.value === 'range') {
      const bar = range_bar(position, position_ranges.value[position.symbol])
      bars[key] = bar && {
        entry_pct: bar.entry_pct,
        current_pct: bar.current_pct,
        in_profit: bar.in_profit,
        start_label: formatPositionCurrency(bar.low, position),
        end_label: formatPositionCurrency(bar.high, position),
        caption: bar.at_high ? 'At 52w high' : bar.at_low ? 'At 52w low' : `${formatDecimal(bar.below_high_pct, { digits: 1 })}% below high`,
        start_note: '',
        end_note: '',
        show_ends: false
      }
    } else if (open_positions_view.value === 'plan') {
      const bar = plan_bar(position)
      bars[key] = bar && {
        entry_pct: bar.entry_pct,
        current_pct: bar.current_pct,
        in_profit: bar.in_profit,
        start_label: `Stop ${formatPositionCurrency(bar.stop, position)}`,
        end_label: `Target ${formatPositionCurrency(bar.target, position)}`,
        caption: bar.target_reached ? 'Target reached' : bar.stop_hit ? 'Stop hit' : `${Math.round(bar.progress_pct)}% to target`,
        start_note: formatSignedPositionAmount(bar.at_stop_amount, position),
        end_note: formatSignedPositionAmount(bar.at_target_amount, position),
        show_ends: true
      }
    }
  }
  return bars
})

function bar_props(position) {
  const bar = position_bars.value[getOpenPositionKey(position)]
  return {
    entryPct: bar.entry_pct,
    currentPct: bar.current_pct,
    inProfit: bar.in_profit,
    startLabel: bar.start_label,
    endLabel: bar.end_label,
    caption: bar.caption,
    startNote: bar.start_note,
    endNote: bar.end_note,
    showEnds: bar.show_ends
  }
}

function position_bar_empty_text(position) {
  if ((position.instrumentType ?? position.instrument_type) === 'option') return 'Not available for options'
  if (open_positions_view.value === 'plan') return 'No stop or target set'
  return position.currentPrice === null ? 'Waiting for quote' : 'No 52-week data'
}

// Advanced filter spec from the shared TradeFilters component (tags, strategies,
// brokers, instrument types, etc.). Date/account come from the dashboard's own
// controls, so we strip those before applying so they don't double up.
const appliedFilters = ref({})
const showFiltersModal = ref(false)

// Keys that are managed by the dashboard's primary controls (time range +
// global account selector). We ignore them in the advanced-filter spec so the
// modal doesn't quietly override the header dropdowns.
const ADVANCED_FILTER_IGNORE_KEYS = new Set([
  'startDate', 'endDate', 'accounts'
])

// Boolean false means "toggle off" (e.g. symbolExact persisted by the trades
// filter panel) — not an active filter. Counting it produced a phantom
// "1 filter active" badge that wouldn't clear (issue #350).
function isActiveAdvancedFilterValue(v) {
  if (v === null || v === undefined || v === '' || v === false) return false
  if (Array.isArray(v) && v.length === 0) return false
  return true
}

const activeAdvancedFilterCount = computed(() => {
  let count = 0
  for (const [k, v] of Object.entries(appliedFilters.value || {})) {
    if (ADVANCED_FILTER_IGNORE_KEYS.has(k)) continue
    if (!isActiveAdvancedFilterValue(v)) continue
    count++
  }
  return count
})

function appendAdvancedFilterParams(params) {
  for (const [k, v] of Object.entries(appliedFilters.value || {})) {
    if (ADVANCED_FILTER_IGNORE_KEYS.has(k)) continue
    // Advanced-panel filters are Pro-only; the API ignores them for free users.
    if (showProLock.value && isProTradeFilterKey(k)) continue
    if (!isActiveAdvancedFilterValue(v)) continue
    params.append(k, Array.isArray(v) ? v.join(',') : String(v))
  }
}

function handleAdvancedFilter(newFilters) {
  const normalizedFilters = normalizeTradeFiltersForSharedState(newFilters || {})
  appliedFilters.value = normalizedFilters
  tradesStore.setFilters(normalizedFilters)
  showFiltersModal.value = false
  // Same refresh set as the time-range / global-account watchers.
  fetchAnalytics()
  fetchAiInsight()
  fetchRecentTrades()
  fetchBehavioralSummary()
}

function hydrateSharedTradeFilters() {
  const savedFilters = loadTradeFiltersFromStorage()
  appliedFilters.value = savedFilters
  tradesStore.setFilters(savedFilters)
}

const showTimeRangeDropdown = ref(false)

const timeRangeOptions = [
  ...monthPresetOptions,
  { value: 'all', label: 'All Time' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: 'ytd', label: 'Year to Date' },
  { value: 'custom', label: 'Custom Range' }
]

// Sticky filter bar: the advanced spec minus the keys the header owns
// (dates, accounts); the bar adds the global account itself
const dashboardHeaderRef = ref(null)
const stickyBarFilters = computed(() => {
  const spec = {}
  for (const [k, v] of Object.entries(appliedFilters.value || {})) {
    if (ADVANCED_FILTER_IGNORE_KEYS.has(k)) continue
    spec[k] = v
  }
  return spec
})
const stickyBarRangeChips = computed(() => {
  const range = filters.value.timeRange
  if (!range || range === 'all') return []
  if (range === 'custom') {
    return [formatDateRange(filters.value.startDate, filters.value.endDate) || 'Custom range']
  }
  return [getSelectedTimeRangeText()]
})

function getSelectedTimeRangeText() {
  const option = timeRangeOptions.find(o => o.value === filters.value.timeRange)
  return option ? option.label : 'All Time'
}

function selectTimeRange(value) {
  filters.value.timeRange = value
  showTimeRangeDropdown.value = false
  applyFilters()
}

// Dashboard charts (equity curve, win/loss doughnut, daily win-rate) now live
// in self-contained child components that own their own Chart.js lifecycle.
let countdownInterval = null

// Auto-refresh open positions during market hours. The interval comes from
// getRefreshInterval() and is captured by startAutoUpdate() before start().
// Visibility-gated: pauses while the tab is hidden, refreshes on refocus.
let currentRefreshInterval = 60000
const openPositionsPoller = useVisibilityPolling(async () => {
  console.log('Dashboard: Auto-updating open positions and news...')
  try {
    // Only refresh open positions during market hours for price updates
    await fetchOpenTrades({ fastFirst: false })
    lastRefresh.value = new Date()
    console.log('Dashboard: Auto-update completed successfully')
  } catch (error) {
    console.error('Dashboard: Auto-update failed:', error)
  }
}, () => currentRefreshInterval)

// Check market status every minute to handle market open/close transitions
const marketStatusPoller = useVisibilityPolling(() => checkMarketStatus(), 60000)

// Dashboard layout customization
// Default section order — optimized for "what convinces in 5 seconds":
// hero metrics → journal → AI insight → equity+calendar → positions →
// momentum + risk signals → recent trades + win/loss → news+earnings.
// `defaultVisible: false` marks sections that exist in the registry but
// are hidden by default to keep the dashboard focused. Power users can
// re-enable any of them via the Customize panel.
const sectionDefinitions = [
  { id: 'hero-metrics', title: 'Hero Metrics Ribbon', category: 'stats', defaultVisible: true },
  { id: 'journal-entry', title: "Today's Journal Entry", category: 'content', defaultVisible: true },
  { id: 'ai-insight', title: 'AI Insight of the Day', category: 'stats', defaultVisible: true },
  { id: 'equity-and-calendar', title: 'Equity Curve & Calendar', category: 'charts', defaultVisible: true },
  { id: 'open-positions', title: 'Open Positions', category: 'content', defaultVisible: true },
  { id: 'momentum-and-risk', title: 'Momentum & Risk Signals', category: 'stats', defaultVisible: true },
  { id: 'recent-trades-and-distribution', title: 'Recent Trades & Win Rate', category: 'tables', defaultVisible: true },
  { id: 'market-risk', title: 'Market Risk Indicators', category: 'stats', defaultVisible: true },
  // News + Earnings live in a sticky right rail outside the draggable flow.
  // `location: 'rail'` flags it so the draggable template skips rendering it,
  // but the standard visibility toggle still works from customize mode.
  { id: 'news-rail', title: 'News & Earnings (right rail)', category: 'content', defaultVisible: true, location: 'rail' },
  // Legacy / power-user sections — hidden by default but available in Customize.
  { id: 'key-metrics', title: 'Key Metrics (legacy)', category: 'stats', defaultVisible: false },
  { id: 'additional-metrics', title: 'Additional Metrics (legacy)', category: 'stats', defaultVisible: false },
  { id: 'charts', title: 'Win/Loss Doughnut (legacy)', category: 'charts', defaultVisible: false },
  { id: 'win-rate-chart', title: 'Daily Win Rate & P/L Ratio Chart', category: 'charts', defaultVisible: false },
  { id: 'performance-tables', title: 'Performance by Symbol & Top Trades', category: 'tables', defaultVisible: false },
  { id: 'additional-stats', title: 'Additional Statistics', category: 'stats', defaultVisible: false },
  { id: 'recent-trades', title: 'Recent Trades (standalone)', category: 'tables', defaultVisible: false }
]

const defaultDashboardLayout = sectionDefinitions.map(section => ({
  id: section.id,
  visible: section.defaultVisible !== false
}))

const dashboardLayout = ref(JSON.parse(JSON.stringify(defaultDashboardLayout)))
const hasVisibleDashboardSections = computed(() => dashboardLayout.value.some(section => section.visible))

// AI Insight Card state (driven by /analytics/recommendations?summary=true).
// Backend returns `summaries: [Insight, ...]` ordered by priority.
// Falls back to the single `summary` field for older backend builds.
const aiInsights = ref([])
const aiInsightLoading = ref(false)
const aiInsightError = ref(null)

let insightVersion = 0
let insightTimer

function cancelInsightRefresh() {
  clearTimeout(insightTimer)
  insightVersion++
}

async function fetchAiInsight() {
  cancelInsightRefresh()
  const version = insightVersion
  const user = authStore.user?.id
  const current = () => version === insightVersion && user === authStore.user?.id && isProUser.value
  aiInsights.value = []
  aiInsightError.value = null
  aiInsightLoading.value = isProUser.value
  if (!isProUser.value) return

  const params = new URLSearchParams({ summary: 'true' })
  const dateRange = getDateRange(filters.value.timeRange)
  if (dateRange.startDate) params.append('startDate', dateRange.startDate)
  if (dateRange.endDate) params.append('endDate', dateRange.endDate)
  if (selectedAccount.value) params.append('accounts', selectedAccount.value)
  appendAdvancedFilterParams(params)

  // Keep the computed card visible. The server only reads the matching cache
  // generation on follow-ups, which never initiate a new AI request.
  const delays = [5000, 10000, 15000, 30000]
  async function load(attempt) {
    if (!current()) return
    try {
      const { data } = await api.get(`/analytics/recommendations?${params}`)
      if (!current() || data?.expired) return
      if (!attempt || !data?.enrichmentPending) {
        aiInsights.value = data?.summaries?.length ? data.summaries : data?.summary ? [data.summary] : []
      }
      if (data?.enrichmentPending && data.analysisDate && attempt < delays.length) {
        params.set('refreshSummary', data.analysisDate)
        insightTimer = setTimeout(() => load(attempt + 1), delays[attempt])
      }
    } catch (err) {
      if (!attempt && current()) aiInsightError.value = err?.response?.data?.error || err?.message || 'unavailable'
    } finally {
      if (current()) aiInsightLoading.value = false
    }
  }
  await load(0)
}

// Behavioral alerts summary (Pro-tier; gracefully degrades for free users).
const behavioralSummary = ref(null)
const behavioralLoading = ref(false)
const behavioralUpgradeRequired = ref(false)
// Track the fetch outcome explicitly so the card can distinguish "didn't
// load yet" / "endpoint missing" from "loaded but no signals to show."
const behavioralFetchStatus = ref('idle') // 'idle' | 'ok' | 'error' | 'forbidden'
const behavioralError = ref(null)

async function fetchBehavioralSummary() {
  behavioralLoading.value = true
  behavioralUpgradeRequired.value = false
  behavioralError.value = null
  try {
    const params = new URLSearchParams()
    const dateRange = getDateRange(filters.value.timeRange)
    if (dateRange.startDate) params.append('startDate', dateRange.startDate)
    if (dateRange.endDate) params.append('endDate', dateRange.endDate)
    if (selectedAccount.value) params.append('accounts', selectedAccount.value)
    appendAdvancedFilterParams(params)
    const qs = params.toString()
    const response = await api.get(`/behavioral-analytics/dashboard-summary${qs ? `?${qs}` : ''}`)
    behavioralSummary.value = response.data?.data || null
    behavioralFetchStatus.value = 'ok'
  } catch (err) {
    behavioralSummary.value = null
    if (err?.response?.status === 403) {
      behavioralUpgradeRequired.value = true
      behavioralFetchStatus.value = 'forbidden'
    } else {
      console.warn('[DASHBOARD] Behavioral summary failed:', err?.message)
      behavioralFetchStatus.value = 'error'
      behavioralError.value = err?.response?.status === 404
        ? 'Endpoint not found. Restart the backend to pick up the latest routes.'
        : (err?.response?.data?.error || err?.message || 'Request failed')
    }
  } finally {
    behavioralLoading.value = false
  }
}

// Recent trades (top 10 closed) — drives RecentTradesTimeline.
const recentTrades = ref([])
const recentTradesLoading = ref(false)

async function fetchRecentTrades() {
  recentTradesLoading.value = true
  try {
    const params = new URLSearchParams({ limit: '10', status: 'closed', skipCount: 'true' })
    if (selectedAccount.value) params.append('accounts', selectedAccount.value)
    appendAdvancedFilterParams(params)
    const response = await api.get(`/trades?${params}`)
    recentTrades.value = response.data?.trades || []
  } catch (err) {
    console.warn('[DASHBOARD] Recent trades fetch failed:', err?.message)
  } finally {
    recentTradesLoading.value = false
  }
}

// Range label shown in HeroMetricsRibbon
const heroRangeLabel = computed(() => getSelectedTimeRangeText())

const newsRailSection = computed(
  () => dashboardLayout.value.find(s => s.id === 'news-rail')
)
const newsRailUserVisible = computed(() => newsRailSection.value?.visible !== false)
const showNewsRail = computed(() =>
  isProUser.value && (newsRailUserVisible.value || isCustomizing.value)
)
// Customize mode is inline on the dashboard surface: users see a drag
// handle + visibility toggle on each section, hidden sections render as
// ghosted placeholders so they can be re-enabled in place.
const isCustomizing = ref(false)
const sendingLink = ref(false)
const desktopMessage = ref('')
async function sendDesktopLink() {
  sendingLink.value = true
  try {
    const { data } = await api.post('/users/desktop-link')
    desktopMessage.value = data.already_sent ? 'Check your inbox for the link sent earlier.' : 'Check your inbox for the link.'
  } catch {
    desktopMessage.value = 'Could not send the link. Please try later.'
  } finally {
    sendingLink.value = false
  }
}
const onboardingBusy = inject('onboardingBusy', computed(() => authStore.showOnboardingModal))
const resumeStep = computed(() => authStore.showOnboardingModal && ({
  3: { route: 'diary', label: 'Open journal', description: 'Record a lesson from your last trade.' },
  4: { route: 'accounts', label: 'Open accounts', description: 'Review your trading accounts and cash flow.' },
  5: { route: 'calendar', label: 'Open calendar', description: 'See your results by trading day.' }
})[authStore.onboardingStep])
const onboardingStatus = ref(null)
const activationReady = ref(false)
const activating = computed(() => authStore.showOnboardingModal && authStore.onboardingStep <= 2)
async function dismissActivation() {
  onboardingBannerDismissed.value = true
  if (activating.value) await authStore.skipOnboarding()
}
async function continueWithSamples() {
  await authStore.advanceOnboardingStep(3)
  router.push({ name: 'diary' })
}
const onboardingBannerDismissed = ref(false)
const hasSampleData = ref(false)
const showActivation = computed(() => {
  if (initialLoading.value || !activationReady.value || onboardingBannerDismissed.value) return false
  if (hasSampleData.value || onboardingStatus.value?.has_imported) return false
  return activating.value || (!onboardingBusy.value && onboardingStatus.value?.is_new && !onboardingStatus.value.has_activated)
})
const removingSampleData = ref(false)
const loadingSampleData = ref(false)
const sampleDataError = ref('')
const isDemoAccount = computed(() => String(authStore.user?.email || '').toLowerCase() === 'demo@example.com')
const firstAnalyticsTarget = ref(null)
const firstAnalyticsData = ref(null)
const emptyTourAnalytics = { summary: {}, dailyPnL: [] }
const showFirstAnalyticsGuide = computed(() => !isDemoAccount.value && activationReady.value && onboardingStatus.value?.has_imported === true && (
  authStore.onboardingStep <= 2 && !authStore.user?.onboarding_completed
))
watch(showFirstAnalyticsGuide, async (show, _previous, onCleanup) => {
  firstAnalyticsData.value = null
  if (!show) return
  let active = true
  onCleanup(() => { active = false })
  try {
    const { data } = await api.get('/trades/analytics?excludeSample=true')
    if (active) firstAnalyticsData.value = data?.summary ? data : null
  } catch {
    // Leave the guide in its educational state when analytics are unavailable.
  }
})
const billingAvailable = ref(false)
const subscription = ref(null)
const trialBannerDismissed = ref(false)
const postTrialBannerDismissed = ref(false)

const showPostTrialBanner = computed(() => {
  if (!subscription.value) return false
  return subscription.value.tier === 'free' &&
    subscription.value.has_used_trial === true &&
    !subscription.value.subscription
})

// Status-dependent banners start from the last known answer for this user so
// they are laid out on first paint; the requests in onMounted revalidate.
const statusSnapshot = readDashboardStatusSnapshot(authStore.user?.id)
// Only settled states are seeded: during guided onboarding, before the first
// activation, or while sample trades exist, the next import changes what
// shows, so those cards wait for fresh status rather than paint a stale one.
const onboardingStatusSeeded = !!statusSnapshot && !authStore.showOnboardingModal &&
  !!statusSnapshot.onboarding && !(statusSnapshot.onboarding.is_new && !statusSnapshot.onboarding.has_activated) &&
  statusSnapshot.sampleData === false
const billingStatusSeeded = !!statusSnapshot?.billing
if (onboardingStatusSeeded) {
  onboardingStatus.value = statusSnapshot.onboarding ?? null
  hasSampleData.value = statusSnapshot.sampleData === true
  activationReady.value = true
}
if (billingStatusSeeded) {
  billingAvailable.value = statusSnapshot.billing.billingAvailable === true
  subscription.value = statusSnapshot.billing.subscription ?? null
}
const wrappedStatusSeeded = yearWrappedStore.seedBannerStatus(authStore.user?.id)

// One promotional/guidance banner at a time (priority in utils/dashboardPrompts.js).
// Each banner keeps its own eligibility rules; this only picks between them.
const practiceSetupPrompt = ref(false)
const activePrompt = computed(() => pickDashboardPrompt([
  {
    id: 'trial',
    kind: 'billing',
    visible: !initialLoading.value && !onboardingBusy.value && billingAvailable.value &&
      !!subscription.value?.trial?.active && !trialBannerDismissed.value
  },
  {
    id: 'post-trial',
    kind: 'billing',
    visible: !initialLoading.value && !onboardingBusy.value && billingAvailable.value &&
      showPostTrialBanner.value && !postTrialBannerDismissed.value
  },
  { id: 'resume-tour', kind: 'onboarding', visible: !!resumeStep.value },
  { id: 'first-analytics', kind: 'onboarding', visible: showFirstAnalyticsGuide.value },
  { id: 'activation', kind: 'onboarding', visible: showActivation.value },
  { id: 'review-focus', kind: 'review-focus', visible: practiceSetupPrompt.value && !onboardingBusy.value && !initialLoading.value },
  {
    id: 'year-wrapped',
    kind: 'year-wrapped',
    visible: !onboardingBusy.value && yearWrappedStore.showBanner && !!yearWrappedStore.bannerYear
  }
]))

// Get section definition by ID
function getSectionDefinition(id) {
  return sectionDefinitions.find(section => section.id === id)
}

// Handle drag change event (fires when order actually changes)
function onDragChange() {
  saveDashboardLayout()
}

// Handle drag end event
function onDragEnd() {
  // Force save immediately after drag ends to ensure order is saved
  nextTick(() => {
    if (saveLayoutTimeout) clearTimeout(saveLayoutTimeout)
    saveDashboardLayout()
  })
}

// Edge-of-viewport auto-scroll while dragging a section. SortableJS 1.14's
// built-in scroll feature doesn't reliably scroll the window when no
// overflow-scroll parent is present in the chain, so we run our own loop.
let dragScrollRAF = null
let dragPointerY = 0
const DRAG_EDGE_PX = 100      // distance from viewport edge that triggers scroll
const DRAG_MAX_SPEED = 22     // max pixels per animation frame

function onDragPointerMove(event) {
  dragPointerY = event.clientY
}

function dragScrollLoop() {
  const viewportH = window.innerHeight
  let dy = 0
  if (dragPointerY < DRAG_EDGE_PX) {
    // Closer to the edge → faster scroll, smooth ramp 0→max
    const factor = (DRAG_EDGE_PX - dragPointerY) / DRAG_EDGE_PX
    dy = -DRAG_MAX_SPEED * Math.max(0, Math.min(1, factor))
  } else if (dragPointerY > viewportH - DRAG_EDGE_PX) {
    const factor = (dragPointerY - (viewportH - DRAG_EDGE_PX)) / DRAG_EDGE_PX
    dy = DRAG_MAX_SPEED * Math.max(0, Math.min(1, factor))
  }
  if (dy !== 0) {
    window.scrollBy(0, dy)
  }
  dragScrollRAF = requestAnimationFrame(dragScrollLoop)
}

function onSectionDragStart(event) {
  // Seed pointer position with the start event so the loop has a value
  // before the first pointermove fires.
  if (event?.originalEvent) {
    dragPointerY = event.originalEvent.clientY ?? 0
  }
  document.addEventListener('pointermove', onDragPointerMove, { passive: true })
  document.addEventListener('dragover', onDragPointerMove, { passive: true })
  if (dragScrollRAF) cancelAnimationFrame(dragScrollRAF)
  dragScrollRAF = requestAnimationFrame(dragScrollLoop)
}

function onSectionDragEnd(event) {
  document.removeEventListener('pointermove', onDragPointerMove)
  document.removeEventListener('dragover', onDragPointerMove)
  if (dragScrollRAF) {
    cancelAnimationFrame(dragScrollRAF)
    dragScrollRAF = null
  }
  onDragEnd(event)
}

// Toggle section visibility
function toggleSectionVisibility(sectionId) {
  const section = dashboardLayout.value.find(s => s.id === sectionId)
  if (section) {
    section.visible = !section.visible
  }
}

// Reset dashboard layout to defaults
async function resetDashboardLayout() {
  dashboardLayout.value = JSON.parse(JSON.stringify(defaultDashboardLayout))
  await saveDashboardLayout()
}

// Save dashboard layout
async function saveDashboardLayout() {
  try {
    const layoutToSave = JSON.parse(JSON.stringify(dashboardLayout.value))
    const response = await api.put('/settings', {
      dashboardLayout: layoutToSave
    })
    if (response.data?.settings) {
      userSettings.value = response.data.settings
    }
  } catch (error) {
    console.error('[DASHBOARD] Failed to save layout:', error)
  }
}

// Load dashboard layout from user settings.
// Migration behavior: new sections are appended at the end with their
// defaultVisible from the registry. When a redesigned combined section is
// appended (it wasn't in the user's saved layout), the legacy sections it
// replaces are auto-hidden in the user's layout so they don't see duplicate
// data. The user can still re-enable any legacy section via Customize.
//
// Replacement map: when this NEW section is visible, hide these LEGACY
// sections in the layout to avoid duplicate data.
//   - hero-metrics ribbon shows Net P&L / Win Rate / Profit Factor / Streak,
//     fully replacing the old "Key Metrics" 4-card grid.
//   - recent-trades-and-distribution embeds Win Rate gauge with avg win,
//     avg loss, best, worst, expectancy — replacing both the old doughnut
//     and the "Additional Metrics" (Avg Win / Avg Loss / Best / Worst) row.
const SECTION_REPLACES = {
  'hero-metrics': ['key-metrics'],
  'recent-trades-and-distribution': ['charts', 'recent-trades', 'additional-metrics']
}

// Inverse lookup for the customize picker: which current section supersedes
// this legacy one (null for non-legacy sections).
function legacyReplacementHint(sectionId) {
  for (const [replacementId, legacyIds] of Object.entries(SECTION_REPLACES)) {
    if (legacyIds.includes(sectionId)) {
      return getSectionDefinition(replacementId)?.title || replacementId
    }
  }
  return null
}

function loadDashboardLayout() {
  if (userSettings.value?.dashboardLayout && Array.isArray(userSettings.value.dashboardLayout)) {
    const savedLayout = userSettings.value.dashboardLayout
    const normalizedById = new Map(
      defaultDashboardLayout.map(section => [section.id, { ...section }])
    )
    const normalizedLayout = []

    for (const savedSection of savedLayout) {
      const savedId = typeof savedSection === 'string' ? savedSection : savedSection?.id
      const defaultSection = normalizedById.get(savedId)

      if (!defaultSection) {
        continue
      }

      const visible = typeof savedSection === 'object' && savedSection && typeof savedSection.visible === 'boolean'
        ? savedSection.visible
        : true

      normalizedLayout.push({
        ...defaultSection,
        ...(typeof savedSection === 'object' && savedSection ? savedSection : {}),
        id: savedId,
        visible
      })

      normalizedById.delete(savedId)
    }

    // Hide legacy sections whenever their canonical replacement is also
    // visible. This handles both first-time migration AND users who landed
    // in a duplicate state from earlier iterations of the redesign.
    // If a user genuinely wants the legacy section back, they can re-enable
    // it via Customize and it stays enabled as long as the replacement
    // isn't also enabled at the same time.
    const newSectionVisible = id => {
      const inSaved = normalizedLayout.find(s => s.id === id)
      if (inSaved) return !!inSaved.visible
      // Not yet in saved layout — being appended now. Use its default.
      const def = normalizedById.get(id)
      return !!def && def.visible !== false
    }
    const legacyToHide = new Set()
    for (const newId of Object.keys(SECTION_REPLACES)) {
      if (newSectionVisible(newId)) {
        for (const legacyId of SECTION_REPLACES[newId]) {
          legacyToHide.add(legacyId)
        }
      }
    }
    if (legacyToHide.size > 0) {
      for (const section of normalizedLayout) {
        if (legacyToHide.has(section.id) && section.visible) {
          section.visible = false
        }
      }
    }

    // Append new sections at the end using their registry defaults.
    const appendedNew = Array.from(normalizedById.values())

    dashboardLayout.value = [
      ...normalizedLayout,
      ...appendedNew
    ]
  }
}

// Save layout when dashboard layout changes (with debounce)
let saveLayoutTimeout = null
let isInitialLoad = true
watch(dashboardLayout, () => {
  // Don't save during initial load
  if (isInitialLoad) {
    return
  }
  
  if (saveLayoutTimeout) clearTimeout(saveLayoutTimeout)
  saveLayoutTimeout = setTimeout(() => {
    saveDashboardLayout()
  }, 1000) // Save 1 second after user stops making changes
}, { deep: true })

// Stable symbol list - only updates the ref when symbols actually change.
// This prevents child components (UpcomingEarnings, TradeNews) from re-fetching
// on every auto-update cycle when open positions refresh but symbols stay the same.
const openTradeSymbols = ref([])
watch(
  [openTrades, selectedAccount],
  () => {
    const filteredPositions = selectedAccount.value
      ? openTrades.value.filter(position => {
          return position.trades && position.trades.some(trade =>
            trade.account_identifier === selectedAccount.value
          )
        })
      : openTrades.value

    const symbols = [...new Set(filteredPositions.map(position => position.symbol))].sort()
    const newKey = symbols.join(',')
    const oldKey = openTradeSymbols.value.slice().sort().join(',')
    if (newKey !== oldKey) {
      openTradeSymbols.value = symbols
    }
  },
  { immediate: true }
)

// For display only: an unlabelled row falls back to the account's currency,
// which is a guess and must never be used to decide a conversion.
function positionCurrency(position) {
  return positionStatedCurrency(position) || currencyCode.value
}

function formatPositionCurrency(value, position) {
  return formatCurrency(value, { currency: positionCurrency(position) })
}

// Quotes follow the trade price precision rule (cents; 4dp under $1; 6dp forex).
function formatPositionPrice(value, position) {
  return formatCurrency(value, {
    currency: positionCurrency(position),
    maximumFractionDigits: tradePriceFractionDigits({ symbol: position?.symbol, instrument_type: position?.instrument_type ?? position?.instrumentType }, value)
  })
}

function formatSignedPositionCurrency(value, position) {
  return formatSignedCurrency(value, { currency: positionCurrency(position) })
}

// Quotes (avg entry, current price, per-share change) stay in the instrument's
// own currency. Money amounts (cost, value, P&L) are normalised into the
// account's base currency so each row reads in the same unit as the total.
const accountCurrency = computed(() => (openPositionsAccountCurrency.value || currencyCode.value).toUpperCase())

// Falls back to the native currency when no usable rate exists, so a row is
// never blank just because conversion is unavailable.
function positionAmount(value, position) {
  const converted = toAccountCurrency(value, position, accountCurrency.value)
  return converted === null
    ? { value, currency: positionCurrency(position) }
    : { value: converted, currency: accountCurrency.value }
}

function formatPositionAmount(value, position) {
  const amount = positionAmount(value, position)
  return formatCurrency(amount.value, { currency: amount.currency })
}

function formatSignedPositionAmount(value, position) {
  const amount = positionAmount(value, position)
  return formatSignedCurrency(amount.value, { currency: amount.currency })
}

// Tooltip showing the original amount when a row was converted.
function nativeAmountTitle(value, position) {
  if (value === null || value === undefined) return undefined
  return positionAmount(value, position).currency === positionCurrency(position)
    ? undefined
    : formatCurrency(value, { currency: positionCurrency(position) })
}

const hasMixedCurrencies = computed(
  () => needsCurrencyNote(openTrades.value, accountCurrency.value)
)

const totalsArePartial = computed(
  () => positionsMissingRate(openTrades.value, accountCurrency.value).length > 0
)

function sumInAccountCurrency(pick) {
  return sumPositionsInAccountCurrency(openTrades.value, pick, accountCurrency.value)
}

const total_daily_pnl = computed(() => sumInAccountCurrency(daily_position_pnl))
const daily_pnl_partial = computed(() => openTrades.value.some(position => daily_position_pnl(position) === null) || totalsArePartial.value)

const totalOpenCostAccount = computed(() => sumInAccountCurrency(position => position.totalCost || 0))

const totalCurrentValueAccount = computed(() => sumInAccountCurrency(position => (
  position.requires_manual_price ? getOptionPnL(position).currentValue : position.currentValue
)))

function positionUnrealizedPnL(position) {
  return position.requires_manual_price ? getOptionPnL(position).unrealizedPnL : position.unrealizedPnL
}

const totalUnrealizedPnLAccount = computed(() => sumInAccountCurrency(positionUnrealizedPnL))

const totalOpenCostLabel = computed(() => (
  totalOpenCostAccount.value === null
    ? '\u2014'
    : formatCurrency(totalOpenCostAccount.value, { currency: accountCurrency.value })
))

const totalCurrentValueLabel = computed(() => (
  totalCurrentValueAccount.value === null
    ? null
    : formatCurrency(totalCurrentValueAccount.value, { currency: accountCurrency.value })
))

const totalUnrealizedPnLLabel = computed(() => (
  totalUnrealizedPnLAccount.value === null
    ? null
    : formatSignedCurrency(totalUnrealizedPnLAccount.value, { currency: accountCurrency.value })
))

const totalUnrealizedPnLPercent = computed(() => {
  // Both sides are normalised to the account currency, so this ratio is
  // meaningful even for a book held across several currencies.
  // Positions without a quote add nothing to the P&L, so their cost stays out too.
  const pnl = totalUnrealizedPnLAccount.value
  const cost = sumInAccountCurrency(position => (
    positionUnrealizedPnL(position) == null ? 0 : position.totalCost || 0
  ))
  if (pnl === null || !cost) return 0
  return (pnl / cost) * 100
})

const computedWinRate = computed(() => {
  const summary = analytics.value?.summary
  if (!summary) return '0'
  const wins = parseInt(summary.winningTrades) || 0
  const losses = parseInt(summary.losingTrades) || 0
  const be = parseInt(summary.breakevenTrades) || 0
  const total = wins + losses + be
  if (total === 0) return '0'
  return formatDecimal((wins / total) * 100, { digits: 1 })
})

const topTradesNetPnl = computed(() => {
  const bestTotal = (analytics.value?.topTrades?.best || []).reduce((sum, t) => sum + (parseFloat(t.pnl) || 0), 0)
  const worstTotal = (analytics.value?.topTrades?.worst || []).reduce((sum, t) => sum + (parseFloat(t.pnl) || 0), 0)
  return bestTotal + worstTotal
})

const dashboardNetPnl = computed(() => parseFloat(analytics.value?.summary?.totalNetPnL ?? analytics.value?.summary?.totalPnL ?? 0) || 0)
const dashboardGrossPnl = computed(() => parseFloat(analytics.value?.summary?.totalGrossPnl ?? (dashboardNetPnl.value + (parseFloat(analytics.value?.summary?.totalCosts) || 0))) || 0)
const dashboardAvgNetPnl = computed(() => parseFloat(analytics.value?.summary?.avgNetPnL ?? analytics.value?.summary?.avgPnL ?? 0) || 0)
function formatNumber(num) {
  if (!num && num !== 0) return '0.00'
  return formatDecimal(parseFloat(num))
}

function formatPercent(num) {
  if (!num && num !== 0) return '0.0'
  return formatDecimal(parseFloat(num), { digits: 1 })
}

function formatDate(dateStr) {
  return formatTradeDate(dateStr, 'MMM dd')
}

function formatGroupStrategy(strategy) {
  if (!strategy) return ''
  return strategy.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
}

function formatLastRefresh(timestamp) {
  if (!timestamp) return ''
  const now = new Date()
  const diff = Math.floor((now - timestamp) / 1000)
  
  if (diff < 60) {
    return `${diff}s ago`
  } else if (diff < 3600) {
    return `${Math.floor(diff / 60)}m ago`
  } else {
    return formatTimeTz(timestamp)
  }
}

function getDateRange(range) {
  if (range === 'all') {
    return { startDate: undefined, endDate: undefined }
  }
  
  if (range === 'custom') {
    return {
      startDate: filters.value.startDate || undefined,
      endDate: filters.value.endDate || undefined
    }
  }
  
  // Handle dynamic month ranges (e.g., month_2026_2 = March 2026)
  const monthMatch = range.match(/^month_(\d{4})_(\d{1,2})$/)
  if (monthMatch) {
    const year = parseInt(monthMatch[1])
    const month = parseInt(monthMatch[2])
    const firstDay = new Date(year, month, 1)
    const lastDay = new Date(year, month + 1, 0)
    return {
      startDate: formatLocalDate(firstDay),
      endDate: formatLocalDate(lastDay)
    }
  }

  const { start_date, end_date } = resolveDatePreset(range)
  return { startDate: start_date || undefined, endDate: end_date || undefined }
}

function getAnalyticsCacheKey() {
  const dateRange = getDateRange(filters.value.timeRange)
  // Stable serialisation of advanced filters: sort keys, drop nulls/empties.
  const advancedParts = Object.keys(appliedFilters.value || {})
    .filter(k => !ADVANCED_FILTER_IGNORE_KEYS.has(k))
    .filter(k => {
      const v = appliedFilters.value[k]
      if (v === null || v === undefined || v === '') return false
      if (Array.isArray(v) && v.length === 0) return false
      return true
    })
    .sort()
    .map(k => `${k}=${Array.isArray(appliedFilters.value[k]) ? appliedFilters.value[k].slice().sort().join(',') : appliedFilters.value[k]}`)
    .join('&')
  const parts = [
    dateRange.startDate || '',
    dateRange.endDate || '',
    selectedAccount.value || '',
    advancedParts
  ]
  return 'dashboard_analytics_' + parts.join('_')
}

function is_dashboard_record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function is_dashboard_rows(value) {
  return Array.isArray(value) && value.every(is_dashboard_record)
}

// Cached data can outlive a frontend upgrade. Validate the structures used by
// the section templates before rendering them inside vuedraggable, which turns
// slot-render exceptions into a visible red stack trace.
function is_dashboard_analytics(data) {
  return is_dashboard_record(data) && is_dashboard_record(data.summary) &&
    is_dashboard_rows(data.performanceBySymbol) && is_dashboard_rows(data.dailyPnL) &&
    is_dashboard_rows(data.dailyWinRate) && is_dashboard_record(data.topTrades) &&
    is_dashboard_rows(data.topTrades.best) && is_dashboard_rows(data.topTrades.worst)
}

function is_dashboard_positions(data) {
  return is_dashboard_rows(data) && data.every(position =>
    typeof position.symbol === 'string' && is_dashboard_rows(position.trades)
  )
}

function loadCachedAnalytics() {
  try {
    const key = getAnalyticsCacheKey()
    const stored = sessionStorage.getItem(key)
    if (stored) {
      const data = JSON.parse(stored)
      if (!is_dashboard_analytics(data)) {
        sessionStorage.removeItem(key)
        return false
      }
      analytics.value = data
      analyticsLoading.value = false
      return true
    }
  } catch (e) {
    // sessionStorage read failed
  }
  return false
}

async function fetchAnalytics() {
  try {
    // Only show skeleton if we have no cached data to display
    if (!analytics.value?.summary?.totalTrades && analytics.value?.summary?.totalTrades !== 0) {
      analyticsLoading.value = true
    }

    const dateRange = getDateRange(filters.value.timeRange)
    const params = new URLSearchParams()

    // Only add parameters if they have values
    if (dateRange.startDate) params.append('startDate', dateRange.startDate)
    if (dateRange.endDate) params.append('endDate', dateRange.endDate)
    // Use global account filter
    if (selectedAccount.value) params.append('accounts', selectedAccount.value)
    // Advanced filters from the filter modal (tags, strategies, brokers, etc.)
    appendAdvancedFilterParams(params)

    const response = await api.get(`/trades/analytics?${params}`)
    if (!is_dashboard_analytics(response.data)) {
      throw new Error('Invalid dashboard analytics response')
    }
    analytics.value = response.data

    // Persist to sessionStorage for instant display on page reload
    try {
      const key = getAnalyticsCacheKey()
      sessionStorage.setItem(key, JSON.stringify(response.data))
    } catch (e) {
      // sessionStorage write failed (quota, private mode, etc.)
    }
  } catch (error) {
    console.error('Failed to fetch analytics:', error)
  } finally {
    analyticsLoading.value = false
  }
}

const DASHBOARD_STATUS_TTL_MS = 60 * 1000
const dashboardStatusCache = {
  userId: null,
  onboarding: null,
  onboardingAt: 0,
  sampleData: null,
  sampleDataAt: 0,
  billing: null,
  billingAt: 0
}

function getActiveCacheUserId() {
  const uid = authStore.user?.id ?? null
  if (uid && dashboardStatusCache.userId !== uid) {
    dashboardStatusCache.userId = uid
    dashboardStatusCache.onboarding = null
    dashboardStatusCache.onboardingAt = 0
    dashboardStatusCache.sampleData = null
    dashboardStatusCache.sampleDataAt = 0
    dashboardStatusCache.billing = null
    dashboardStatusCache.billingAt = 0
  }
  return uid
}

async function fetchOnboardingStatus() {
  const uid = getActiveCacheUserId()
  if (uid && dashboardStatusCache.onboardingAt > 0 && Date.now() - dashboardStatusCache.onboardingAt < DASHBOARD_STATUS_TTL_MS) {
    onboardingStatus.value = dashboardStatusCache.onboarding
    return
  }
  try {
    const response = await api.get('/users/onboarding-status')
    onboardingStatus.value = response.data
    if (uid) {
      dashboardStatusCache.onboarding = response.data
      dashboardStatusCache.onboardingAt = Date.now()
      writeDashboardStatusSnapshot(uid, { onboarding: response.data ?? null })
    }
  } catch (err) {
    console.warn('[Dashboard] Could not fetch onboarding status:', err?.message)
  }
}

async function checkSampleData() {
  const uid = getActiveCacheUserId()
  if (uid && dashboardStatusCache.sampleDataAt > 0 && Date.now() - dashboardStatusCache.sampleDataAt < DASHBOARD_STATUS_TTL_MS) {
    hasSampleData.value = dashboardStatusCache.sampleData
    return
  }
  try {
    const response = await api.get('/trades/sample-data/check')
    hasSampleData.value = response.data.has_sample_data
    if (uid) {
      dashboardStatusCache.sampleData = response.data.has_sample_data
      dashboardStatusCache.sampleDataAt = Date.now()
      writeDashboardStatusSnapshot(uid, { sampleData: response.data.has_sample_data === true })
    }
  } catch (err) {
    console.warn('[Dashboard] Could not check sample data:', err?.message)
  }
}

async function loadSampleData() {
  if (loadingSampleData.value) return
  loadingSampleData.value = true
  sampleDataError.value = ''
  try {
    await api.post('/trades/sample-data')
    hasSampleData.value = true
    dashboardStatusCache.sampleData = true
    dashboardStatusCache.sampleDataAt = Date.now()
    writeDashboardStatusSnapshot(authStore.user?.id, { sampleData: true })
    fetchAnalytics()
    fetchOpenTrades()
    fetchRecentTrades()
    fetchBehavioralSummary()
  } catch (err) {
    console.error('[Dashboard] Failed to load sample data:', err)
    sampleDataError.value = 'We could not add the sample trades. Please try again.'
  } finally {
    loadingSampleData.value = false
  }
}

async function removeSampleData() {
  removingSampleData.value = true
  try {
    await api.delete('/trades/sample-data')
    hasSampleData.value = false
    dashboardStatusCache.sampleData = false
    dashboardStatusCache.sampleDataAt = Date.now()
    writeDashboardStatusSnapshot(authStore.user?.id, { sampleData: false })
    // Refresh dashboard data
    fetchAnalytics()
    fetchOpenTrades()
  } catch (err) {
    console.error('[Dashboard] Failed to remove sample data:', err)
  } finally {
    removingSampleData.value = false
  }
}

// Only what the trial banners read is remembered on the device.
function bannerSubscriptionFields(sub) {
  if (!sub) return null
  return {
    tier: sub.tier ?? null,
    has_used_trial: sub.has_used_trial === true,
    subscription: sub.subscription ? true : null,
    trial: sub.trial ? { active: !!sub.trial.active, days_remaining: sub.trial.days_remaining ?? null } : null
  }
}

async function fetchBillingAndSubscription() {
  const uid = getActiveCacheUserId()
  if (uid && dashboardStatusCache.billingAt > 0 && Date.now() - dashboardStatusCache.billingAt < DASHBOARD_STATUS_TTL_MS) {
    billingAvailable.value = dashboardStatusCache.billing.billingAvailable
    subscription.value = dashboardStatusCache.billing.subscription
    return
  }
  try {
    const statusRes = await api.get('/billing/status')
    billingAvailable.value = statusRes.data?.data?.billing_available === true
    if (!billingAvailable.value) {
      subscription.value = null
      if (uid) {
        dashboardStatusCache.billing = { billingAvailable: false, subscription: null }
        dashboardStatusCache.billingAt = Date.now()
        writeDashboardStatusSnapshot(uid, { billing: dashboardStatusCache.billing })
      }
      return
    }
    const subRes = await api.get('/billing/subscription')
    subscription.value = subRes.data?.data ?? null
    if (uid) {
      dashboardStatusCache.billing = { billingAvailable: true, subscription: subscription.value }
      dashboardStatusCache.billingAt = Date.now()
      writeDashboardStatusSnapshot(uid, { billing: { billingAvailable: true, subscription: bannerSubscriptionFields(subscription.value) } })
    }
  } catch (err) {
    if (err.response?.status !== 400 && err.response?.data?.error !== 'billing_unavailable') {
      console.warn('[Dashboard] Could not fetch billing/subscription:', err?.message)
    }
  }
}

function getOpenPositionsCacheKey() {
  return 'dashboard_open_positions_' + (selectedAccount.value || 'all')
}

function loadCachedOpenPositions() {
  try {
    const key = getOpenPositionsCacheKey()
    const stored = sessionStorage.getItem(key)
    if (stored) {
      const data = JSON.parse(stored)
      if (!is_dashboard_positions(data)) {
        sessionStorage.removeItem(key)
        return false
      }
      openTrades.value = data
      quotesLoading.value = false
      console.log(`Restored ${data.length} cached open positions`)
      return true
    }
  } catch (e) {
    // sessionStorage read failed
  }
  return false
}

function cacheOpenPositions(positions) {
  try {
    const key = getOpenPositionsCacheKey()
    sessionStorage.setItem(key, JSON.stringify(positions))
  } catch (e) {
    // sessionStorage write failed (quota, private mode, etc.)
  }
}

function legacyOpenPositionKey(position) {
  return legacyPositionKey(getOpenPositionKey(position))
}

function getOpenPositionKey(position) {
  // The backend stamps a stable position_key on every position; the composite
  // fallback only covers positions cached in sessionStorage before upgrade.
  if (position.position_key) return position.position_key
  if (position.instrumentType === 'option' && position.underlying_symbol && position.strike_price && position.expiration_date && position.option_type) {
    return [
      position.underlying_symbol,
      position.strike_price,
      String(position.expiration_date).slice(0, 10),
      position.option_type
    ].join('_')
  }
  return position.symbol
}

function formatOptionContract(position) {
  if (position.instrumentType !== 'option' || !position.strike_price || !position.option_type || !position.expiration_date) return ''
  const type = position.option_type === 'call' ? 'Call' : 'Put'
  return `${formatCurrency(position.strike_price)} ${type} exp ${formatTradeDate(position.expiration_date, 'MM/dd/yy')}`
}

function preserveExistingQuoteData(positions) {
  const existingByKey = new Map(openTrades.value.map(position => [getOpenPositionKey(position), position]))
  const quoteFields = [
    'currentPrice',
    'dayChange',
    'dayChangePercent',
    'high',
    'low',
    'open',
    'previousClose',
    'quoteSource',
    'bid',
    'ask',
    'quoteTime'
  ]

  return positions.map(position => {
    if (position.currentPrice !== null && position.currentPrice !== undefined) return position

    const existing = existingByKey.get(getOpenPositionKey(position))
    if (!existing || existing.currentPrice === null || existing.currentPrice === undefined) return position

    const merged = { ...position }
    quoteFields.forEach(field => {
      if (existing[field] !== undefined) merged[field] = existing[field]
    })

    const multiplier = merged.instrumentType === 'option'
      ? (merged.contractSize || 100)
      : merged.instrumentType === 'future'
        ? (merged.pointValue || 1)
        : 1
    merged.currentValue = merged.currentPrice * merged.totalQuantity * multiplier
    merged.unrealizedPnL = merged.side === 'short'
      ? merged.totalCost - merged.currentValue
      : merged.currentValue - merged.totalCost
    merged.unrealizedPnLPercent = merged.totalCost !== 0
      ? (merged.unrealizedPnL / merged.totalCost) * 100
      : 0

    return merged
  })
}

async function fetchOpenPositionsRequest({ skipQuotes = false } = {}) {
  const params = {}
  if (selectedAccount.value) {
    params.accounts = selectedAccount.value
  }
  if (skipQuotes) {
    params.skipQuotes = 'true'
  }

  return api.get('/trades/open-positions-quotes', { params })
}

function cleanupManualOptionPrices() {
  // Entries may be keyed by position key (current) or bare symbol (legacy).
  const validKeys = new Set()
  openTrades.value.filter(p => p.requires_manual_price).forEach(p => {
    validKeys.add(getOpenPositionKey(p))
    // Keep the pre-suffix key alive until it has been migrated on read.
    const legacy = legacyOpenPositionKey(p)
    if (legacy !== null) validKeys.add(legacy)
    validKeys.add(p.symbol)
  })
  let cleaned = false
  Object.keys(manualOptionPrices.value).forEach(key => {
    if (!validKeys.has(key)) {
      delete manualOptionPrices.value[key]
      cleaned = true
    }
  })
  if (cleaned) saveManualOptionPrices()
}

function applyOpenPositions(data, positions) {
  openPositionsAccountCurrency.value = data.account_currency ?? data.accountCurrency ?? openPositionsAccountCurrency.value
  openTrades.value = positions
  cacheOpenPositions(positions)
  migrateManualOptionPriceKeys()
  cleanupManualOptionPrices()
}

async function fetchOpenTrades({ fastFirst = true, backgroundQuotes = false } = {}) {
  const requestId = ++openPositionsRequestId
  quotesLoading.value = true
  let fastRequestSucceeded = false

  if (fastFirst) {
    try {
      const { data } = await fetchOpenPositionsRequest({ skipQuotes: true })
      if (requestId !== openPositionsRequestId) return
      if (!is_dashboard_positions(data?.positions)) {
        throw new Error('Invalid dashboard positions response')
      }

      applyOpenPositions(data, preserveExistingQuoteData(data.positions))
      if (data.positions.length === 0) {
        quotesLoading.value = false
        return
      }
      fastRequestSucceeded = true
    } catch (error) {
      if (requestId !== openPositionsRequestId) return
      console.error('Failed to fetch open positions fast path:', error)
    }
  }

  // On first paint the positions are enough. If the fast request failed,
  // the quote request is the only source of positions, so still wait for it.
  const quotes = refreshPositionQuotes(requestId, fastRequestSucceeded)
  if (!backgroundQuotes || !fastRequestSucceeded) await quotes
}

async function refreshPositionQuotes(requestId, fastRequestSucceeded) {
  try {
    const response = await fetchOpenPositionsRequest({ skipQuotes: false })
    if (requestId !== openPositionsRequestId) return
    if (!is_dashboard_positions(response.data?.positions)) {
      throw new Error('Invalid dashboard positions response')
    }

    if (response.data.error) {
      console.warn('Real-time quotes not available:', response.data.error)
    }

    applyOpenPositions(response.data, response.data.positions)
  } catch (error) {
    console.error('Failed to fetch open trades:', error)
    // Keep existing positions on refresh failure - don't wipe what we have
  } finally {
    if (requestId === openPositionsRequestId) {
      quotesLoading.value = false
      if (!fastRequestSucceeded && openTrades.value.length === 0) {
        loadCachedOpenPositions()
      }
    }
  }
}

// Save filters to localStorage immediately when they change
function saveFiltersToStorage() {
  try {
    localStorage.setItem('dashboardTimeRange', filters.value.timeRange)
    uiPreferencesStore.notifyChanged('dashboardTimeRange', filters.value.timeRange)
    if (filters.value.timeRange === 'custom') {
      localStorage.setItem('dashboardCustomStartDate', filters.value.startDate || '')
      localStorage.setItem('dashboardCustomEndDate', filters.value.endDate || '')
      uiPreferencesStore.notifyChanged('dashboardCustomStartDate', filters.value.startDate || '')
      uiPreferencesStore.notifyChanged('dashboardCustomEndDate', filters.value.endDate || '')
    } else {
      // Clear custom dates when not in custom mode
      localStorage.removeItem('dashboardCustomStartDate')
      localStorage.removeItem('dashboardCustomEndDate')
      uiPreferencesStore.notifyChanged('dashboardCustomStartDate', null)
      uiPreferencesStore.notifyChanged('dashboardCustomEndDate', null)
    }
  } catch (e) {
    // localStorage save failed
    console.error('Failed to save filters to localStorage:', e)
  }
}

function applyFilters() {
  saveFiltersToStorage()
  fetchAnalytics()
  fetchOpenTrades()
  fetchAiInsight()
  fetchRecentTrades()
  fetchBehavioralSummary()
}

function navigateToTradesWithSymbol(symbol) {
  router.push({
    name: 'trades',
    query: { symbol }
  }).then(() => {
    // Scroll to top of the page
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

function navigateToTrade(tradeId) {
  console.log('navigateToTrade called with:', tradeId)
  if (!tradeId) {
    console.error('Trade ID is missing! Cannot navigate.')
    showError('Trade unavailable', 'This trade cannot be opened because its ID is missing.')
    return
  }
  router.push({
    name: 'trade-detail',
    params: { id: tradeId }
  })
}

function navigateToAnalytics(section) {
  router.push({
    name: 'analytics',
    hash: section ? `#${section}` : ''
  })
}

function navigateToOpenTrades() {
  router.push({
    name: 'trades',
    query: { status: 'open' }
  }).then(() => {
    // Scroll to top of the page
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

function navigateToTradesBySymbolAndDate(symbol, tradeDate) {
  console.log('Navigating to trades for:', symbol, tradeDate)
  const date = new Date(tradeDate)
  const formattedDate = date.toISOString().split('T')[0]
  
  router.push({
    name: 'trades',
    query: { 
      symbol: symbol,
      startDate: formattedDate,
      endDate: formattedDate
    }
  }).then(() => {
    // Scroll to top of the page
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

function navigateToTradesFiltered(type) {
  console.log('Navigating to trades filtered by:', type)
  const queryParams = {}
  
  if (type === 'best' && analytics.value.bestTradeDetails) {
    // Filter to show trades for the specific symbol and date of the best trade
    const bestTrade = analytics.value.bestTradeDetails
    queryParams.symbol = bestTrade.symbol
    const date = new Date(bestTrade.trade_date)
    const formattedDate = date.toISOString().split('T')[0]
    queryParams.startDate = formattedDate
    queryParams.endDate = formattedDate
  } else if (type === 'worst' && analytics.value.worstTradeDetails) {
    // Filter to show trades for the specific symbol and date of the worst trade
    const worstTrade = analytics.value.worstTradeDetails
    queryParams.symbol = worstTrade.symbol
    const date = new Date(worstTrade.trade_date)
    const formattedDate = date.toISOString().split('T')[0]
    queryParams.startDate = formattedDate
    queryParams.endDate = formattedDate
  } else if (type === 'avgWin') {
    // Filter to show only profitable trades
    queryParams.pnlType = 'profit'
  } else if (type === 'avgLoss') {
    // Filter to show only losing trades
    queryParams.pnlType = 'loss'
  } else {
    // Fallback to general filtering if trade details aren't available
    if (type === 'best') {
      queryParams.pnlType = 'profit'
    } else if (type === 'worst') {
      queryParams.pnlType = 'loss'
    }
  }
  
  router.push({
    name: 'trades',
    query: queryParams
  }).then(() => {
    // Scroll to top of the page
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

// Chart navigation functions
function navigateToTradesByDate(date) {
  router.push({
    name: 'trades',
    query: {
      startDate: date,
      endDate: date
    }
  }).then(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

function navigateToTradesByPnLType(type) {
  let pnlType = ''
  if (type === 'profit') {
    pnlType = 'profit'
  } else if (type === 'loss') {
    pnlType = 'loss'
  }
  // For breakeven, we don't have a specific filter, so show all trades
  
  const query = {}
  if (pnlType) {
    query.pnlType = pnlType
  }
  
  router.push({
    name: 'trades',
    query
  }).then(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  })
}

// Watch for changes to timeRange and save immediately
// Tier can resolve after mount (slow /auth/me); load the Pro AI insight then.
watch(isProUser, (is_pro, was_pro) => {
  if (is_pro !== was_pro) fetchAiInsight()
})

watch(() => filters.value.timeRange, (newRange) => {
  saveFiltersToStorage()
  // If switching to custom, restore saved dates if available
  if (newRange === 'custom') {
    try {
      const savedStartDate = localStorage.getItem('dashboardCustomStartDate')
      const savedEndDate = localStorage.getItem('dashboardCustomEndDate')
      if (savedStartDate && !filters.value.startDate) {
        filters.value.startDate = savedStartDate
      }
      if (savedEndDate && !filters.value.endDate) {
        filters.value.endDate = savedEndDate
      }
    } catch (e) {
      console.error('Failed to restore custom dates:', e)
    }
  }
})

// Watch for changes to custom dates and save immediately
watch(() => filters.value.startDate, (newDate) => {
  if (filters.value.timeRange === 'custom') {
    saveFiltersToStorage()
  }
})

watch(() => filters.value.endDate, (newDate) => {
  if (filters.value.timeRange === 'custom') {
    saveFiltersToStorage()
  }
})

// Watch for global account filter changes
watch(selectedAccount, () => {
  console.log('Dashboard: Global account filter changed to:', selectedAccount.value || 'All Accounts')
  fetchAnalytics()
  fetchOpenTrades()
  fetchAiInsight()
  fetchRecentTrades()
  fetchBehavioralSummary()
})

async function fetchUserSettings() {
  try {
    const response = await api.get('/settings')
    userSettings.value = response.data.settings
    
    // Load dashboard layout if saved (disable watch during load)
    isInitialLoad = true
    loadDashboardLayout()
    // Re-enable watch after a brief delay to ensure load is complete
    await nextTick()
    setTimeout(() => {
      isInitialLoad = false
    }, 100)
  } catch (error) {
    console.error('Failed to load user settings:', error)
    // Default to average if loading fails
    userSettings.value = { statisticsCalculation: 'average' }
    isInitialLoad = false
  }
}

// Update market status
function updateMarketStatus() {
  const status = getMarketStatus()
  marketStatus.value = {
    isOpen: status.isOpen || status.isRegularHours,
    status: status.marketPhase || status.reason || status.status || 'Market Closed'
  }
}

// Start countdown timer
function startCountdown(intervalMs) {
  clearInterval(countdownInterval)
  nextRefreshIn.value = Math.floor(intervalMs / 1000)
  
  countdownInterval = setInterval(() => {
    nextRefreshIn.value--
    if (nextRefreshIn.value <= 0) {
      nextRefreshIn.value = Math.floor(intervalMs / 1000)
    }
  }, 1000)
}

// Auto-update functionality
function startAutoUpdate() {
  console.log('Dashboard: Starting auto-update check...')
  openPositionsPoller.stop()
  clearInterval(countdownInterval)

  updateMarketStatus()

  const refreshInterval = getRefreshInterval()
  console.log('Dashboard: Refresh interval from market hours:', refreshInterval)

  if (refreshInterval && shouldRefreshPrices()) {
    console.log(`Dashboard: Setting up auto-update every ${refreshInterval/1000} seconds during market hours`)
    isAutoUpdating.value = true

    // Start countdown
    startCountdown(refreshInterval)

    currentRefreshInterval = refreshInterval
    openPositionsPoller.start()
  } else {
    console.log('Dashboard: No auto-update needed - market is closed')
    isAutoUpdating.value = false
  }
}

function stopAutoUpdate() {
  console.log('Dashboard: Stopping auto-update...')
  openPositionsPoller.stop()
  if (countdownInterval) {
    clearInterval(countdownInterval)
    countdownInterval = null
  }
  isAutoUpdating.value = false
  nextRefreshIn.value = 0
}

// Check market status periodically to start/stop updates as needed
function checkMarketStatus() {
  updateMarketStatus()

  const refreshInterval = getRefreshInterval()
  const shouldRefresh = shouldRefreshPrices()

  // If market status changed, restart auto-update
  if (shouldRefresh && !openPositionsPoller.isActive.value) {
    console.log('Dashboard: Market opened - starting auto-updates')
    startAutoUpdate()
  } else if (!shouldRefresh && openPositionsPoller.isActive.value) {
    console.log('Dashboard: Market closed - stopping auto-updates')
    stopAutoUpdate()
  }
}

// Fetch count of expired options and auto-close if setting is enabled
async function fetchExpiredOptionsCount() {
  try {
    // Check if user has auto-close enabled (respect user setting)
    const autoCloseEnabled = userSettings.value?.autoCloseExpiredOptions !== false

    if (!autoCloseEnabled) {
      console.log('[Dashboard] Auto-close expired options is disabled in user settings, skipping check')
      return
    }

    console.log('[Dashboard] Checking for expired options...')
    const response = await api.get('/trades/expired-options')
    console.log('[Dashboard] Expired options response:', response.data)

    const count = response.data.count || 0

    // If there are expired options, auto-close them immediately
    if (count > 0) {
      console.log(`[Dashboard] Found ${count} expired options, auto-closing...`)

      try {
        const closeResponse = await api.post('/trades/expired-options/auto-close', { dryRun: false })
        console.log('[Dashboard] Auto-close response:', closeResponse.data)
        // Options that finished in the money stay open for the user to complete.
        if (!closeResponse.data.closedCount) return

        // Show success notification
        showSuccessModal(
          'Expired Options Auto-Closed',
          `Automatically closed ${closeResponse.data.closedCount} expired option${closeResponse.data.closedCount !== 1 ? 's' : ''}. They finished out of the money and were closed at $0.`
        )

        // Refresh dashboard data
        await Promise.all([
          fetchAnalytics(),
          fetchOpenTrades()
        ])
      } catch (closeError) {
        console.error('[Dashboard] Error auto-closing expired options:', closeError)
        showCriticalError(
          'Auto-Close Failed',
          closeError.response?.data?.error || 'Failed to auto-close expired options'
        )
      }
    }

  } catch (error) {
    console.error('[Dashboard] Error fetching expired options:', error)
  }
}

function handleClickOutside(event) {
  if (showTimeRangeDropdown.value) {
    const target = event.target
    if (!target.closest('[data-dropdown="timeRange"]')) {
      showTimeRangeDropdown.value = false
    }
  }
}

function handleDashboardEscape(event) {
  if (event.key !== 'Escape') return
  if (isCustomizing.value) {
    isCustomizing.value = false
  } else if (showTimeRangeDropdown.value) {
    showTimeRangeDropdown.value = false
  }
}

onMounted(async () => {
  console.log('Dashboard: Component mounted')

  document.addEventListener('click', handleClickOutside)
  document.addEventListener('keydown', handleDashboardEscape)

  // Load manual option prices from localStorage
  loadManualOptionPrices()

  // Load saved time range from localStorage
  try {
    const savedTimeRange = localStorage.getItem('dashboardTimeRange')
    if (savedTimeRange) {
      filters.value.timeRange = savedTimeRange
      if (savedTimeRange === 'custom') {
        filters.value.startDate = localStorage.getItem('dashboardCustomStartDate') || ''
        filters.value.endDate = localStorage.getItem('dashboardCustomEndDate') || ''
      }
    }
  } catch (e) {
    // localStorage load failed
  }

  // Restore hero ribbon $/R display mode
  try {
    dashboardRMode.value = localStorage.getItem('dashboardRMode') === 'true'
  } catch (e) {
    // localStorage load failed
  }

  // Restore open positions indicator view
  try {
    const saved_view = (localStorage.getItem('openPositionsView') || '').replace(/"/g, '')
    if (OPEN_POSITIONS_VIEWS.some(view => view.id === saved_view)) open_positions_view.value = saved_view
  } catch (e) {
    // localStorage load failed
  }

  // Keep the dashboard and shared TradeFilters modal aligned with the
  // persisted trade filter state before any cached dashboard data is restored.
  hydrateSharedTradeFilters()

  // Try to restore cached data from sessionStorage for instant rendering.
  // When a core dataset is not cached, keep the initial loader visible until
  // its first request settles so the dashboard never renders placeholder or
  // unavailable states while the initial requests are still in flight.
  const hasCachedAnalytics = loadCachedAnalytics()
  const hasCachedPositions = loadCachedOpenPositions()

  // Seed userSettings immediately from authStore when available so layout and
  // calculations don't wait on a sequential GET /settings round-trip.
  if (authStore.user?.settings) {
    userSettings.value = authStore.user.settings
    isInitialLoad = true
    loadDashboardLayout()
    nextTick(() => {
      setTimeout(() => { isInitialLoad = false }, 100)
    })
  }

  // Launch settings, analytics, and open positions in parallel instead of
  // gating everything behind a sequential GET /settings waterfall.
  const onboardingRequest = Promise.allSettled([fetchOnboardingStatus(), checkSampleData()]).then(() => {
    activationReady.value = true
  })
  // Banner status (billing, Year Wrapped) loads alongside the core data so a
  // banner is never inserted above the stats after they have painted.
  const billingRequest = fetchBillingAndSubscription()
  const wrappedRequest = yearWrappedStore.checkBannerStatus()
  const settingsRequest = fetchUserSettings()
  const analyticsRequest = fetchAnalytics()
  const openTradesRequest = fetchOpenTrades({ backgroundQuotes: true })

  const initialDataRequests = []
  if (!hasCachedAnalytics) initialDataRequests.push(analyticsRequest)
  if (!hasCachedPositions) initialDataRequests.push(openTradesRequest)
  // Without a remembered status (first visit on this device), hold the
  // loader until banner eligibility is known instead of shifting the page.
  if (!onboardingStatusSeeded) initialDataRequests.push(onboardingRequest)
  if (!billingStatusSeeded) initialDataRequests.push(billingRequest)
  if (!wrappedStatusSeeded) initialDataRequests.push(wrappedRequest)

  if (initialDataRequests.length > 0) {
    // Wait for uncached core data (and settings if not already seeded from authStore)
    if (!authStore.user?.settings) {
      initialDataRequests.push(settingsRequest)
    }
    await Promise.allSettled(initialDataRequests)
  }

  // Core data is now available (from cache or the first request). Child cards
  // that fetch independently mount below with their own loading skeletons.
  initialLoading.value = false

  // Requests backed by cached data continue as silent background refreshes.
  fetchExpiredOptionsCount()

  // New dashboard sections — fire-and-forget; cards show their own loading states.
  fetchAiInsight()
  fetchBehavioralSummary()
  fetchRecentTrades()

  // Set initial refresh timestamp
  lastRefresh.value = new Date()

  // Start auto-update functionality
  startAutoUpdate()

  // Check market status every minute to handle market open/close transitions
  marketStatusPoller.start()
})

onUnmounted(() => {
  cancelInsightRefresh()
  console.log('Dashboard: Component unmounting - cleaning up all intervals...')

  document.removeEventListener('click', handleClickOutside)
  document.removeEventListener('keydown', handleDashboardEscape)

  // Stop auto-update (stops the open-positions poller and countdown).
  // The visibility-gated pollers also clean themselves up on scope dispose.
  stopAutoUpdate()

  // Defensive cleanup - ensure the countdown interval is cleared
  if (countdownInterval) {
    clearInterval(countdownInterval)
    countdownInterval = null
  }

  console.log('Dashboard: All intervals cleared')
})
</script>
