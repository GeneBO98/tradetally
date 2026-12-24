<template>
  <div class="space-y-4">
    <!-- Basic filters always visible -->
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2" :class="{ 'lg:grid-cols-4': !periodOnly }">
      <div v-if="!periodOnly">
        <label for="symbol" class="label">Symbol</label>
        <SymbolAutocomplete
          id="symbol"
          v-model="filters.symbol"
          placeholder="e.g., AAPL"
          @select="applyFilters"
        />
        <label class="flex items-center mt-1.5 cursor-pointer">
          <input
            type="checkbox"
            v-model="filters.symbolExact"
            class="checkbox"
          />
          <span class="ml-1.5 text-xs text-gray-500 dark:text-gray-400">Exact match</span>
        </label>
      </div>

      <label v-if="periodOnly" class="sm:col-span-2">
        <span class="label">Time Period</span>
        <BaseSelect :model-value="selectedPeriod" :options="timePeriodOptions" :searchable="false" aria-label="Time period" @update:model-value="selectTimePeriod" />
      </label>
      <div v-else-if="!hideTimePeriod">
        <label class="label">Time Period</label>
        <div class="relative" data-dropdown="timePeriod">
          <button
            @click.stop="showTimePeriodDropdown = !showTimePeriodDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">{{ getSelectedTimePeriodText() }}</span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>
          <div v-if="showTimePeriodDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div
              v-for="option in timePeriodOptions"
              :key="option.value"
              @click="selectTimePeriod(option.value)"
              class="px-3 py-2 cursor-pointer text-sm"
              :class="selectedPeriod === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
            >
              {{ option.label }}
            </div>
          </div>
        </div>
      </div>

      <div v-if="!hideTimePeriod && selectedPeriod === 'custom'">
        <label for="startDate" class="label">Start Date</label>
        <BaseDatePicker
          id="startDate"
          v-model="filters.startDate"
          @keydown.enter="applyFilters" />
      </div>

      <div v-if="!hideTimePeriod && selectedPeriod === 'custom'">
        <label for="endDate" class="label">End Date</label>
        <BaseDatePicker
          id="endDate"
          v-model="filters.endDate"
          @keydown.enter="applyFilters" />
      </div>

      <div v-if="!periodOnly">
        <label class="label">Strategy</label>
        <div class="relative" data-dropdown="strategy">
          <button
            @click.stop="showStrategyDropdown = !showStrategyDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">
              {{ getSelectedStrategyText() }}
            </span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>

          <div v-if="showStrategyDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div class="p-1">
              <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                <input
                  type="checkbox"
                  :checked="!filters.strategies || filters.strategies.length === 0"
                  @change="toggleAllStrategies"
                  class="checkbox"
                />
                <span class="ml-3 text-sm text-gray-900 dark:text-white">All Strategies</span>
              </label>
            </div>
            <div class="border-t border-gray-200 dark:border-gray-600">
              <div v-for="strategy in visibleStrategyOptions" :key="strategy.value" class="p-1">
                <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                  <input
                    type="checkbox"
                    :value="strategy.value"
                    v-model="filters.strategies"
                    class="checkbox"
                  />
                  <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ strategy.label }}</span>
                </label>
              </div>
            </div>
            <div v-if="strategyUsage.length" class="border-t border-gray-200 dark:border-gray-600 p-1">
              <button
                @click.stop="openStrategyManager"
                type="button"
                class="btn-ghost btn-sm w-full"
              >
                Manage strategies
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-if="!periodOnly">
        <label class="label">Setup</label>
        <div class="relative" data-dropdown="setup">
          <button
            @click.stop="showSetupDropdown = !showSetupDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">{{ getSelectedSetupText() }}</span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>

          <div v-if="showSetupDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div class="p-1">
              <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                <input
                  type="checkbox"
                  :checked="!filters.setups || filters.setups.length === 0"
                  @change="toggleAllSetups"
                  class="checkbox"
                />
                <span class="ml-3 text-sm text-gray-900 dark:text-white">All Setups</span>
              </label>
            </div>
            <div class="border-t border-gray-200 dark:border-gray-600">
              <div v-for="setup in visibleSetupOptions" :key="setup" class="p-1">
                <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                  <input
                    type="checkbox"
                    :value="setup"
                    v-model="filters.setups"
                    class="checkbox"
                  />
                  <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ setup }}</span>
                </label>
              </div>
            </div>
            <div v-if="setupUsage.length" class="border-t border-gray-200 dark:border-gray-600 p-1">
              <button
                @click.stop="openSetupManager"
                type="button"
                class="btn-ghost btn-sm w-full"
              >
                Manage setups
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <DropdownItemManager
      v-model:show="showStrategyManager"
      title="Manage Strategies"
      reorderable
      :items="orderedStrategyUsage"
      :hidden="hiddenStrategies"
      @toggle="toggleStrategy"
      @move="handleStrategyMove"
    />
    <DropdownItemManager
      v-model:show="showSetupManager"
      title="Manage Setups"
      reorderable
      :items="orderedSetupUsage"
      :hidden="hiddenSetups"
      @toggle="toggleSetup"
      @move="handleSetupMove"
    />

    <!-- Second Row of Basic Filters -->
    <div v-if="!periodOnly" class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div>
        <label class="label">Trade Status</label>
        <div class="relative" data-dropdown="status">
          <button
            @click.stop="showStatusDropdown = !showStatusDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">{{ getSelectedStatusText() }}</span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>
          <div v-if="showStatusDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div
              v-for="option in statusOptions"
              :key="option.value"
              @click="selectStatus(option.value)"
              class="px-3 py-2 cursor-pointer text-sm"
              :class="filters.status === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
            >
              {{ option.label }}
            </div>
          </div>
        </div>
      </div>

      <div>
        <label class="label">Position Type</label>
        <div class="relative" data-dropdown="side">
          <button
            @click.stop="showSideDropdown = !showSideDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">{{ getSelectedSideText() }}</span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>
          <div v-if="showSideDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div
              v-for="option in sideOptions"
              :key="option.value"
              @click="selectSide(option.value)"
              class="px-3 py-2 cursor-pointer text-sm"
              :class="filters.side === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
            >
              {{ option.label }}
            </div>
          </div>
        </div>
      </div>

      <div>
        <label class="label">Instrument Type</label>
        <div class="relative" data-dropdown="instrumentType">
          <button
            @click.stop="showInstrumentTypeDropdown = !showInstrumentTypeDropdown"
            class="input w-full text-left flex items-center justify-between"
            type="button"
          >
            <span class="truncate">
              {{ getSelectedInstrumentTypeText() }}
            </span>
            <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
            </svg>
          </button>

          <div v-if="showInstrumentTypeDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
            <div class="p-1">
              <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                <input
                  type="checkbox"
                  :checked="!filters.instrumentTypes || filters.instrumentTypes.length === 0"
                  @change="toggleAllInstrumentTypes"
                  class="checkbox"
                />
                <span class="ml-3 text-sm text-gray-900 dark:text-white">All Types</span>
              </label>
            </div>
            <div class="border-t border-gray-200 dark:border-gray-600">
              <div v-for="type in instrumentTypeOptions" :key="type.value" class="p-1">
                <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                  <input
                    type="checkbox"
                    :value="type.value"
                    v-model="filters.instrumentTypes"
                    class="checkbox"
                  />
                  <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ type.label }}</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div>
        <label class="label">Tags</label>
        <TagManagement v-model="filters.tags" />
      </div>
    </div>

    <slot />

    <!-- Advanced filters toggle -->
    <div v-if="!periodOnly" class="pt-2">
      <button
        type="button"
        @click.stop.prevent="showAdvanced = !showAdvanced"
        class="flex items-center text-sm text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-200"
      >
        <ChevronRightIcon 
          :class="[showAdvanced ? 'rotate-90' : '', 'h-4 w-4 mr-1 transition-transform']"
        />
        Advanced Filters
        <span
          v-if="showProLock"
          class="badge-primary ml-2"
        >Pro</span>
        <span v-else-if="activeAdvancedCount > 0" class="ml-2 bg-primary-100 text-primary-800 dark:bg-primary-900/20 dark:text-primary-400 text-xs px-2 py-0.5 rounded-full">
          {{ activeAdvancedCount }}
        </span>
      </button>
    </div>

    <!-- Advanced filters (collapsible, Pro only) -->
    <div v-if="!periodOnly && showAdvanced && showProLock" class="border-t border-gray-200 dark:border-gray-700 pt-4">
      <ProUpgradePrompt
        variant="compact"
        description="Filter by sector, price, quantity, P&L, hold time, broker, day of week, market session, and quality grade with Pro."
      />
    </div>
    <div v-else-if="!periodOnly && showAdvanced && isProUser" class="border-t border-gray-200 dark:border-gray-700 pt-4 space-y-6">
      <!-- Range Filters and Timing & Options - Side by Side -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <!-- Range Filters Group -->
        <div class="bg-gray-50 dark:bg-gray-800/50 rounded-lg p-4">
          <h4 class="text-label mb-3">Range Filters</h4>
          <div class="space-y-4">
            <!-- Price Range -->
            <div>
              <label class="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1.5">Entry Price</label>
              <div class="flex items-center gap-1.5">
                <input
                  v-model.number="filters.minPrice"
                  type="number"
                  step="0.01"
                  min="0"
                  class="input input-sm flex-1"
                  placeholder="Min"
                  @keydown.enter="applyFilters"
                />
                <span class="text-xs text-gray-400">-</span>
                <input
                  v-model.number="filters.maxPrice"
                  type="number"
                  step="0.01"
                  min="0"
                  class="input input-sm flex-1"
                  placeholder="Max"
                  @keydown.enter="applyFilters"
                />
              </div>
            </div>

            <!-- Quantity Range -->
            <div>
              <label class="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1.5">Share Quantity</label>
              <div class="flex items-center gap-1.5">
                <input
                  v-model.number="filters.minQuantity"
                  type="number"
                  min="0"
                  class="input input-sm flex-1"
                  placeholder="Min"
                  @keydown.enter="applyFilters"
                />
                <span class="text-xs text-gray-400">-</span>
                <input
                  v-model.number="filters.maxQuantity"
                  type="number"
                  min="0"
                  class="input input-sm flex-1"
                  placeholder="Max"
                  @keydown.enter="applyFilters"
                />
              </div>
            </div>

            <!-- P&L Range -->
            <div>
              <label class="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1.5">P&L ($)</label>
              <div class="flex items-center gap-1.5">
                <input
                  v-model.number="filters.minPnl"
                  type="number"
                  step="0.01"
                  class="input input-sm flex-1"
                  placeholder="Min"
                  @keydown.enter="applyFilters"
                />
                <span class="text-xs text-gray-400">-</span>
                <input
                  v-model.number="filters.maxPnl"
                  type="number"
                  step="0.01"
                  class="input input-sm flex-1"
                  placeholder="Max"
                  @keydown.enter="applyFilters"
                />
              </div>
            </div>
          </div>
        </div>

        <!-- Timing & Options Group -->
        <div class="bg-gray-50 dark:bg-gray-800/50 rounded-lg p-4">
          <h4 class="text-label mb-3">Timing & Options</h4>
          <div class="space-y-4">
            <!-- Hold Time -->
            <div>
              <label class="label">Hold Time</label>
              <div class="relative" data-dropdown="holdTime">
                <button
                  @click.stop="showHoldTimeDropdown = !showHoldTimeDropdown"
                  class="input w-full text-left flex items-center justify-between"
                  type="button"
                >
                  <span class="truncate">{{ getSelectedHoldTimeText() }}</span>
                  <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                  </svg>
                </button>
                <div v-if="showHoldTimeDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                  <div
                    v-for="option in holdTimeOptions"
                    :key="option.value"
                    @click="selectHoldTime(option.value)"
                    class="px-3 py-2 cursor-pointer text-sm"
                    :class="filters.holdTime === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
                  >
                    {{ option.label }}
                  </div>
                </div>
              </div>
            </div>

            <!-- Market Session -->
            <div>
              <label class="label">Market Session</label>
              <div class="card grid grid-cols-3 gap-1 p-1 dark:border-gray-600">
                <label
                  v-for="session in marketSessionOptions"
                  :key="session.value"
                  class="cursor-pointer rounded-md px-2 py-2 text-center text-xs font-medium transition-colors"
                  :class="filters.market_sessions.includes(session.value) ? 'segment-active' : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'"
                >
                  <input
                    v-model="filters.market_sessions"
                    type="checkbox"
                    :value="session.value"
                    class="sr-only"
                  />
                  {{ session.label }}
                </label>
              </div>
              <p class="mt-1.5 text-xs text-gray-500 dark:text-gray-400">Based on entry time in New York.</p>
            </div>

            <!-- Day of Week -->
            <div>
              <label class="label">Day of Week</label>
              <div class="relative" data-dropdown="dayOfWeek">
                <button
                  @click.stop="showDayOfWeekDropdown = !showDayOfWeekDropdown"
                  class="input w-full text-left flex items-center justify-between"
                  type="button"
                >
                  <span class="truncate">
                    {{ getSelectedDayOfWeekText() }}
                  </span>
                  <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                  </svg>
                </button>

                <div v-if="showDayOfWeekDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                  <div class="p-1">
                    <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                      <input
                        type="checkbox"
                        :checked="!filters.daysOfWeek || filters.daysOfWeek.length === 0"
                        @change="toggleAllDaysOfWeek"
                        class="checkbox"
                      />
                      <span class="ml-3 text-sm text-gray-900 dark:text-white">All Days</span>
                    </label>
                  </div>
                  <div class="border-t border-gray-200 dark:border-gray-600">
                    <div v-for="day in dayOfWeekOptions" :key="day.value" class="p-1">
                      <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                        <input
                          type="checkbox"
                          :value="day.value"
                          v-model="filters.daysOfWeek"
                          class="checkbox"
                        />
                        <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ day.label }}</span>
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- Option Type Filter (only shown when Options selected in main filters) -->
            <div v-if="filters.instrumentTypes.includes('option')">
              <label class="label">Option Type</label>
              <div class="relative" data-dropdown="optionType">
                <button
                  @click.stop="showOptionTypeDropdown = !showOptionTypeDropdown"
                  class="input w-full text-left flex items-center justify-between"
                  type="button"
                >
                  <span class="truncate">
                    {{ getSelectedOptionTypeText() }}
                  </span>
                  <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                  </svg>
                </button>

                <div v-if="showOptionTypeDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                  <div class="p-1">
                    <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                      <input
                        type="checkbox"
                        :checked="!filters.optionTypes || filters.optionTypes.length === 0"
                        @change="toggleAllOptionTypes"
                        class="checkbox"
                      />
                      <span class="ml-3 text-sm text-gray-900 dark:text-white">All Option Types</span>
                    </label>
                  </div>
                  <div class="border-t border-gray-200 dark:border-gray-600">
                    <div v-for="type in optionTypeOptions" :key="type.value" class="p-1">
                      <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                        <input
                          type="checkbox"
                          :value="type.value"
                          v-model="filters.optionTypes"
                          class="checkbox"
                        />
                        <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ type.label }}</span>
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Trade Characteristics Group -->
      <div class="bg-gray-50 dark:bg-gray-800/50 rounded-lg p-4">
        <h4 class="text-label mb-3">Trade Characteristics</h4>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <!-- Sector -->
          <div>
            <label class="label">Sector</label>
            <div class="relative" data-dropdown="sector">
              <button
                @click.stop="showSectorDropdown = !showSectorDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
                :disabled="loadingSectors"
              >
                <span class="truncate">
                  {{ getSelectedSectorText() }}
                </span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>

              <div v-if="showSectorDropdown && !loadingSectors" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div class="p-1">
                  <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                    <input
                      type="checkbox"
                      :checked="!filters.sectors || filters.sectors.length === 0"
                      @change="toggleAllSectors"
                      class="checkbox"
                    />
                    <span class="ml-3 text-sm text-gray-900 dark:text-white">All Sectors</span>
                  </label>
                </div>
                <div class="border-t border-gray-200 dark:border-gray-600">
                  <div v-for="sector in availableSectors" :key="sector" class="p-1">
                    <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                      <input
                        type="checkbox"
                        :value="sector"
                        v-model="filters.sectors"
                        class="checkbox"
                      />
                      <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ sector }}</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- News -->
          <div>
            <label class="label">News</label>
            <div class="relative" data-dropdown="news">
              <button
                @click.stop="showNewsDropdown = !showNewsDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
              >
                <span class="truncate">{{ getSelectedNewsText() }}</span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>
              <div v-if="showNewsDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div
                  v-for="option in newsOptions"
                  :key="option.value"
                  @click="selectNews(option.value)"
                  class="px-3 py-2 cursor-pointer text-sm"
                  :class="filters.hasNews === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
                >
                  {{ option.label }}
                </div>
              </div>
            </div>
          </div>

          <!-- Broker -->
          <div>
            <label class="label">Broker</label>
            <div class="relative" data-dropdown="broker">
              <button
                @click.stop="showBrokerDropdown = !showBrokerDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
                :disabled="loadingBrokers"
              >
                <span class="truncate">
                  {{ getSelectedBrokerText() }}
                </span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>

              <div v-if="showBrokerDropdown && !loadingBrokers" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div class="p-1">
                  <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                    <input
                      type="checkbox"
                      :checked="!filters.brokers || filters.brokers.length === 0"
                      @change="toggleAllBrokers"
                      class="checkbox"
                    />
                    <span class="ml-3 text-sm text-gray-900 dark:text-white">All Brokers</span>
                  </label>
                </div>
                <div class="border-t border-gray-200 dark:border-gray-600">
                  <div v-for="broker in availableBrokers" :key="broker" class="p-1">
                    <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                      <input
                        type="checkbox"
                        :value="broker"
                        v-model="filters.brokers"
                        class="checkbox"
                      />
                      <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ broker }}</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- P&L Type -->
          <div>
            <label class="label">P&L Type</label>
            <div class="relative" data-dropdown="pnlType">
              <button
                @click.stop="showPnlTypeDropdown = !showPnlTypeDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
              >
                <span class="truncate">{{ getSelectedPnlTypeText() }}</span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>
              <div v-if="showPnlTypeDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div
                  v-for="option in pnlTypeOptions"
                  :key="option.value"
                  @click="selectPnlType(option.value)"
                  class="px-3 py-2 cursor-pointer text-sm"
                  :class="filters.pnlType === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
                >
                  {{ option.label }}
                </div>
              </div>
            </div>
          </div>

          <!-- Quality Grade -->
          <div>
            <label class="label">Quality Grade</label>
            <div class="relative" data-dropdown="qualityGrade">
              <button
                @click.stop="showQualityGradeDropdown = !showQualityGradeDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
              >
                <span class="truncate">
                  {{ getSelectedQualityGradeText() }}
                </span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>

              <div v-if="showQualityGradeDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div class="p-1">
                  <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                    <input
                      type="checkbox"
                      :checked="!filters.qualityGrades || filters.qualityGrades.length === 0"
                      @change="toggleAllQualityGrades"
                      class="checkbox"
                    />
                    <span class="ml-3 text-sm text-gray-900 dark:text-white">All Grades</span>
                  </label>
                </div>
                <div class="border-t border-gray-200 dark:border-gray-600">
                  <div v-for="grade in qualityGradeOptions" :key="grade.value" class="p-1">
                    <label class="flex items-center w-full px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer">
                      <input
                        type="checkbox"
                        :value="grade.value"
                        v-model="filters.qualityGrades"
                        class="checkbox"
                      />
                      <span class="ml-3 text-sm text-gray-900 dark:text-white">{{ grade.label }}</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Playbook Review -->
          <div>
            <label class="label">Playbook Review</label>
            <div class="relative" data-dropdown="playbookReview">
              <button
                @click.stop="showPlaybookReviewDropdown = !showPlaybookReviewDropdown"
                class="input w-full text-left flex items-center justify-between"
                type="button"
                data-testid="playbook-review-filter"
                data-tour="playbook-review-filter"
              >
                <span class="truncate">{{ getSelectedPlaybookReviewText() }}</span>
                <svg class="h-4 w-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
                </svg>
              </button>
              <div v-if="showPlaybookReviewDropdown" class="dropdown-menu absolute z-10 mt-1 w-full max-h-60 overflow-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500">
                <div
                  v-for="option in playbookReviewOptions"
                  :key="option.value"
                  @click="selectPlaybookReview(option.value)"
                  class="px-3 py-2 cursor-pointer text-sm"
                  :class="filters.playbook_review === option.value ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300' : 'text-gray-900 dark:text-white hover:bg-gray-100 dark:hover:bg-gray-700'"
                >
                  {{ option.label }}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <span v-if="periodOnly" class="text-data-secondary">Accounts follow the global selector.</span>
      <div v-else class="min-h-[1.25rem]">
        <div
          v-if="filters.importId || filters.needs_review"
          class="callout-info inline-flex items-center gap-2"
        >
          <span>{{ filters.importId ? 'Showing trades from this import only' : 'Showing trades to check only' }}</span>
          <button
            type="button"
            class="font-medium text-primary-700 underline decoration-primary-300 underline-offset-2 hover:text-primary-800 dark:text-primary-300 dark:hover:text-primary-200"
            @click="clearImportFilter"
          >
            Show all trades
          </button>
        </div>
        <div v-else-if="activeFiltersCount > 0" class="text-sm text-gray-600 dark:text-gray-400">
          {{ activeFiltersCount }} filter{{ activeFiltersCount !== 1 ? 's' : '' }} active
        </div>
      </div>
      <div class="flex space-x-3">
        <button v-if="periodOnly" @click="selectedPeriod = 'all'; applyFilters()" class="btn-secondary">All time</button>
        <button v-else @click="resetFilters" class="btn-secondary">
          Reset
        </button>
        <button @click="applyFilters" class="btn-primary">
          Apply Filters
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { resolveDatePreset, monthPresetOptions } from '@/utils/datePresets'
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ChevronRightIcon } from '@heroicons/vue/24/outline'
import api from '@/services/api'
import TagManagement from './TagManagement.vue'
import DropdownItemManager from './DropdownItemManager.vue'
import { useHiddenDropdownItems } from '@/composables/useHiddenDropdownItems'
import { useStrategyOrder } from '@/composables/useStrategyOrder'
import { useSetupOrder } from '@/composables/useSetupOrder'
import { useTradesStore } from '@/stores/trades'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { formatLocalDate } from '@/utils/date'
import { useGlobalAccountFilter } from '@/composables/useGlobalAccountFilter'
import SymbolAutocomplete from '@/components/common/SymbolAutocomplete.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useProAccess } from '@/composables/useProAccess'
import { isProTradeFilterKey } from '@/utils/proTradeFilters'

const props = defineProps({
  // When true (default), TradeFilters auto-emits a `filter` event on mount
  // if saved/route filters are present. The trade list and analytics views
  // rely on this to restore filters when the user lands from another page.
  // The dashboard renders this component inside a modal that's only opened
  // by an explicit user click, so the mount-time emit would slam the modal
  // shut the instant it opens — those callers should pass false.
  autoApplyOnMount: { type: Boolean, default: true },
  // When true, hides the Time Period / custom date controls. The dashboard
  // passes this because its header already has a dedicated quick-range
  // selector and intentionally ignores date filters from this panel, so the
  // duplicate (non-functional) date picker only caused confusion (issue #350).
  hideTimePeriod: { type: Boolean, default: false },
  // The simulator accepts only dates and the global account. Keep other saved filters intact.
  periodOnly: { type: Boolean, default: false },
  // Panels that stay mounted restore the applied settings when dismissed.
  dialogOpen: { type: Boolean, default: false }
})
const emit = defineEmits(['filter', 'reset'])
const route = useRoute()
const router = useRouter()
const tradesStore = useTradesStore()
const uiPreferencesStore = useUiPreferencesStore()
const { selectedAccount, isFiltered: globalAccountFilterActive } = useGlobalAccountFilter()

const showAdvanced = ref(false)
const { isProUser, showProLock } = useProAccess()

// Load saved period from localStorage on initialization
const savedPeriodInit = localStorage.getItem('tradeFiltersPeriod')
const selectedPeriod = ref(urlHasFilterParams() ? (route.query.startDate || route.query.endDate ? 'custom' : 'all') : (savedPeriodInit || 'all'))
console.log('[TradeFilters] Initialized selectedPeriod from localStorage:', selectedPeriod.value)

// Apply a period preset (7d, 30d, etc.)
function applyPeriodPreset() {
  if (selectedPeriod.value !== 'custom') {
    const range = resolveDatePreset(selectedPeriod.value)
    filters.value.startDate = range.start_date
    filters.value.endDate = range.end_date
  }
}

// Choosing a period edits the draft. Persist only after Apply.
function savePeriod() {
  try {
    localStorage.setItem('tradeFiltersPeriod', selectedPeriod.value)
    uiPreferencesStore.notifyChanged('tradeFiltersPeriod', selectedPeriod.value)
  } catch (e) {
    // localStorage save failed
  }
}

const availableSectors = ref([])
const loadingSectors = ref(false)
const availableBrokers = ref([])
const loadingBrokers = ref(false)
const loadingStrategies = ref(false)

// Dropdown visibility
const showStrategyDropdown = ref(false)
const showSetupDropdown = ref(false)
const showSectorDropdown = ref(false)
const showDayOfWeekDropdown = ref(false)
const showBrokerDropdown = ref(false)
const showInstrumentTypeDropdown = ref(false)
const showOptionTypeDropdown = ref(false)
const showQualityGradeDropdown = ref(false)
const showTimePeriodDropdown = ref(false)
const showStatusDropdown = ref(false)
const showSideDropdown = ref(false)
const showHoldTimeDropdown = ref(false)
const showNewsDropdown = ref(false)
const showPnlTypeDropdown = ref(false)
const showPlaybookReviewDropdown = ref(false)

// Day of week options (weekdays only - markets are closed weekends)
const dayOfWeekOptions = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' }
]

const marketSessionOptions = [
  { value: 'pre_market', label: 'Pre-market' },
  { value: 'regular', label: 'Market' },
  { value: 'post_market', label: 'Post-market' }
]

// Instrument type options
const instrumentTypeOptions = [
  { value: 'stock', label: 'Stocks' },
  { value: 'option', label: 'Options' },
  { value: 'future', label: 'Futures' },
  { value: 'crypto', label: 'Crypto' },
  { value: 'forex', label: 'Forex' },
  { value: 'cfd', label: 'CFD / Metal' }
]

// Option type options
const optionTypeOptions = [
  { value: 'call', label: 'Calls' },
  { value: 'put', label: 'Puts' }
]

// Quality grade options
const qualityGradeOptions = [
  { value: 'A', label: 'A - Excellent' },
  { value: 'B', label: 'B - Good' },
  { value: 'C', label: 'C - Average' },
  { value: 'D', label: 'D - Below Average' },
  { value: 'F', label: 'F - Poor' }
]

// Time period options
const timePeriodOptions = [
  { value: 'today', label: 'Today' },
  ...monthPresetOptions,
  { value: 'custom', label: 'Custom Range' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: '90d', label: 'Last 90 Days' },
  { value: 'ytd', label: 'Year to Date' },
  { value: '1y', label: 'Last Year' },
  { value: 'all', label: 'All Time' }
]

// Trade status options
const statusOptions = [
  { value: '', label: 'All Trades' },
  { value: 'open', label: 'Open Only' },
  { value: 'closed', label: 'Closed Only' }
]

// Position type options
const sideOptions = [
  { value: '', label: 'All' },
  { value: 'long', label: 'Long' },
  { value: 'short', label: 'Short' }
]

// Hold time options
const holdTimeOptions = [
  { value: '', label: 'All' },
  { value: '< 1 min', label: '< 1 minute' },
  { value: '1-5 min', label: '1-5 minutes' },
  { value: '5-15 min', label: '5-15 minutes' },
  { value: '15-30 min', label: '15-30 minutes' },
  { value: '30-60 min', label: '30-60 minutes' },
  { value: '1-2 hours', label: '1-2 hours' },
  { value: '2-4 hours', label: '2-4 hours' },
  { value: '4-24 hours', label: '4-24 hours' },
  { value: '1-7 days', label: '1-7 days' },
  { value: '1-4 weeks', label: '1-4 weeks' },
  { value: '1+ months', label: '1+ months' },
  { value: '< 15 min', label: 'Under 15 minutes' },
  { value: '15 min-4 hours', label: '15 minutes to 4 hours' },
  { value: '1+ weeks', label: '1 week or more' }
]

// News filter options
const newsOptions = [
  { value: '', label: 'All Trades' },
  { value: 'true', label: 'With News' },
  { value: 'false', label: 'No News' }
]

// Playbook review status options (issue #435)
const playbookReviewOptions = [
  { value: '', label: 'All Trades' },
  { value: 'unreviewed', label: 'Not reviewed' },
  { value: 'reviewed', label: 'Reviewed' }
]

// P&L type options
const pnlTypeOptions = [
  { value: '', label: 'All' },
  { value: 'profit', label: 'Profit Only' },
  { value: 'loss', label: 'Loss Only' }
]

// Strategy options
const defaultStrategyOptions = [
  { value: 'scalper', label: 'Scalper' },
  { value: 'momentum', label: 'Momentum' },
  { value: 'mean_reversion', label: 'Mean Reversion' },
  { value: 'swing', label: 'Swing' },
  { value: 'day_trading', label: 'Day Trading' },
  { value: 'position', label: 'Position Trading' },
  { value: 'breakout', label: 'Breakout' },
  { value: 'reversal', label: 'Reversal' },
  { value: 'trend_following', label: 'Trend Following' },
  { value: 'contrarian', label: 'Contrarian' },
  { value: 'news_momentum', label: 'News Momentum' },
  { value: 'news_swing', label: 'News Swing' },
  { value: 'news_uncertainty', label: 'News Uncertainty' }
]
const strategyOptions = ref([...defaultStrategyOptions])

// Hide/manage strategies and setups in the dropdowns
const {
  hiddenStrategies,
  hiddenSetups,
  refresh: refreshHiddenItems,
  toggleStrategy,
  toggleSetup
} = useHiddenDropdownItems()
const {
  orderNames: orderStrategyNames,
  orderUsageItems: orderStrategyUsageItems,
  moveStrategyInUsage,
  refresh: refreshStrategyOrder
} = useStrategyOrder()
const {
  orderNames: orderSetupNames,
  orderUsageItems: orderSetupUsageItems,
  moveSetupInUsage,
  refresh: refreshSetupOrder
} = useSetupOrder()
const strategyUsage = ref([]) // [{ name, count }] for the manage modal
const setupUsage = ref([])
const showStrategyManager = ref(false)
const showSetupManager = ref(false)

const orderedStrategyUsage = computed(() => orderStrategyUsageItems(strategyUsage.value))
const orderedSetupUsage = computed(() => orderSetupUsageItems(setupUsage.value))

function handleStrategyMove({ name, direction }) {
  moveStrategyInUsage(strategyUsage.value, name, direction)
  mergeStrategyOptions(strategyUsage.value.map((u) => u.name))
}

function handleSetupMove({ name, direction }) {
  moveSetupInUsage(setupUsage.value, name, direction)
}

// Drop hidden strategies from the dropdown, but always keep currently selected
// ones visible so an active filter is never silently lost.
const visibleStrategyOptions = computed(() => {
  const visible = strategyOptions.value.filter(
    opt => !hiddenStrategies.value.includes(opt.value) || (filters.value.strategies || []).includes(opt.value)
  )
  const orderedValues = orderStrategyNames(visible.map((opt) => opt.value))
  const byValue = new Map(visible.map((opt) => [opt.value, opt]))
  return orderedValues.map((value) => byValue.get(value)).filter(Boolean)
})

// Setups are free-form names from /trades/setups (no predefined defaults).
// Drop hidden ones, but keep currently selected setups visible.
const visibleSetupOptions = computed(() => {
  const names = setupUsage.value.map((u) => u.name)
  const visible = names.filter(
    name => !hiddenSetups.value.includes(name) || (filters.value.setups || []).includes(name)
  )
  return orderSetupNames(visible)
})

// Initialize filters with defaults, then load from localStorage
const defaultFilters = {
  // Basic filters
  symbol: '',
  symbolExact: false, // When true, use exact symbol matching instead of prefix
  startDate: '',
  endDate: '',
  strategy: '', // Keep for backward compatibility
  strategies: [], // New multi-select array
  setups: [], // New multi-select array for setups
  sector: '', // Keep for backward compatibility
  sectors: [], // New multi-select array
  tags: [], // New multi-select array for tags
  hasNews: '',
  // Advanced filters
  side: '',
  minPrice: null,
  maxPrice: null,
  minQuantity: null,
  maxQuantity: null,
  status: '',
  minPnl: null,
  maxPnl: null,
  pnlType: '',
  holdTime: '',
  broker: '', // Keep for backward compatibility
  brokers: [], // New multi-select array
  importId: '',
  needs_review: '',
  accounts: '',
  daysOfWeek: [], // New multi-select array for days
  market_sessions: [],
  instrumentTypes: [], // New multi-select array for instrument types
  optionTypes: [], // New multi-select array for option types (call/put)
  qualityGrades: [], // New multi-select array for quality grades
  playbook_review: '' // 'reviewed' | 'unreviewed' | '' (all)
}

function urlHasFilterParams() {
  return !!(
    route.query.symbol || route.query.startDate || route.query.endDate ||
    route.query.strategy || route.query.strategies || route.query.setups || route.query.sector ||
    route.query.sectors || route.query.status || route.query.minPrice ||
    route.query.maxPrice || route.query.minQuantity || route.query.maxQuantity ||
    route.query.holdTime || route.query.broker || route.query.brokers ||
    route.query.minHoldTime || route.query.maxHoldTime || route.query.pnlType ||
    route.query.importId || route.query.needs_review || route.query.tags || route.query.market_sessions ||
    route.query.playbook_review
  )
}

// Load saved filters from localStorage on initialization
function loadInitialFilters() {
  // When the URL carries explicit filter params, treat the URL as authoritative
  // and skip the localStorage merge. Otherwise stale persisted filters (e.g. a
  // previous "status: open" selection) layer onto a click-through like
  // /trades?symbol=X and produce empty results.
  if (urlHasFilterParams()) {
    return { ...defaultFilters }
  }

  try {
    const savedFilters = localStorage.getItem('tradeFilters')
    const savedPeriod = localStorage.getItem('tradeFiltersPeriod')
    console.log('[TradeFilters] Loading initial filters:', { savedFilters, savedPeriod })

    if (savedFilters) {
      const parsed = JSON.parse(savedFilters)
      console.log('[TradeFilters] Parsed filters:', parsed)
      console.log('[TradeFilters] startDate:', parsed.startDate, 'endDate:', parsed.endDate)

      // Convert comma-separated strings back to arrays
      if (parsed.strategies && typeof parsed.strategies === 'string') {
        parsed.strategies = parsed.strategies.split(',').filter(Boolean)
      }
      if (parsed.setups && typeof parsed.setups === 'string') {
        parsed.setups = parsed.setups.split(',').filter(Boolean)
      }
      if (parsed.sectors && typeof parsed.sectors === 'string') {
        parsed.sectors = parsed.sectors.split(',').filter(Boolean)
      }
      if (parsed.tags && typeof parsed.tags === 'string') {
        parsed.tags = parsed.tags.split(',').filter(Boolean)
      }
      if (parsed.brokers && typeof parsed.brokers === 'string') {
        parsed.brokers = parsed.brokers.split(',').filter(Boolean)
      }
      delete parsed.accounts
      if (parsed.daysOfWeek && typeof parsed.daysOfWeek === 'string') {
        parsed.daysOfWeek = parsed.daysOfWeek.split(',').filter(Boolean).map(Number)
      }
      if (parsed.market_sessions && typeof parsed.market_sessions === 'string') {
        parsed.market_sessions = parsed.market_sessions.split(',').filter(Boolean)
      }
      if (parsed.instrumentTypes && typeof parsed.instrumentTypes === 'string') {
        parsed.instrumentTypes = parsed.instrumentTypes.split(',').filter(Boolean)
      }
      if (parsed.optionTypes && typeof parsed.optionTypes === 'string') {
        parsed.optionTypes = parsed.optionTypes.split(',').filter(Boolean)
      }
      if (parsed.qualityGrades && typeof parsed.qualityGrades === 'string') {
        parsed.qualityGrades = parsed.qualityGrades.split(',').filter(Boolean)
      }
      const result = { ...defaultFilters, ...parsed }
      console.log('[TradeFilters] Final loaded filters - startDate:', result.startDate, 'endDate:', result.endDate, 'savedPeriod:', savedPeriod)
      console.log('[TradeFilters] Full result object:', JSON.stringify(result, null, 2))
      return result
    }
  } catch (e) {
    console.warn('Failed to load saved filters:', e)
  }
  return { ...defaultFilters }
}

const filters = ref(loadInitialFilters())
let beforeEdit = null
watch(() => props.dialogOpen, open => {
  if (open) {
    beforeEdit = { period: selectedPeriod.value, filters: JSON.parse(JSON.stringify(filters.value)) }
  } else if (beforeEdit) {
    selectedPeriod.value = beforeEdit.period
    filters.value = beforeEdit.filters
    beforeEdit = null
  }
})

// Helper methods for multi-select dropdowns
function getSelectedStrategyText() {
  if (!filters.value.strategies || filters.value.strategies.length === 0) {
    return loadingStrategies.value ? 'Loading strategies...' : 'All Strategies'
  }
  if (filters.value.strategies.length === 1) {
    const selectedValue = filters.value.strategies[0]
    const strategy = strategyOptions.value.find(s => s.value === selectedValue)
    return strategy ? strategy.label : selectedValue
  }
  return `${filters.value.strategies.length} strategies selected`
}

function getSelectedSectorText() {
  if (!filters.value.sectors || filters.value.sectors.length === 0) return loadingSectors.value ? 'Loading sectors...' : 'All Sectors'
  if (filters.value.sectors.length === 1) return filters.value.sectors[0]
  return `${filters.value.sectors.length} sectors selected`
}

function toggleAllStrategies(event) {
  if (event.target.checked) {
    filters.value.strategies = []
  }
}

function getSelectedSetupText() {
  if (!filters.value.setups || filters.value.setups.length === 0) return 'All Setups'
  if (filters.value.setups.length === 1) return filters.value.setups[0]
  return `${filters.value.setups.length} setups selected`
}

function toggleAllSetups(event) {
  if (event.target.checked) {
    filters.value.setups = []
  }
}

function openSetupManager() {
  showSetupDropdown.value = false
  showSetupManager.value = true
}

async function fetchAvailableSetups() {
  try {
    const response = await api.get('/trades/setups')
    setupUsage.value = response.data?.usage || []
  } catch (error) {
    console.warn('Failed to fetch available setups:', error)
  }
}

function toggleAllSectors(event) {
  if (event.target.checked) {
    filters.value.sectors = []
  }
}

function getSelectedBrokerText() {
  if (!filters.value.brokers || filters.value.brokers.length === 0) return loadingBrokers.value ? 'Loading brokers...' : 'All Brokers'
  if (filters.value.brokers.length === 1) return filters.value.brokers[0]
  return `${filters.value.brokers.length} brokers selected`
}

function toggleAllBrokers(event) {
  if (event.target.checked) {
    filters.value.brokers = []
  }
}

function getSelectedDayOfWeekText() {
  if (!filters.value.daysOfWeek || filters.value.daysOfWeek.length === 0) return 'All Days'
  if (filters.value.daysOfWeek.length === 1) {
    const day = dayOfWeekOptions.find(d => d.value === filters.value.daysOfWeek[0])
    return day ? day.label : 'All Days'
  }
  return `${filters.value.daysOfWeek.length} days selected`
}

function toggleAllDaysOfWeek(event) {
  if (event.target.checked) {
    filters.value.daysOfWeek = []
  }
}

function getSelectedInstrumentTypeText() {
  if (!filters.value.instrumentTypes || filters.value.instrumentTypes.length === 0) return 'All Types'
  if (filters.value.instrumentTypes.length === 1) {
    const type = instrumentTypeOptions.find(t => t.value === filters.value.instrumentTypes[0])
    return type ? type.label : 'All Types'
  }
  return `${filters.value.instrumentTypes.length} types selected`
}

function toggleAllInstrumentTypes(event) {
  if (event.target.checked) {
    filters.value.instrumentTypes = []
    // Also clear option types when clearing instrument types
    filters.value.optionTypes = []
  }
}

function getSelectedOptionTypeText() {
  if (!filters.value.optionTypes || filters.value.optionTypes.length === 0) return 'All Option Types'
  if (filters.value.optionTypes.length === 1) {
    const type = optionTypeOptions.find(t => t.value === filters.value.optionTypes[0])
    return type ? type.label : 'All Option Types'
  }
  return `${filters.value.optionTypes.length} types selected`
}

function toggleAllOptionTypes(event) {
  if (event.target.checked) {
    filters.value.optionTypes = []
  }
}

function getSelectedQualityGradeText() {
  if (!filters.value.qualityGrades || filters.value.qualityGrades.length === 0) return 'All Grades'
  if (filters.value.qualityGrades.length === 1) return `Grade ${filters.value.qualityGrades[0]}`
  return `${filters.value.qualityGrades.length} grades selected`
}

function toggleAllQualityGrades(event) {
  if (event.target.checked) {
    filters.value.qualityGrades = []
  }
}

// Helper methods for single-select dropdowns
function getSelectedTimePeriodText() {
  const option = timePeriodOptions.find(o => o.value === selectedPeriod.value)
  return option ? option.label : 'All Time'
}

function selectTimePeriod(value) {
  selectedPeriod.value = value
  showTimePeriodDropdown.value = false
  applyPeriodPreset()
}

function getSelectedStatusText() {
  const option = statusOptions.find(o => o.value === filters.value.status)
  return option ? option.label : 'All Trades'
}

function selectStatus(value) {
  filters.value.status = value
  showStatusDropdown.value = false
}

function getSelectedSideText() {
  const option = sideOptions.find(o => o.value === filters.value.side)
  return option ? option.label : 'All'
}

function selectSide(value) {
  filters.value.side = value
  showSideDropdown.value = false
}

function getSelectedHoldTimeText() {
  const option = holdTimeOptions.find(o => o.value === filters.value.holdTime)
  return option ? option.label : 'All'
}

function selectHoldTime(value) {
  filters.value.holdTime = value
  showHoldTimeDropdown.value = false
}

function getSelectedNewsText() {
  const option = newsOptions.find(o => o.value === filters.value.hasNews)
  return option ? option.label : 'All Trades'
}

function selectNews(value) {
  filters.value.hasNews = value
  showNewsDropdown.value = false
}

function getSelectedPlaybookReviewText() {
  const option = playbookReviewOptions.find(o => o.value === filters.value.playbook_review)
  return option ? option.label : 'All Trades'
}

function selectPlaybookReview(value) {
  filters.value.playbook_review = value
  showPlaybookReviewDropdown.value = false
}

function getSelectedPnlTypeText() {
  const option = pnlTypeOptions.find(o => o.value === filters.value.pnlType)
  return option ? option.label : 'All'
}

function selectPnlType(value) {
  filters.value.pnlType = value
  showPnlTypeDropdown.value = false
}

// Count active filters
const activeFiltersCount = computed(() => {
  let count = 0
  if (filters.value.symbol) count++
  // Only count date filters if using custom range (period presets are not "filters")
  if (selectedPeriod.value === 'custom') {
    if (filters.value.startDate) count++
    if (filters.value.endDate) count++
  }
  if (filters.value.strategies && filters.value.strategies.length > 0) count++
  if (filters.value.setups && filters.value.setups.length > 0) count++
  if (filters.value.side) count++
  if (filters.value.status) count++
  if (filters.value.instrumentTypes && filters.value.instrumentTypes.length > 0) count++
  if (filters.value.tags && filters.value.tags.length > 0) count++
  if (filters.value.sectors && filters.value.sectors.length > 0) count++
  if (filters.value.hasNews) count++
  if (filters.value.minPrice !== null) count++
  if (filters.value.maxPrice !== null) count++
  if (filters.value.minQuantity !== null) count++
  if (filters.value.maxQuantity !== null) count++
  if (filters.value.minPnl !== null) count++
  if (filters.value.maxPnl !== null) count++
  if (filters.value.pnlType) count++
  if (filters.value.holdTime) count++
  if (filters.value.brokers && filters.value.brokers.length > 0) count++
  if (filters.value.importId) count++
  if (filters.value.needs_review) count++
  if (filters.value.daysOfWeek && filters.value.daysOfWeek.length > 0) count++
  if (filters.value.market_sessions && filters.value.market_sessions.length > 0) count++
  if (filters.value.optionTypes && filters.value.optionTypes.length > 0) count++
  if (filters.value.qualityGrades && filters.value.qualityGrades.length > 0) count++
  if (filters.value.playbook_review) count++
  return count
})

// Count active advanced filters only
const activeAdvancedCount = computed(() => {
  let count = 0
  if (filters.value.sectors && filters.value.sectors.length > 0) count++
  if (filters.value.hasNews) count++
  if (filters.value.minPrice !== null) count++
  if (filters.value.maxPrice !== null) count++
  if (filters.value.minQuantity !== null) count++
  if (filters.value.maxQuantity !== null) count++
  if (filters.value.brokers && filters.value.brokers.length > 0) count++
  if (filters.value.minPnl !== null) count++
  if (filters.value.maxPnl !== null) count++
  if (filters.value.pnlType) count++
  if (filters.value.holdTime) count++
  if (filters.value.daysOfWeek && filters.value.daysOfWeek.length > 0) count++
  if (filters.value.market_sessions && filters.value.market_sessions.length > 0) count++
  if (filters.value.optionTypes && filters.value.optionTypes.length > 0) count++
  if (filters.value.qualityGrades && filters.value.qualityGrades.length > 0) count++
  if (filters.value.playbook_review) count++
  return count
})

function applyFilters() {
  if (selectedPeriod.value !== 'custom') applyPeriodPreset()
  savePeriod()
  beforeEdit = null
  console.log('[TradeFilters] applyFilters called')
  filters.value.accounts = selectedAccount.value || ''
  console.log('[TradeFilters] Current filters.value:', JSON.stringify(filters.value))
  console.log('[TradeFilters] Current selectedPeriod:', selectedPeriod.value)

  // Clean up the filters before sending
  const cleanFilters = {}
  if (['this_month', 'last_month'].includes(selectedPeriod.value)) cleanFilters.date_preset = selectedPeriod.value

  // Basic filters
  if (filters.value.symbol) cleanFilters.symbol = filters.value.symbol
  if (filters.value.symbolExact) cleanFilters.symbolExact = 'true'
  if (filters.value.startDate) cleanFilters.startDate = filters.value.startDate
  if (filters.value.endDate) cleanFilters.endDate = filters.value.endDate
  
  // Handle multi-select strategies - convert to comma-separated or use first one for backward compatibility
  if (filters.value.strategies.length > 0) {
    cleanFilters.strategies = filters.value.strategies.join(',')
  }

  // Handle multi-select setups - convert to comma-separated
  if (filters.value.setups && filters.value.setups.length > 0) {
    cleanFilters.setups = filters.value.setups.join(',')
  }

  // Handle multi-select sectors - convert to comma-separated or use first one for backward compatibility
  if (filters.value.sectors.length > 0) {
    cleanFilters.sectors = filters.value.sectors.join(',')
  }

  // Handle multi-select tags - convert to comma-separated
  if (filters.value.tags && filters.value.tags.length > 0) {
    cleanFilters.tags = filters.value.tags.join(',')
  }

  if (filters.value.hasNews) cleanFilters.hasNews = filters.value.hasNews

// Advanced filters
  if (filters.value.side) cleanFilters.side = filters.value.side
  if (filters.value.minPrice !== null && filters.value.minPrice !== '') cleanFilters.minPrice = filters.value.minPrice
  if (filters.value.maxPrice !== null && filters.value.maxPrice !== '') cleanFilters.maxPrice = filters.value.maxPrice
  if (filters.value.minQuantity !== null && filters.value.minQuantity !== '') cleanFilters.minQuantity = filters.value.minQuantity
  if (filters.value.maxQuantity !== null && filters.value.maxQuantity !== '') cleanFilters.maxQuantity = filters.value.maxQuantity
  if (filters.value.status) cleanFilters.status = filters.value.status
  if (filters.value.minPnl !== null && filters.value.minPnl !== '') cleanFilters.minPnl = filters.value.minPnl
  if (filters.value.maxPnl !== null && filters.value.maxPnl !== '') cleanFilters.maxPnl = filters.value.maxPnl
  if (filters.value.pnlType) cleanFilters.pnlType = filters.value.pnlType
  if (filters.value.holdTime) cleanFilters.holdTime = filters.value.holdTime
  if (filters.value.importId) cleanFilters.importId = filters.value.importId
  if (filters.value.needs_review) cleanFilters.needs_review = filters.value.needs_review
  
  // Handle multi-select brokers - convert to comma-separated
  if (filters.value.brokers.length > 0) {
    cleanFilters.brokers = filters.value.brokers.join(',')
  }

  // Use global account filter (from navbar GlobalAccountSelector)
  if (selectedAccount.value) {
    cleanFilters.accounts = selectedAccount.value
  }

  // Handle multi-select days of week - convert to comma-separated
  if (filters.value.daysOfWeek.length > 0) {
    cleanFilters.daysOfWeek = filters.value.daysOfWeek.join(',')
  }

  if (filters.value.market_sessions.length > 0) {
    cleanFilters.market_sessions = filters.value.market_sessions.join(',')
  }

  // Handle multi-select instrument types - convert to comma-separated
  if (filters.value.instrumentTypes.length > 0) {
    cleanFilters.instrumentTypes = filters.value.instrumentTypes.join(',')
  }

  // Handle multi-select option types - convert to comma-separated
  if (filters.value.optionTypes.length > 0) {
    cleanFilters.optionTypes = filters.value.optionTypes.join(',')
  }

  // Handle multi-select quality grades - convert to comma-separated
  if (filters.value.qualityGrades.length > 0) {
    cleanFilters.qualityGrades = filters.value.qualityGrades.join(',')
  }

  if (filters.value.playbook_review) cleanFilters.playbook_review = filters.value.playbook_review

  // Save only non-empty filters to localStorage for persistence
  try {
    // Create a clean object with only non-empty values to save
    const filtersToSave = {}
    Object.keys(filters.value).forEach(key => {
      if (key === 'accounts' || key === 'date_preset') return
      if (key === 'importId' || key === 'needs_review') return
      const value = filters.value[key]
      // Only save non-empty values
      if (value !== '' && value !== null && value !== undefined) {
        // For arrays, only save if not empty
        if (Array.isArray(value)) {
          if (value.length > 0) {
            filtersToSave[key] = value
          }
        } else {
          filtersToSave[key] = value
        }
      }
    })

    if (cleanFilters.date_preset) filtersToSave.date_preset = cleanFilters.date_preset

    console.log('[TradeFilters] Saving to localStorage - startDate:', filtersToSave.startDate, 'endDate:', filtersToSave.endDate)
    console.log('[TradeFilters] Full filtersToSave:', JSON.stringify(filtersToSave))
    console.log('[TradeFilters] Current filters.value.startDate:', filters.value.startDate, 'endDate:', filters.value.endDate)
    localStorage.setItem('tradeFilters', JSON.stringify(filtersToSave))
    uiPreferencesStore.notifyChanged('tradeFilters', filtersToSave)
  } catch (e) {
    console.error('[TradeFilters] localStorage save failed:', e)
  }

  // Advanced-panel filters are Pro-only (ignored server-side for free users);
  // don't send them once we know the user is on the free tier.
  if (showProLock.value) {
    for (const key of Object.keys(cleanFilters)) {
      if (isProTradeFilterKey(key)) delete cleanFilters[key]
    }
  }

  console.log('[TradeFilters] Emitting cleanFilters:', cleanFilters)
  emit('filter', cleanFilters)
}

function resetFilters() {
  emit('reset')
  // Reset to defaults
  filters.value = { ...defaultFilters }

  // Reset period selector to All Time so all trades are visible
  selectedPeriod.value = 'all'
  applyPeriodPreset()

  // Clear localStorage
  try {
    localStorage.removeItem('tradeFilters')
    localStorage.removeItem('tradeFiltersPeriod')
    uiPreferencesStore.notifyChanged('tradeFilters', null)
    uiPreferencesStore.notifyChanged('tradeFiltersPeriod', null)
  } catch (e) {
    // localStorage clear failed
  }

  // Apply today filter
  applyFilters()
}

async function clearImportFilter() {
  filters.value.importId = ''
  filters.value.needs_review = ''

  if (route.query.importId || route.query.needs_review) {
    const nextQuery = { ...route.query }
    delete nextQuery.importId
    delete nextQuery.needs_review
    await router.replace({ query: nextQuery })
  }

  applyFilters()
}

async function fetchAvailableSectors() {
  // /analytics/sectors/available is Pro-only and only feeds the advanced panel
  if (!isProUser.value) return
  try {
    loadingSectors.value = true
    const response = await api.get('/analytics/sectors/available')
    availableSectors.value = response.data.sectors || []
  } catch (error) {
    console.warn('Failed to fetch available sectors:', error)
    availableSectors.value = []
  } finally {
    loadingSectors.value = false
  }
}

async function fetchAvailableBrokers() {
  try {
    loadingBrokers.value = true
    const response = await api.get('/analytics/brokers/available')
    availableBrokers.value = response.data.brokers || []
  } catch (error) {
    console.warn('Failed to fetch available brokers:', error)
    availableBrokers.value = []
  } finally {
    loadingBrokers.value = false
  }
}

function openStrategyManager() {
  showStrategyDropdown.value = false
  showStrategyManager.value = true
}

function mergeStrategyOptions(strategies = []) {
  const merged = new Map(defaultStrategyOptions.map((option) => [option.value, option]))

  strategyOptions.value.forEach((option) => {
    merged.set(option.value, option)
  })

  strategies
    .filter((strategy) => typeof strategy === 'string' && strategy.trim() !== '')
    .forEach((strategy) => {
      if (!merged.has(strategy)) {
        merged.set(strategy, { value: strategy, label: strategy })
      }
    })

  const frequencyNames = [
    ...strategyUsage.value.map((u) => u.name),
    ...strategies,
    ...defaultStrategyOptions.map((o) => o.value)
  ]
  const uniqueNames = [...new Set(frequencyNames.filter(Boolean))]
  const orderedValues = orderStrategyNames(uniqueNames)
  strategyOptions.value = orderedValues
    .map((value) => merged.get(value))
    .filter(Boolean)
}

async function fetchAvailableStrategies() {
  try {
    loadingStrategies.value = true
    const response = await api.get('/trades/strategies')
    mergeStrategyOptions(response.data?.strategies || [])
    strategyUsage.value = response.data?.usage || []
  } catch (error) {
    console.warn('Failed to fetch available strategies:', error)
  } finally {
    loadingStrategies.value = false
  }
}

// Convert minHoldTime/maxHoldTime to holdTime range option
const convertHoldTimeRange = (minMinutes, maxMinutes) => {
  // Handle specific strategy ranges first (more inclusive approach)
  if (maxMinutes <= 15) return '5-15 min' // Scalper: trades under 15 minutes
  if (maxMinutes <= 240) return '2-4 hours' // Momentum: up to 4 hours (more inclusive)
  if (maxMinutes <= 480) return '4-24 hours' // Mean reversion: up to 8 hours (more inclusive) 
  if (minMinutes >= 1440) return '1-7 days' // Swing: over 1 day
  
  // Fallback to exact mapping for edge cases
  if (maxMinutes < 1) return '< 1 min'
  if (maxMinutes <= 5) return '1-5 min'
  if (maxMinutes <= 30) return '15-30 min'
  if (maxMinutes <= 60) return '30-60 min'
  if (maxMinutes <= 120) return '1-2 hours'
  if (maxMinutes <= 1440) return '4-24 hours'
  if (maxMinutes <= 10080) return '1-7 days'
  if (maxMinutes <= 40320) return '1-4 weeks'
  
  return '1+ months' // Default for very long trades
}

// Close dropdowns when clicking outside
function handleClickOutside(event) {
  // Use refs instead of querySelector for better performance and reliability
  const target = event.target
  
  // Check if click is outside strategy dropdown
  if (showStrategyDropdown.value) {
    const strategyDropdown = target.closest('[data-dropdown="strategy"]')
    if (!strategyDropdown) {
      showStrategyDropdown.value = false
    }
  }

  // Check if click is outside setup dropdown
  if (showSetupDropdown.value) {
    const setupDropdown = target.closest('[data-dropdown="setup"]')
    if (!setupDropdown) {
      showSetupDropdown.value = false
    }
  }

  // Check if click is outside sector dropdown  
  if (showSectorDropdown.value) {
    const sectorDropdown = target.closest('[data-dropdown="sector"]')
    if (!sectorDropdown) {
      showSectorDropdown.value = false
    }
  }
  
  // Check if click is outside day of week dropdown
  if (showDayOfWeekDropdown.value) {
    const dayOfWeekDropdown = target.closest('[data-dropdown="dayOfWeek"]')
    if (!dayOfWeekDropdown) {
      showDayOfWeekDropdown.value = false
    }
  }
  
  // Check if click is outside broker dropdown
  if (showBrokerDropdown.value) {
    const brokerDropdown = target.closest('[data-dropdown="broker"]')
    if (!brokerDropdown) {
      showBrokerDropdown.value = false
    }
  }

  // Check if click is outside instrument type dropdown
  if (showInstrumentTypeDropdown.value) {
    const instrumentTypeDropdown = target.closest('[data-dropdown="instrumentType"]')
    if (!instrumentTypeDropdown) {
      showInstrumentTypeDropdown.value = false
    }
  }

  // Check if click is outside option type dropdown
  if (showOptionTypeDropdown.value) {
    const optionTypeDropdown = target.closest('[data-dropdown="optionType"]')
    if (!optionTypeDropdown) {
      showOptionTypeDropdown.value = false
    }
  }

  // Check if click is outside quality grade dropdown
  if (showQualityGradeDropdown.value) {
    const qualityGradeDropdown = target.closest('[data-dropdown="qualityGrade"]')
    if (!qualityGradeDropdown) {
      showQualityGradeDropdown.value = false
    }
  }

  // Check if click is outside time period dropdown
  if (showTimePeriodDropdown.value) {
    if (!target.closest('[data-dropdown="timePeriod"]')) {
      showTimePeriodDropdown.value = false
    }
  }

  // Check if click is outside status dropdown
  if (showStatusDropdown.value) {
    if (!target.closest('[data-dropdown="status"]')) {
      showStatusDropdown.value = false
    }
  }

  // Check if click is outside side dropdown
  if (showSideDropdown.value) {
    if (!target.closest('[data-dropdown="side"]')) {
      showSideDropdown.value = false
    }
  }

  // Check if click is outside hold time dropdown
  if (showHoldTimeDropdown.value) {
    if (!target.closest('[data-dropdown="holdTime"]')) {
      showHoldTimeDropdown.value = false
    }
  }

  // Check if click is outside news dropdown
  if (showNewsDropdown.value) {
    if (!target.closest('[data-dropdown="news"]')) {
      showNewsDropdown.value = false
    }
  }

  // Check if click is outside P&L type dropdown
  if (showPnlTypeDropdown.value) {
    if (!target.closest('[data-dropdown="pnlType"]')) {
      showPnlTypeDropdown.value = false
    }
  }

  if (showPlaybookReviewDropdown.value) {
    if (!target.closest('[data-dropdown="playbookReview"]')) {
      showPlaybookReviewDropdown.value = false
    }
  }
}

// Watch for global account filter changes and re-apply filters
// Tier can resolve after mount; load the Pro-only sector list once it does.
watch(isProUser, (is_pro) => {
  if (is_pro && availableSectors.value.length === 0) fetchAvailableSectors()
})

watch(selectedAccount, () => {
  console.log('[TradeFilters] Global account filter changed to:', selectedAccount.value || 'All Accounts')
  filters.value.accounts = selectedAccount.value || ''
  applyFilters()
})

let clickOutsideTimer
onMounted(() => {
  // Avoid handling the click that opened the filters.
  clickOutsideTimer = setTimeout(() => {
    document.addEventListener('click', handleClickOutside)
  }, 100)

  // Fetch available dropdown options
  refreshHiddenItems()
  refreshStrategyOrder()
  refreshSetupOrder()
  fetchAvailableStrategies()
  fetchAvailableSetups()
  fetchAvailableSectors()
  fetchAvailableBrokers()

  // Debug: Check what we have after initialization
  console.log('[TradeFilters] onMounted - selectedPeriod:', selectedPeriod.value)
  console.log('[TradeFilters] onMounted - filters.value.startDate:', filters.value.startDate)
  console.log('[TradeFilters] onMounted - filters.value.endDate:', filters.value.endDate)
  console.log('[TradeFilters] onMounted - full filters.value:', JSON.stringify(filters.value))
  
  // CRITICAL FIX: If period is 'custom' but dates are missing, restore them from localStorage
  if (selectedPeriod.value === 'custom' && (!filters.value.startDate || !filters.value.endDate)) {
    console.log('[TradeFilters] Period is custom but dates missing - attempting to restore')
    try {
      const savedFilters = localStorage.getItem('tradeFilters')
      if (savedFilters) {
        const parsed = JSON.parse(savedFilters)
        if (parsed.startDate) {
          filters.value.startDate = parsed.startDate
          console.log('[TradeFilters] Restored startDate from localStorage:', parsed.startDate)
        }
        if (parsed.endDate) {
          filters.value.endDate = parsed.endDate
          console.log('[TradeFilters] Restored endDate from localStorage:', parsed.endDate)
        }
      }
    } catch (e) {
      console.error('[TradeFilters] Failed to restore dates on mount:', e)
    }
  }

  // Restore relative presets using current local calendar dates.
  if (selectedPeriod.value !== 'custom') {
    applyPeriodPreset()
  }

  // Filters and period are already loaded from localStorage during initialization
  // Now we just need to handle query params and store overrides
  let shouldApply = false

  // Check if we have saved filters or custom dates (already loaded at init)
  const hasFilters = Object.keys(filters.value).some(key => {
    const value = filters.value[key]
    if (Array.isArray(value)) return value.length > 0
    return value !== '' && value !== null && value !== undefined
  })
  if (hasFilters) {
    shouldApply = true
  }

  // Override with store filters if they exist — but skip when the URL is
  // authoritative, otherwise stale store filters (e.g. status:open carried
  // over from a previous /trades visit) would re-merge in.
  if (tradesStore.filters && !urlHasFilterParams()) {
    const storeFilters = { ...tradesStore.filters }
    // Convert comma-separated strings back to arrays for multi-select fields
    if (storeFilters.strategies && typeof storeFilters.strategies === 'string') {
      storeFilters.strategies = storeFilters.strategies.split(',').filter(Boolean)
    }
    if (storeFilters.setups && typeof storeFilters.setups === 'string') {
      storeFilters.setups = storeFilters.setups.split(',').filter(Boolean)
    }
    if (storeFilters.sectors && typeof storeFilters.sectors === 'string') {
      storeFilters.sectors = storeFilters.sectors.split(',').filter(Boolean)
    }
    if (storeFilters.tags && typeof storeFilters.tags === 'string') {
      storeFilters.tags = storeFilters.tags.split(',').filter(Boolean)
    }
    if (storeFilters.brokers && typeof storeFilters.brokers === 'string') {
      storeFilters.brokers = storeFilters.brokers.split(',').filter(Boolean)
    }
    if (storeFilters.daysOfWeek && typeof storeFilters.daysOfWeek === 'string') {
      storeFilters.daysOfWeek = storeFilters.daysOfWeek.split(',').filter(Boolean)
    }
    if (storeFilters.market_sessions && typeof storeFilters.market_sessions === 'string') {
      storeFilters.market_sessions = storeFilters.market_sessions.split(',').filter(Boolean)
    }
    if (storeFilters.instrumentTypes && typeof storeFilters.instrumentTypes === 'string') {
      storeFilters.instrumentTypes = storeFilters.instrumentTypes.split(',').filter(Boolean)
    }
    if (storeFilters.optionTypes && typeof storeFilters.optionTypes === 'string') {
      storeFilters.optionTypes = storeFilters.optionTypes.split(',').filter(Boolean)
    }
    if (storeFilters.qualityGrades && typeof storeFilters.qualityGrades === 'string') {
      storeFilters.qualityGrades = storeFilters.qualityGrades.split(',').filter(Boolean)
    }

    // IMPORTANT: Preserve dates if period is custom - don't let store filters overwrite them
    const savedStartDate = filters.value.startDate
    const savedEndDate = filters.value.endDate
    filters.value = { ...filters.value, ...storeFilters }
    // Restore dates if period is custom or today - don't let store defaults overwrite them
    if (selectedPeriod.value === 'custom' || selectedPeriod.value === 'today') {
      if (savedStartDate) filters.value.startDate = savedStartDate
      if (savedEndDate) filters.value.endDate = savedEndDate
    }
  }

  // Then set only the filters from query parameters
  if (route.query.symbol) {
    filters.value.symbol = route.query.symbol
    shouldApply = true
  }
  
  if (route.query.sector) {
    filters.value.sector = route.query.sector
    shouldApply = true
  }
  
  if (route.query.status) {
    filters.value.status = route.query.status
    shouldApply = true
  }
  
  // Only override dates from query params if they exist AND period is custom
  // Otherwise, preserve loaded dates when period is custom
  if (route.query.startDate) {
    filters.value.startDate = route.query.startDate
    shouldApply = true
  } else if (selectedPeriod.value === 'custom' && filters.value.startDate) {
    // Preserve loaded startDate when period is custom and no query param
    console.log('[TradeFilters] Preserving loaded startDate:', filters.value.startDate)
  }
  
  if (route.query.endDate) {
    filters.value.endDate = route.query.endDate
    shouldApply = true
  } else if (selectedPeriod.value === 'custom' && filters.value.endDate) {
    // Preserve loaded endDate when period is custom and no query param
    console.log('[TradeFilters] Preserving loaded endDate:', filters.value.endDate)
  }
  
  if (route.query.pnlType) {
    filters.value.pnlType = route.query.pnlType
    shouldApply = true
  }
  
  if (route.query.minPrice) {
    filters.value.minPrice = parseFloat(route.query.minPrice)
    shouldApply = true
  }
  
  if (route.query.maxPrice) {
    filters.value.maxPrice = parseFloat(route.query.maxPrice)
    shouldApply = true
  }
  
  if (route.query.minQuantity) {
    filters.value.minQuantity = parseInt(route.query.minQuantity)
    shouldApply = true
  }
  
  if (route.query.maxQuantity) {
    filters.value.maxQuantity = parseInt(route.query.maxQuantity)
    shouldApply = true
  }
  
  if (route.query.holdTime) {
    filters.value.holdTime = route.query.holdTime
    shouldApply = true
  }
  
  if (route.query.broker) {
    filters.value.broker = route.query.broker
    // Also populate the brokers array for consistency
    filters.value.brokers = [route.query.broker]
    shouldApply = true
  }
  
  // Handle multi-select brokers from query parameters
  if (route.query.brokers) {
    filters.value.brokers = route.query.brokers.split(',')
    shouldApply = true
  }
  
  // Handle strategy from query parameters 
  if (route.query.strategy) {
    filters.value.strategy = route.query.strategy
    // Also populate the strategies array for consistency
    filters.value.strategies = [route.query.strategy]
    shouldApply = true
  }
  
  // Handle multi-select strategies from query parameters
  if (route.query.strategies) {
    filters.value.strategies = route.query.strategies.split(',')
    shouldApply = true
  }

  // Handle multi-select setups from query parameters
  if (route.query.setups) {
    filters.value.setups = route.query.setups.split(',')
    shouldApply = true
  }

  // Ensure selected strategies are always visible in the dropdown
  mergeStrategyOptions(filters.value.strategies || [])
  
  // Handle multi-select sectors from query parameters
  if (route.query.sectors) {
    filters.value.sectors = route.query.sectors.split(',')
    shouldApply = true
  }
  
  // Convert minHoldTime/maxHoldTime to holdTime range
  if (route.query.minHoldTime || route.query.maxHoldTime) {
    const minTime = parseInt(route.query.minHoldTime) || 0
    const maxTime = parseInt(route.query.maxHoldTime) || Infinity
    const holdTimeRange = convertHoldTimeRange(minTime, maxTime)
    
    if (holdTimeRange) {
      filters.value.holdTime = holdTimeRange
      shouldApply = true
    }
  }
  
  // Handle multi-select days of week from query parameters
  if (route.query.daysOfWeek) {
    filters.value.daysOfWeek = route.query.daysOfWeek.split(',').map(d => parseInt(d))
    shouldApply = true
  }

  if (route.query.market_sessions) {
    filters.value.market_sessions = route.query.market_sessions.split(',').filter(Boolean)
    shouldApply = true
  }

  // Handle instrument types from query parameters
  if (route.query.instrumentTypes) {
    filters.value.instrumentTypes = route.query.instrumentTypes.split(',')
    shouldApply = true
  }

  // Handle option types from query parameters
  if (route.query.optionTypes) {
    filters.value.optionTypes = route.query.optionTypes.split(',')
    shouldApply = true
  }

  // Handle quality grades from query parameters
  if (route.query.qualityGrades) {
    filters.value.qualityGrades = route.query.qualityGrades.split(',')
    shouldApply = true
  }

  if (route.query.playbook_review) {
    filters.value.playbook_review = String(route.query.playbook_review)
    shouldApply = true
  }

  if (route.query.importId) {
    filters.value.importId = route.query.importId
    shouldApply = true
  }

  if (route.query.needs_review === 'true') {
    filters.value.needs_review = 'true'
    shouldApply = true
  }

  // Auto-expand advanced filters if any advanced filter is set
  if (route.query.minPrice || route.query.maxPrice || route.query.minQuantity || route.query.maxQuantity || route.query.holdTime || route.query.broker || route.query.minHoldTime || route.query.maxHoldTime || route.query.daysOfWeek || route.query.market_sessions || route.query.instrumentTypes || route.query.optionTypes || route.query.qualityGrades || route.query.playbook_review) {
    showAdvanced.value = true
  }
  
  // Auto-apply the filter when coming from dashboard/other pages. Skipped
  // when the parent opts out (e.g. dashboard modal — see prop comment).
  if (shouldApply && props.autoApplyOnMount) {
    applyFilters()
  }
})


onUnmounted(() => {
  clearTimeout(clickOutsideTimer)
  document.removeEventListener('click', handleClickOutside)
})
</script>
