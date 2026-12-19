<template>
  <div class="w-full content-wrapper py-8">
    <div class="mb-8">
      <h1 class="heading-page">
        {{ isEdit ? 'Edit Trade' : 'Add New Trade' }}
      </h1>
      <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
        {{ isEdit ? 'Update your trade details' : 'Enter the details of your trade' }}
      </p>
    </div>

    <!-- Behavioral Alert -->
    <div v-if="behavioralAlert" class="mb-6 card border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/10">
      <div class="card-body">
        <div class="flex items-start">
          <div class="flex-shrink-0">
            <svg class="h-6 w-6 text-red-600 dark:text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z" />
            </svg>
          </div>
          <div class="ml-3 flex-1">
            <h3 class="heading-card text-red-800 dark:text-red-400">Revenge trade</h3>
            <p class="text-red-700 dark:text-red-300 mt-1">{{ behavioralAlert.message }}</p>
            <div v-if="behavioralAlert.recommendation" class="mt-2">
              <p class="text-sm text-red-600 dark:text-red-400">
                <strong>Recommendation:</strong> {{ behavioralAlert.recommendation }}
              </p>
            </div>
            <div v-if="behavioralAlert.coolingPeriod" class="mt-3">
              <div class="flex items-center space-x-2">
                <button
                  @click="takeCoolingPeriod"
                  class="px-3 py-1 text-sm bg-red-200 text-red-800 rounded hover:bg-red-300 dark:bg-red-900/30 dark:text-red-300 dark:hover:bg-red-900/50"
                >
                  Take {{ behavioralAlert.coolingPeriod }} minute break
                </button>
                <button
                  @click="acknowledgeBehavioralAlert"
                  class="btn-secondary btn-sm"
                >
                  Continue anyway
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Trade Blocking Warning -->
    <div v-if="tradeBlocked" class="mb-6 card border-red-300 dark:border-red-700 bg-red-100 dark:bg-red-900/20">
      <div class="card-body text-center">
        <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-red-100 dark:bg-red-900/20 mb-4">
          <svg class="h-6 w-6 text-red-600 dark:text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728L5.636 5.636m12.728 12.728L18.364 5.636M5.636 18.364l12.728-12.728" />
          </svg>
        </div>
        <h3 class="heading-card text-red-800 dark:text-red-400 mb-2">Trading Temporarily Blocked</h3>
        <p class="text-red-700 dark:text-red-300 mb-4">
          Based on your recent trading patterns, we recommend taking a break to avoid emotional decision-making.
        </p>
        <p class="text-sm text-red-600 dark:text-red-400">
          Recommended cooling period: {{ tradeBlockingInfo.recommendedCoolingPeriod }} minutes
        </p>
      </div>
    </div>

    <form @submit.prevent="handleSubmit" class="card">
      <div class="card-body space-y-6">
        <!-- Trade Info Section -->
        <div class="border-b border-gray-200 dark:border-gray-700 pb-6">
          <h2 class="heading-card mb-4">Trade Information</h2>

          <div class="grid grid-cols-1 gap-6 sm:grid-cols-4">
            <div>
              <label for="symbol" class="label">Symbol *</label>
              <SymbolAutocomplete
                id="symbol"
                v-model="form.symbol"
                :required="true"
                placeholder="AAPL"
              />
            </div>

            <div v-if="!hasGroupedExecutions">
              <label for="side" class="label">Side *</label>
              <BaseSelect
                v-model="form.side"
                placeholder="Select side"
                :options="[{ value: 'long', label: 'Long' }, { value: 'short', label: 'Short' }]"
              />
            </div>

            <div>
              <label for="instrumentType" class="label">Instrument Type *</label>
              <BaseSelect
                v-model="form.instrumentType"
                :options="[{ value: 'stock', label: 'Stock' }, { value: 'option', label: 'Option' }, { value: 'future', label: 'Future' }, { value: 'crypto', label: 'Crypto' }, { value: 'forex', label: 'Forex' }, { value: 'cfd', label: 'CFD / Metal' }]"
              />
            </div>

            <div>
              <label for="originalCurrency" class="label">Currency</label>
              <BaseSelect
                v-model="form.originalCurrency"
                :options="currencyOptions"
              />
            </div>
          </div>

          <div v-if="!hasGroupedExecutions" class="grid grid-cols-1 gap-6 sm:grid-cols-2 mt-6">
            <div class="space-y-4">
              <div>
                <label for="stopLoss" class="label">Stop Loss</label>
                <input
                  id="stopLoss"
                  v-model="form.stopLoss"
                  type="number"
                  step="any"
                  min="0"
                  class="input"
                  placeholder="0"
                />
              </div>
              <!-- Always rendered so typing a stop or target never pushes the
                   form down under the cursor. -->
              <div data-target-hit-first>
                <label for="manualTargetHitFirst" class="label" title="Which level price reached first, used for R-multiple analysis">Target Hit First</label>
                <BaseSelect
                  id="manualTargetHitFirst"
                  v-model="form.manualTargetHitFirst"
                  :disabled="!hasStopLossForTargetHit"
                  :searchable="false"
                  :options="targetHitFirstOptions"
                />
              </div>
            </div>

            <!-- All Take Profit targets in one column using CSS grid for alignment -->
            <div class="space-y-2">
              <!-- TP1 -->
              <div class="grid gap-2 items-end" style="grid-template-columns: 1fr 5rem 1.5rem;">
                <div>
                  <label for="takeProfit" class="label">Take Profit (TP1)</label>
                  <input
                    id="takeProfit"
                    v-model="form.takeProfit"
                    type="number"
                    step="any"
                    min="0"
                    class="input"
                    placeholder="0"
                  />
                </div>
                <div>
                  <label for="takeProfitQty" class="label text-xs">Qty</label>
                  <input
                    id="takeProfitQty"
                    v-model.number="form.takeProfitQty"
                    type="number"
                    step="1"
                    min="1"
                    class="input"
                    placeholder="Qty"
                  />
                </div>
                <div></div>
              </div>

              <!-- TP2+ -->
              <div v-for="(target, tpIndex) in form.takeProfitTargets" :key="tpIndex" class="grid gap-2 items-end" style="grid-template-columns: 1fr 5rem 1.5rem;">
                <div>
                  <label :for="`tp-target-${tpIndex}`" class="label text-xs">TP{{ tpIndex + 2 }}</label>
                  <input
                    :id="`tp-target-${tpIndex}`"
                    v-model.number="form.takeProfitTargets[tpIndex].price"
                    type="number"
                    step="any"
                    min="0"
                    class="input"
                    placeholder="Price"
                  />
                </div>
                <div>
                  <label :for="`tp-shares-${tpIndex}`" class="label text-xs">Shares</label>
                  <input
                    :id="`tp-shares-${tpIndex}`"
                    v-model.number="form.takeProfitTargets[tpIndex].shares"
                    type="number"
                    step="1"
                    min="1"
                    class="input"
                    placeholder="Qty"
                  />
                </div>
                <button
                  type="button"
                  @click="removeTakeProfitTarget(tpIndex)"
                  class="p-1 h-10 flex items-center justify-center text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300"
                  title="Remove target"
                >
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              <button
                type="button"
                @click="addTakeProfitTarget"
                class="btn-link"
              >
                <svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" />
                </svg>
                Add TP Target
              </button>
              <!-- Height reserved so the note never shifts the form while typing. -->
              <p data-tp-qty-warning class="min-h-[1rem] text-xs text-yellow-700 dark:text-yellow-300">
                {{ topLevelTakeProfitWarning }}
              </p>
            </div>
          </div>

          <!-- Grouped trades keep side, stop and targets on each execution;
               which level was hit first stays a trade-level choice. -->
          <div v-if="hasGroupedExecutions" class="grid grid-cols-1 gap-6 sm:grid-cols-2 mt-6">
            <div class="callout-info">
              <p class="text-sm text-primary-800 dark:text-primary-200">
                Side, Stop Loss, and Take Profit are set on each execution below.
              </p>
            </div>
            <div data-target-hit-first>
              <label for="manualTargetHitFirst" class="label" title="Which level price reached first, used for R-multiple analysis">Target Hit First</label>
              <BaseSelect
                id="manualTargetHitFirst"
                v-model="form.manualTargetHitFirst"
                :disabled="!hasStopLossForTargetHit"
                :searchable="false"
                :options="targetHitFirstOptions"
              />
            </div>
          </div>
        </div>

        <!-- Executions Section -->
        <div class="border-b border-gray-200 dark:border-gray-700 pb-6">
          <div class="flex items-center justify-between mb-4">
            <div>
              <h2 class="heading-card">Executions</h2>
              <p class="text-sm text-gray-600 dark:text-gray-400 mt-1">
                Add individual fills or complete trades (grouped)
              </p>
            </div>
            <div class="flex gap-2">
              <button
                type="button"
                @click="addExecution"
                class="btn-primary"
              >
                + Add Fill
              </button>
              <button
                type="button"
                @click="addGroupedExecution"
                class="btn-primary"
              >
                + Add Complete Trade
              </button>
            </div>
          </div>

          <!-- Live P&L Preview: the row is always reserved so the executions
               below never jump while prices are typed. -->
          <div data-pnl-preview class="mb-4 p-4 rounded-lg border"
               :class="!hasPnlPreview
                 ? 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700'
                 : computedPnlPreview.value >= 0
                   ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800'
                   : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'">
            <div class="flex items-center justify-between">
              <div>
                <p class="text-sm font-medium text-gray-700 dark:text-gray-300">Estimated P&L</p>
                <p class="min-h-[1rem] text-xs text-gray-500 dark:text-gray-400">
                  <template v-if="!hasPnlPreview">Shown once side, quantity, entry and exit are set</template>
                  <template v-else-if="computedPnlPreview.instrumentType === 'future'">Point Value: ${{ form.pointValue || 1 }}</template>
                </p>
              </div>
              <div class="text-right">
                <p v-if="hasPnlPreview" class="stat-value" :class="pnlClass(computedPnlPreview.value)">
                  {{ formatSignedCurrency(computedPnlPreview.value, { currency: form.originalCurrency || 'USD' }) }}
                </p>
                <p v-else class="stat-value text-gray-500 dark:text-gray-400" aria-label="Not available yet">—</p>
              </div>
            </div>
          </div>

          <div v-if="form.executions && form.executions.length > 0" class="space-y-4">
            <div
              v-for="(execution, index) in form.executions"
              :key="index"
              class="border border-gray-300 dark:border-gray-600 rounded-lg p-4 bg-gray-50 dark:bg-gray-800"
            >
              <div class="flex items-center justify-between mb-3">
                <h3 class="heading-sub">
                  Execution {{ index + 1 }}
                </h3>
                <button
                  type="button"
                  @click="removeExecution(index)"
                  class="text-sm text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
                >
                  Remove
                </button>
              </div>

              <!-- Check if this is a grouped trade execution (has entryPrice/exitPrice) or individual fill -->
              <div v-if="execution.entryPrice !== undefined || execution.exitPrice !== undefined" class="space-y-4">
                <!-- Grouped trade execution format -->
                <!-- Row 1: Side and Quantity -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label :for="`exec-side-${index}`" class="label">Side *</label>
                    <BaseSelect
                      v-model="execution.side"
                      placeholder="Select"
                      :options="[{ value: 'long', label: 'Long' }, { value: 'short', label: 'Short' }]"
                    />
                  </div>

                  <div>
                    <label :for="`exec-quantity-${index}`" class="label">Quantity *</label>
                    <input
                      :id="`exec-quantity-${index}`"
                      v-model="execution.quantity"
                      type="number"
                      min="0.0001"
                      step="any"
                      required
                      class="input"
                      placeholder="100"
                    />
                  </div>
                </div>

                <!-- Row 2: Entry Price and Exit Price -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label :for="`exec-entry-price-${index}`" class="label">Entry Price *</label>
                    <input
                      :id="`exec-entry-price-${index}`"
                      v-model="execution.entryPrice"
                      type="number"
                      step="any"
                      min="0"
                      required
                      class="input"
                      placeholder="0"
                    />
                  </div>

                  <div>
                    <label :for="`exec-exit-price-${index}`" class="label">Exit Price</label>
                    <input
                      :id="`exec-exit-price-${index}`"
                      v-model="execution.exitPrice"
                      type="number"
                      step="any"
                      min="0"
                      class="input"
                      placeholder="0"
                    />
                  </div>
                </div>

                <!-- Row 3: Entry Time and Exit Time -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label :for="`exec-entry-time-${index}`" class="label">
                      Entry Time * <span class="text-xs font-normal text-gray-500">({{ timezoneLabel }})</span>
                    </label>
                    <input
                      :id="`exec-entry-time-${index}`"
                      v-model="execution.entryTime"
                      type="datetime-local"
                      :step="datetimeInputStep(execution.entryTime)"
                      required
                      class="input"
                    />
                  </div>

                  <div>
                    <label :for="`exec-exit-time-${index}`" class="label">
                      Exit Time <span class="text-xs font-normal text-gray-500">({{ timezoneLabel }})</span>
                    </label>
                    <input
                      :id="`exec-exit-time-${index}`"
                      v-model="execution.exitTime"
                      type="datetime-local"
                      :step="datetimeInputStep(execution.exitTime)"
                      class="input"
                    />
                  </div>
                </div>

                <!-- Row 4: Commission and Fees -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label :for="`exec-commission-${index}`" class="label">Commission</label>
                    <input
                      :id="`exec-commission-${index}`"
                      v-model="execution.commission"
                      type="number"
                      step="any"
                      class="input"
                      placeholder="0"
                    />
                  </div>

                  <div>
                    <label :for="`exec-fees-${index}`" class="label">Fees</label>
                    <input
                      :id="`exec-fees-${index}`"
                      v-model="execution.fees"
                      type="number"
                      step="any"
                      class="input"
                      placeholder="0"
                    />
                  </div>
                </div>

                <!-- Row 5: Stop Loss and Take Profit -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label :for="`exec-stop-loss-${index}`" class="label">Stop Loss</label>
                    <input
                      :id="`exec-stop-loss-${index}`"
                      v-model="execution.stopLoss"
                      type="number"
                      step="any"
                      min="0"
                      class="input"
                      placeholder="0"
                    />
                  </div>

                  <!-- All Take Profit targets using CSS grid for alignment -->
                  <div class="space-y-2">
                    <!-- TP1 -->
                    <div class="grid gap-2 items-end" style="grid-template-columns: 1fr 5rem 1.5rem;">
                      <div>
                        <label :for="`exec-take-profit-${index}`" class="label">Take Profit (TP1)</label>
                        <input
                          :id="`exec-take-profit-${index}`"
                          v-model="execution.takeProfit"
                          type="number"
                          step="any"
                          min="0"
                          class="input"
                          placeholder="0"
                        />
                      </div>
                      <div>
                        <label :for="`exec-take-profit-qty-${index}`" class="label text-xs">Qty</label>
                        <input
                          :id="`exec-take-profit-qty-${index}`"
                          v-model.number="execution.takeProfitQty"
                          type="number"
                          step="1"
                          min="1"
                          class="input"
                          placeholder="Qty"
                        />
                      </div>
                      <div></div>
                    </div>

                    <!-- TP2+ -->
                    <div v-for="(target, tpIndex) in execution.takeProfitTargets" :key="tpIndex" class="grid gap-2 items-end" style="grid-template-columns: 1fr 5rem 1.5rem;">
                      <div>
                        <label :for="`exec-tp-target-${index}-${tpIndex}`" class="label text-xs">TP{{ tpIndex + 2 }}</label>
                        <input
                          :id="`exec-tp-target-${index}-${tpIndex}`"
                          v-model.number="execution.takeProfitTargets[tpIndex].price"
                          type="number"
                          step="any"
                          min="0"
                          class="input"
                          placeholder="Price"
                        />
                      </div>
                      <div>
                        <label :for="`exec-tp-shares-${index}-${tpIndex}`" class="label text-xs">Shares</label>
                        <input
                          :id="`exec-tp-shares-${index}-${tpIndex}`"
                          v-model.number="execution.takeProfitTargets[tpIndex].shares"
                          type="number"
                          step="1"
                          min="1"
                          class="input"
                          placeholder="Qty"
                        />
                      </div>
                      <button
                        type="button"
                        @click="removeExecutionTakeProfitTarget(index, tpIndex)"
                        class="p-1 h-10 flex items-center justify-center text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300"
                        title="Remove target"
                      >
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>

                    <button
                      type="button"
                      @click="addExecutionTakeProfitTarget(index)"
                      class="btn-link"
                    >
                      <svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4" />
                      </svg>
                      Add TP Target
                    </button>
                    <p :data-tp-qty-warning="index" class="min-h-[1rem] text-xs text-yellow-700 dark:text-yellow-300">
                      {{ takeProfitQuantityWarning(execution, execution.quantity) }}
                    </p>
                  </div>
                </div>
              </div>

              <!-- Individual fill format -->
              <div v-else class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label :for="`exec-datetime-${index}`" class="label">
                    Date/Time * <span class="text-xs font-normal text-gray-500">({{ timezoneLabel }})</span>
                  </label>
                  <input
                    :id="`exec-datetime-${index}`"
                    v-model="execution.datetime"
                    type="datetime-local"
                    :step="datetimeInputStep(execution.datetime)"
                    required
                    class="input"
                  />
                </div>

                <div>
                  <label :for="`exec-action-${index}`" class="label">Action *</label>
                  <BaseSelect
                    v-model="execution.action"
                    placeholder="Select"
                    :options="[{ value: 'buy', label: 'Buy' }, { value: 'sell', label: 'Sell' }]"
                  />
                </div>

                <div>
                  <label :for="`exec-quantity-${index}`" class="label">Quantity *</label>
                  <input
                    :id="`exec-quantity-${index}`"
                    v-model="execution.quantity"
                    type="number"
                    min="0.0001"
                    step="any"
                    required
                    class="input"
                    placeholder="100"
                  />
                </div>

                <div>
                  <label :for="`exec-price-${index}`" class="label">Price *</label>
                  <input
                    :id="`exec-price-${index}`"
                    v-model="execution.price"
                    type="number"
                    step="any"
                    min="0"
                    required
                    class="input"
                    placeholder="0"
                  />
                </div>

                <div>
                  <label :for="`exec-commission-${index}`" class="label">Commission</label>
                  <input
                    :id="`exec-commission-${index}`"
                    v-model="execution.commission"
                    type="number"
                    step="any"
                    class="input"
                    placeholder="0"
                  />
                </div>

                <div>
                  <label :for="`exec-fees-${index}`" class="label">Fees</label>
                  <input
                    :id="`exec-fees-${index}`"
                    v-model="execution.fees"
                    type="number"
                    step="any"
                    class="input"
                    placeholder="0"
                  />
                </div>
              </div>
            </div>
          </div>

          <div v-else class="text-center py-8 border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-lg">
            <p class="text-gray-500 dark:text-gray-400 mb-2">No executions added yet</p>
            <p class="text-sm text-gray-500 dark:text-gray-400">Click "+ Add Fill" to add a single fill, or "+ Add Complete Trade" to enter an entry and exit together</p>
          </div>
        </div>

        <!-- Additional Fields Section -->
        <div class="border-b border-gray-200 dark:border-gray-700 pb-6">
          <button
            type="button"
            @click="showAdditionalFields = !showAdditionalFields"
            class="flex items-center justify-between w-full text-left mb-4"
            :aria-expanded="showAdditionalFields"
          >
            <span class="min-w-0">
              <h2 class="heading-card">Additional Fields</h2>
              <!-- Collapsed: still show where the trade is filed so account
                   and broker are never a hidden surprise. -->
              <span v-if="!showAdditionalFields" data-additional-fields-summary class="mt-1 block truncate text-sm text-gray-500 dark:text-gray-400">
                {{ additionalFieldsSummary }}
              </span>
            </span>
            <svg
              class="h-5 w-5 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showAdditionalFields }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          <div v-show="showAdditionalFields" class="grid grid-cols-1 gap-6 sm:grid-cols-2">

          <div class="sm:col-span-2">
            <label for="excursion_unit" class="label">MAE/MFE units</label>
            <BaseSelect id="excursion_unit" :model-value="active_excursion_unit" class="sm:w-auto" auto-width :searchable="false" :options="[
              { value: 'dollars', label: form.originalCurrency || 'USD' },
              { value: 'points', label: 'Points', disabled: !can_enter_points },
              { value: 'r', label: 'R multiples', disabled: !can_enter_r }
            ]" @update:model-value="changeExcursionUnit" />
            <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
              Points measure price movement per share or contract. R divides the excursion by risk to the current stop. Values are saved in the trade's currency.
            </p>
            <p v-if="!can_enter_r" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              To use R, set an entry price, positive quantity, and a stop below entry for longs or above entry for shorts.
            </p>
          </div>

          <div>
            <label for="mae" class="label">MAE (Max Adverse Excursion) {{ excursionUnitSuffix }}</label>
            <input
              id="mae"
              v-model="form.mae"
              type="number"
              step="any"
              class="input"
              placeholder="0"
              :title="excursionInputTitle('Maximum adverse excursion from entry to exit')"
            />
          </div>

          <div>
            <label for="mfe" class="label">MFE (Max Favorable Excursion) {{ excursionUnitSuffix }}</label>
            <input
              id="mfe"
              v-model="form.mfe"
              type="number"
              step="any"
              class="input"
              placeholder="0"
              :title="excursionInputTitle('Maximum favorable excursion from entry to exit')"
            />
          </div>

          <div>
            <label for="postExitMae" class="label">After-Trade MAE (from entry) {{ excursionUnitSuffix }}</label>
            <input
              id="postExitMae"
              v-model="form.postExitMae"
              type="number"
              step="any"
              class="input"
              placeholder="0"
              :title="excursionInputTitle('Maximum adverse excursion from entry through the configured after-trade window')"
            />
          </div>

          <div>
            <label for="postExitMfe" class="label">After-Trade MFE (from entry) {{ excursionUnitSuffix }}</label>
            <input
              id="postExitMfe"
              v-model="form.postExitMfe"
              type="number"
              step="any"
              class="input"
              placeholder="0"
              :title="excursionInputTitle('Maximum favorable excursion from entry through the configured after-trade window')"
            />
          </div>

          <div>
            <label for="postExitWindowOverrideMinutes" class="label">After-Trade Window Override (minutes)</label>
            <input
              id="postExitWindowOverrideMinutes"
              v-model="form.postExitWindowOverrideMinutes"
              type="number"
              min="1"
              step="1"
              class="input"
              placeholder="Auto"
              title="Optional per-trade override for after-trade MAE/MFE tracking"
            />
          </div>

          <div class="relative">
            <label for="broker" class="label">Broker</label>
            <div class="relative">
              <input
                v-if="showBrokerInput"
                id="broker"
                v-model="form.broker"
                type="text"
                class="input pr-20"
                placeholder="Enter broker name"
                @keydown.enter.prevent="handleBrokerInputEnter"
                @blur="handleBrokerInputBlur"
              />
              <BaseSelect
                v-else
                noun="brokers"
                placeholder="Select broker"
                add-label="Add New Broker"
                :options="brokersList"
                :model-value="form.broker"
                @update:model-value="form.broker = $event"
                @add="startAddBroker"
              />
              <button
                v-if="showBrokerInput"
                type="button"
                @click="showBrokerInput = false"
                class="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 px-2 py-1"
              >
                Select
              </button>
            </div>
          </div>

          <div class="relative" data-trade-account-field>
            <label for="account_identifier" class="label">Account</label>
            <div class="relative">
              <input
                v-if="showAccountInput"
                id="account_identifier"
                v-model="form.account_identifier"
                type="text"
                class="input pr-20"
                placeholder="Enter account identifier"
                @keydown.enter.prevent="handleAccountInputEnter"
                @blur="handleAccountInputBlur"
              />
              <BaseSelect
                v-else
                noun="accounts"
                placeholder="Select account"
                add-label="Add New Account"
                :options="accountsList"
                :model-value="form.account_identifier"
                @update:model-value="form.account_identifier = $event"
                @add="startAddAccount"
              />
              <button
                v-if="showAccountInput"
                type="button"
                @click="showAccountInput = false"
                class="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 px-2 py-1"
              >
                Select
              </button>
            </div>
          </div>

          <!-- Confidence Level -->
          <div class="sm:col-span-2">
            <span id="confidence-label" class="label">Confidence Level (1-10)</span>
            <!-- Unset until the trader picks a value, so an unrated trade is
                 never stored or analyzed as a middling 5. -->
            <div class="mt-2 flex flex-wrap items-center gap-3">
              <div id="confidence" class="segmented" role="group" aria-labelledby="confidence-label">
                <button
                  v-for="level in 10"
                  :key="level"
                  type="button"
                  class="segment min-w-[2rem] justify-center"
                  :class="{ 'segment-active': form.confidence === level }"
                  :aria-pressed="form.confidence === level"
                  :data-confidence="level"
                  @click="form.confidence = level"
                >{{ level }}</button>
              </div>
              <span data-confidence-status class="text-sm text-gray-600 dark:text-gray-400">
                {{ form.confidence ? `Confidence: ${form.confidence}/10` : 'Not rated' }}
              </span>
              <button
                v-if="form.confidence"
                type="button"
                class="btn-link"
                data-confidence-clear
                @click="form.confidence = null"
              >Clear</button>
            </div>
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Optional. Rate your confidence in this setup from 1 (very low) to 10 (very high).
            </p>
          </div>

          </div>
        </div>

        <!-- More Options Section -->
        <div class="border-b border-gray-200 dark:border-gray-700 pb-6">
          <button
            type="button"
            @click="showMoreOptions = !showMoreOptions"
            class="flex items-center justify-between w-full text-left mb-4"
          >
            <h2 class="heading-card">More Options</h2>
            <svg
              class="h-5 w-5 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showMoreOptions }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>

      <div v-show="showMoreOptions" class="space-y-6">
        <!-- Options-specific fields -->
        <div v-if="form.instrumentType === 'option'" class="grid grid-cols-1 gap-6 sm:grid-cols-2 border border-gray-200 dark:border-gray-600 rounded-lg p-4">
          <div class="sm:col-span-2 flex items-center justify-between">
            <h3 class="heading-card">Option Details</h3>
            <div class="flex items-center gap-2">
              <div class="w-44">
                <BaseSelect
                  v-model="selectedOptionsTemplate"
                  :options="optionsTemplates"
                  value-key="id"
                  label-key="name"
                  :placeholder="optionsTemplates.length === 0 ? 'No templates saved' : 'Load Template...'"
                  :disabled="optionsTemplates.length === 0"
                  @change="applyOptionsTemplate"
                />
              </div>
              <button
                type="button"
                @click="showSaveOptionsTemplateModal = true"
                class="btn-link"
              >
                Save
              </button>
              <button
                v-if="optionsTemplates.length > 0"
                type="button"
                @click="showManageOptionsTemplatesModal = true"
                class="text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300"
              >
                Manage
              </button>
            </div>
          </div>

          <div>
            <label for="underlyingSymbol" class="label">Underlying Symbol *</label>
            <input
              id="underlyingSymbol"
              v-model="form.underlyingSymbol"
              type="text"
              :required="form.instrumentType === 'option'"
              class="input uppercase"
              placeholder="SPY"
            />
          </div>

          <div>
            <label for="optionType" class="label">Option Type *</label>
            <BaseSelect
              v-model="form.optionType"
              placeholder="Select type"
              :options="[{ value: 'call', label: 'Call' }, { value: 'put', label: 'Put' }]"
            />
          </div>

          <div>
            <label for="strikePrice" class="label">Strike Price *</label>
            <input
              id="strikePrice"
              v-model="form.strikePrice"
              type="number"
              step="any"
              min="0"
              :required="form.instrumentType === 'option'"
              class="input"
              placeholder="450.00"
            />
          </div>

          <div>
            <label for="expirationDate" class="label">Expiration Date *</label>
            <BaseDatePicker
              id="expirationDate"
              v-model="form.expirationDate"
              :required="form.instrumentType === 'option'" />
          </div>

          <div>
            <label for="contractSize" class="label">Contract Size</label>
            <input
              id="contractSize"
              v-model="form.contractSize"
              type="number"
              min="1"
              class="input"
              placeholder="100"
            />
          </div>
        </div>

        <!-- Futures-specific fields -->
        <div v-if="form.instrumentType === 'future'" class="grid grid-cols-1 gap-6 sm:grid-cols-2 border border-gray-200 dark:border-gray-600 rounded-lg p-4">
          <div class="sm:col-span-2 flex items-center justify-between">
            <h3 class="heading-card">Futures Details</h3>
            <div class="flex items-center gap-2">
              <div class="w-44">
                <BaseSelect
                  v-model="selectedFuturesTemplate"
                  :options="futuresTemplates"
                  value-key="id"
                  label-key="name"
                  :placeholder="futuresTemplates.length === 0 ? 'No templates saved' : 'Load Template...'"
                  :disabled="futuresTemplates.length === 0"
                  @change="applyFuturesTemplate"
                />
              </div>
              <button
                type="button"
                @click="showSaveFuturesTemplateModal = true"
                class="btn-link"
              >
                Save
              </button>
              <button
                v-if="futuresTemplates.length > 0"
                type="button"
                @click="showManageFuturesTemplatesModal = true"
                class="text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300"
              >
                Manage
              </button>
            </div>
          </div>

          <div>
            <label for="underlyingAsset" class="label">Underlying Asset *</label>
            <input
              id="underlyingAsset"
              v-model="form.underlyingAsset"
              type="text"
              :required="form.instrumentType === 'future'"
              class="input"
              placeholder="E-mini S&P 500"
            />
          </div>

          <div>
            <label for="contractMonth" class="label">Contract Month *</label>
            <BaseSelect
              v-model="form.contractMonth"
              placeholder="Select month"
              :options="[
                { value: 'JAN', label: 'January' }, { value: 'FEB', label: 'February' },
                { value: 'MAR', label: 'March' }, { value: 'APR', label: 'April' },
                { value: 'MAY', label: 'May' }, { value: 'JUN', label: 'June' },
                { value: 'JUL', label: 'July' }, { value: 'AUG', label: 'August' },
                { value: 'SEP', label: 'September' }, { value: 'OCT', label: 'October' },
                { value: 'NOV', label: 'November' }, { value: 'DEC', label: 'December' }
              ]"
            />
          </div>

          <div>
            <label for="contractYear" class="label">Contract Year *</label>
            <input
              id="contractYear"
              v-model="form.contractYear"
              type="number"
              min="2020"
              :required="form.instrumentType === 'future'"
              class="input"
              placeholder="2025"
            />
          </div>

          <div>
            <label for="tickSize" class="label">Tick Size</label>
            <input
              id="tickSize"
              v-model="form.tickSize"
              type="number"
              step="any"
              min="0"
              class="input"
              placeholder="0.25"
            />
          </div>

          <div>
            <label for="pointValue" class="label">Point Value</label>
            <input
              id="pointValue"
              v-model="form.pointValue"
              type="number"
              step="any"
              min="0"
              class="input"
              placeholder="50.00"
            />
          </div>
        </div>

        <!-- Strategy Field (Collapsible) -->
        <div class="border border-gray-200 dark:border-gray-700 rounded-lg">
          <button
            type="button"
            @click="showStrategy = !showStrategy"
            class="menu-item justify-between"
          >
            <span class="text-sm font-medium text-gray-700 dark:text-gray-300">Strategy</span>
            <svg
              class="h-4 w-4 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showStrategy }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <div v-show="showStrategy" class="p-4">
            <div class="relative">
              <input
                v-if="showStrategyInput"
                id="strategy"
                v-model="form.strategy"
                type="text"
                class="input"
                placeholder="Enter strategy name"
                @keydown.enter.prevent="handleStrategyInputEnter"
                @blur="handleStrategyInputBlur"
              />
              <BaseSelect
                v-else
                noun="strategies"
                placeholder="Select strategy"
                add-label="Add New Strategy"
                manage-label="Manage strategies"
                :options="visibleStrategies"
                :show-manage="strategiesList.length > 0"
                :model-value="form.strategy"
                @update:model-value="form.strategy = $event"
                @add="startAddStrategy"
                @manage="showStrategyManager = true"
              />
            </div>
          </div>
        </div>

        <!-- Setup Field (Collapsible) -->
        <div class="border border-gray-200 dark:border-gray-700 rounded-lg">
          <button
            type="button"
            @click="showSetup = !showSetup"
            class="menu-item justify-between"
          >
            <span class="text-sm font-medium text-gray-700 dark:text-gray-300">Setup</span>
            <svg
              class="h-4 w-4 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showSetup }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <div v-show="showSetup" class="p-4">
            <div class="relative">
              <input
                v-if="showSetupInput"
                id="setup"
                v-model="form.setup"
                type="text"
                class="input"
                placeholder="Enter setup name"
                @keydown.enter.prevent="handleSetupInputEnter"
                @blur="handleSetupInputBlur"
              />
              <BaseSelect
                v-else
                noun="setups"
                placeholder="Select setup"
                add-label="Add New Setup"
                manage-label="Manage setups"
                :options="visibleSetups"
                :show-manage="setupsList.length > 0"
                :model-value="form.setup"
                @update:model-value="form.setup = $event"
                @add="startAddSetup"
                @manage="showSetupManager = true"
              />
            </div>
          </div>
        </div>

        <!-- Strategy / Setup manage-hide modals -->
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

        <!-- Tags Field (Collapsible) -->
        <div class="border border-gray-200 dark:border-gray-700 rounded-lg">
          <button
            type="button"
            @click="showTags = !showTags"
            class="menu-item justify-between"
          >
            <span class="text-sm font-medium text-gray-700 dark:text-gray-300">Tags</span>
            <svg
              class="h-4 w-4 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showTags }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <div v-show="showTags" class="p-4">
            <TagManagement v-model="selectedTags" />
          </div>
        </div>

        <!-- Notes Field (Collapsible) -->
        <div class="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
          <button
            type="button"
            @click="showNotes = !showNotes"
            class="menu-item justify-between"
          >
            <span class="text-sm font-medium text-gray-700 dark:text-gray-300">Notes</span>
            <svg
              class="h-4 w-4 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showNotes }"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <div v-show="showNotes" class="p-4">
            <textarea
              id="notes"
              v-model="form.notes"
              rows="4"
              class="input"
              placeholder="Add your trade notes, observations, and learnings..."
              @keydown="handleNotesKeydown"
            ></textarea>
          </div>
        </div>

        <!-- Current Images (when editing) -->
        <div v-if="isEdit && currentImages.length > 0">
          <TradeImages
            :trade-id="route.params.id"
            :images="currentImages"
            :can-delete="true"
            @deleted="handleImageDeleted"
          />
        </div>

        <!-- Chart Management Section (Collapsible) -->
        <div class="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
          <button
            type="button"
            @click="showCharts = !showCharts"
            class="menu-item justify-between"
          >
            <span class="text-sm font-medium text-gray-700 dark:text-gray-300">Charts & Images</span>
            <svg
              class="h-4 w-4 text-gray-500 dark:text-gray-400 transition-transform duration-200"
              :class="{ 'rotate-180': showCharts }" fill="none" stroke="currentColor" viewBox="0 0 24 24" > <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" /> </svg> </button> <div v-show="showCharts" class="p-4 space-y-6"> <!-- Display existing charts (edit mode only) --> <TradeCharts v-if="isEdit && trade && trade.charts && trade.charts.length > 0" :trade-id="route.params.id" :charts="trade.charts" :can-delete="true" @deleted="handleChartDeleted" /> <!-- Add new charts --> <ChartUpload ref="chartUploadRef" :trade-id="isEdit ? route.params.id : null" @added="handleChartAdded" /> <!-- Image Upload Section --> <ImageUpload ref="imageUploadRef" :trade-id="isEdit ? route.params.id : null" @uploaded="handleImageUploaded" /> </div> </div> <div class="flex items-center"> <input id="isPublic" v-model="form.isPublic" type="checkbox" class="checkbox" /> <label for="isPublic" class="ml-2 block text-sm text-gray-900 dark:text-white"> Make this trade public </label> </div> </div> </div> <div v-if="error" ref="errorRef" class="callout-danger"> <p class="text-sm font-medium text-red-600 dark:text-red-400">{{ error }}</p> <ul v-if="validationErrors.length" class="mt-2 text-sm text-red-600 dark:text-red-400 list-disc list-inside space-y-1"> <li v-for="(ve, i) in validationErrors" :key="i">{{ ve }}</li> </ul> </div> <p v-if="!form.account_identifier?.trim()" role="status" class="text-sm text-gray-600 dark:text-gray-400" > This trade will be saved without an account. It will appear under All Accounts and Unsorted, but not in an individual account's trades or P&amp;L.
          <button type="button" class="btn-link" @click="showAccountField">
            Select an account
          </button>
        </p>

        <div class="modal-footer">
          <button type="button" @click="handleCancel" class="btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            :disabled="loading"
            class="btn-primary inline-flex items-center"
          >
            <span v-if="loading" class="spinner spinner-xs spinner-light mr-2 -ml-1"></span>
            <span v-if="loading">{{ isEdit ? 'Updating...' : 'Saving trade...' }}</span>
            <span v-else>{{ isEdit ? 'Update Trade' : 'Create Trade' }}</span>
          </button>
        </div>
      </div>
    </form>

    <!-- Public Profile Modal -->
    <div v-if="showPublicProfileModal" class="fixed inset-0 z-50 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
      <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
        <div class="modal-backdrop" aria-hidden="true" @click="closePublicProfileModal"></div>
        <span class="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>
        <div class="modal-panel w-full p-6 max-w-lg">
          <div class="sm:flex sm:items-start">
            <div class="mx-auto flex-shrink-0 flex items-center justify-center h-12 w-12 rounded-full bg-primary-100 dark:bg-primary-900/20 sm:mx-0 sm:h-10 sm:w-10">
              <svg class="h-6 w-6 text-primary-700 dark:text-primary-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
              </svg>
            </div>
            <div class="mt-3 text-center sm:mt-0 sm:ml-4 sm:text-left">
              <h3 class="modal-title" id="modal-title">
                Enable Public Profile?
              </h3>
              <div class="mt-2">
                <p class="text-sm text-gray-500 dark:text-gray-400">
                  To share public trades, you need to enable your public profile. This will allow other users to see your public trades and username.
                </p>
                <p class="text-sm text-gray-500 dark:text-gray-400 mt-2">
                  Would you like to make your profile public now?
                </p>
              </div>
            </div>
          </div>
          <div class="mt-5 sm:mt-4 sm:flex sm:flex-row-reverse">
            <button
              type="button"
              @click="enablePublicProfile"
              class="btn-primary w-full sm:ml-3 sm:w-auto"
            >
              Yes, make my profile public
            </button>
            <button
              type="button"
              @click="closePublicProfileModal"
              class="btn-secondary mt-3 w-full sm:mt-0 sm:w-auto"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Save Futures Template Modal -->
    <div v-if="showSaveFuturesTemplateModal" class="fixed z-50 inset-0 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
      <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
        <div class="modal-backdrop" aria-hidden="true" @click="showSaveFuturesTemplateModal = false"></div>
        <span class="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>
        <div class="modal-panel w-full p-6 max-w-lg">
          <div>
            <h3 class="modal-title" id="modal-title">
              Save Futures Template
            </h3>
            <div class="mt-4">
              <label for="futuresTemplateName" class="label">Template Name</label>
              <input
                id="futuresTemplateName"
                v-model="newFuturesTemplateName"
                type="text"
                class="input"
                placeholder="e.g., ES E-mini S&P 500"
                @keyup.enter="saveFuturesTemplate"
              />
              <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                This will save: underlying asset, tick size, and point value.
              </p>
            </div>
          </div>
          <div class="mt-5 sm:mt-6 sm:flex sm:flex-row-reverse gap-3">
            <button
              type="button"
              :disabled="!newFuturesTemplateName.trim() || savingTemplate"
              @click="saveFuturesTemplate"
              class="btn-primary w-full sm:w-auto"
            >
              {{ savingTemplate ? 'Saving...' : 'Save Template' }}
            </button>
            <button
              type="button"
              @click="showSaveFuturesTemplateModal = false"
              class="btn-secondary mt-3 w-full sm:mt-0 sm:w-auto"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Save Options Template Modal -->
    <div v-if="showSaveOptionsTemplateModal" class="fixed z-50 inset-0 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
      <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
        <div class="modal-backdrop" aria-hidden="true" @click="showSaveOptionsTemplateModal = false"></div>
        <span class="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>
        <div class="modal-panel w-full p-6 max-w-lg">
          <div>
            <h3 class="modal-title" id="modal-title">
              Save Options Template
            </h3>
            <div class="mt-4">
              <label for="optionsTemplateName" class="label">Template Name</label>
              <input
                id="optionsTemplateName"
                v-model="newOptionsTemplateName"
                type="text"
                class="input"
                placeholder="e.g., SPY Options"
                @keyup.enter="saveOptionsTemplate"
              />
              <p class="mt-2 text-sm text-gray-500 dark:text-gray-400">
                This will save: underlying symbol, option type, and contract size.
              </p>
            </div>
          </div>
          <div class="mt-5 sm:mt-6 sm:flex sm:flex-row-reverse gap-3">
            <button
              type="button"
              :disabled="!newOptionsTemplateName.trim() || savingTemplate"
              @click="saveOptionsTemplate"
              class="btn-primary w-full sm:w-auto"
            >
              {{ savingTemplate ? 'Saving...' : 'Save Template' }}
            </button>
            <button
              type="button"
              @click="showSaveOptionsTemplateModal = false"
              class="btn-secondary mt-3 w-full sm:mt-0 sm:w-auto"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Manage Futures Templates Modal -->
    <div v-if="showManageFuturesTemplatesModal" class="fixed z-50 inset-0 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
      <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
        <div class="modal-backdrop" aria-hidden="true" @click="showManageFuturesTemplatesModal = false"></div>
        <span class="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>
        <div class="modal-panel w-full p-6 max-w-lg">
          <div>
            <h3 class="modal-title mb-4">
              Manage Futures Templates
            </h3>
            <div class="space-y-2 max-h-64 overflow-y-auto">
              <div
                v-for="t in futuresTemplates"
                :key="t.id"
                class="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700 rounded-lg"
              >
                <div>
                  <p class="font-medium text-gray-900 dark:text-white">{{ t.name }}</p>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ t.underlying_asset || 'No asset' }} | Tick: {{ t.tick_size || '-' }} | Point: {{ t.point_value || '-' }}
                  </p>
                </div>
                <button
                  type="button"
                  @click="deleteTemplate(t.id, 'future')"
                  :disabled="deletingTemplateId === t.id"
                  class="text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 text-sm"
                >
                  {{ deletingTemplateId === t.id ? 'Deleting...' : 'Delete' }}
                </button>
              </div>
              <p v-if="futuresTemplates.length === 0" class="text-gray-500 dark:text-gray-400 text-center py-4">
                No futures templates saved
              </p>
            </div>
          </div>
          <div class="mt-5">
            <button
              type="button"
              @click="showManageFuturesTemplatesModal = false"
              class="btn-secondary w-full"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Manage Options Templates Modal -->
    <div v-if="showManageOptionsTemplatesModal" class="fixed z-50 inset-0 overflow-y-auto" aria-labelledby="modal-title" role="dialog" aria-modal="true">
      <div class="flex items-end justify-center min-h-screen pt-4 px-4 pb-20 text-center ">
        <div class="modal-backdrop" aria-hidden="true" @click="showManageOptionsTemplatesModal = false"></div>
        <span class="hidden sm:inline-block sm:align-middle sm:h-screen" aria-hidden="true">&#8203;</span>
        <div class="modal-panel w-full p-6 max-w-lg">
          <div>
            <h3 class="modal-title mb-4">
              Manage Options Templates
            </h3>
            <div class="space-y-2 max-h-64 overflow-y-auto">
              <div
                v-for="t in optionsTemplates"
                :key="t.id"
                class="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700 rounded-lg"
              >
                <div>
                  <p class="font-medium text-gray-900 dark:text-white">{{ t.name }}</p>
                  <p class="text-sm text-gray-500 dark:text-gray-400">
                    {{ t.underlying_symbol || 'No symbol' }} | {{ t.option_type || '-' }} | Size: {{ t.contract_size || 100 }}
                  </p>
                </div>
                <button
                  type="button"
                  @click="deleteTemplate(t.id, 'option')"
                  :disabled="deletingTemplateId === t.id"
                  class="text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 text-sm"
                >
                  {{ deletingTemplateId === t.id ? 'Deleting...' : 'Delete' }}
                </button>
              </div>
              <p v-if="optionsTemplates.length === 0" class="text-gray-500 dark:text-gray-400 text-center py-4">
                No options templates saved
              </p>
            </div>
          </div>
          <div class="mt-5">
            <button
              type="button"
              @click="showManageOptionsTemplatesModal = false"
              class="btn-secondary w-full"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import BaseDatePicker from '@/components/common/BaseDatePicker.vue'
import { getExcursionScale, normalizeExcursionDollars, getExcursionFormSource } from '@/utils/excursionUnits'
import { pnlClass } from '@/utils/metricTone'
import { ref, computed, onMounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useTradesStore } from '@/stores/trades'
import { useAccountsStore } from '@/stores/accounts'
import { useGlobalAccountFilter, UNSORTED_ACCOUNT } from '@/composables/useGlobalAccountFilter'
import { useAuthStore } from '@/stores/auth'
import { useNotification } from '@/composables/useNotification'
import { useAnalytics } from '@/composables/useAnalytics'
import { useUserTimezone } from '@/composables/useUserTimezone'
import ImageUpload from '@/components/trades/ImageUpload.vue'
import TradeImages from '@/components/trades/TradeImages.vue'
import ChartUpload from '@/components/trades/ChartUpload.vue'
import TradeCharts from '@/components/trades/TradeCharts.vue'
import api from '@/services/api'
import SymbolAutocomplete from '@/components/common/SymbolAutocomplete.vue'
import DropdownItemManager from '@/components/trades/DropdownItemManager.vue'
import TagManagement from '@/components/trades/TagManagement.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import { useHiddenDropdownItems } from '@/composables/useHiddenDropdownItems'
import { useStrategyOrder } from '@/composables/useStrategyOrder'
import { useSetupOrder } from '@/composables/useSetupOrder'
import { CURRENCY_OPTIONS, useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { parseNullableNumber } from '@/utils/numbers'
import {
  datetimeInputStep,
  toMinutePrecision,
  normalizeConfidence,
  takeProfitQuantityErrors,
  takeProfitQuantityWarning
} from '@/utils/tradeFormFields'

const { formatSignedCurrency } = useCurrencyFormatter()

// Load section preferences from localStorage
const defaultSectionPrefs = {
  additionalFields: true,
  moreOptions: false,
  // Individual optional fields within More Options
  strategy: true,
  setup: true,
  tags: true,
  notes: true,
  charts: true
}

function loadSectionPreferences() {
  try {
    const saved = localStorage.getItem('tradeFormSections')
    if (saved) {
      return { ...defaultSectionPrefs, ...JSON.parse(saved) }
    }
  } catch (e) {
    console.warn('Failed to load section preferences:', e)
  }
  return { ...defaultSectionPrefs }
}

function saveSectionPreferences() {
  try {
    localStorage.setItem('tradeFormSections', JSON.stringify(sectionPrefs.value))
  } catch (e) {
    console.warn('Failed to save section preferences:', e)
  }
}

const sectionPrefs = ref(loadSectionPreferences())
const showMoreOptions = computed({
  get: () => sectionPrefs.value.moreOptions,
  set: (val) => {
    sectionPrefs.value.moreOptions = val
    saveSectionPreferences()
  }
})
// New trades open with Additional Fields collapsed; the saved preference
// still drives the edit form, where these fields usually hold values.
const newTradeAdditionalFieldsOpen = ref(false)
const showAdditionalFields = computed({
  get: () => isEdit.value ? sectionPrefs.value.additionalFields : newTradeAdditionalFieldsOpen.value,
  set: (val) => {
    if (!isEdit.value) {
      newTradeAdditionalFieldsOpen.value = val
      return
    }
    sectionPrefs.value.additionalFields = val
    saveSectionPreferences()
  }
})
const showStrategy = computed({
  get: () => sectionPrefs.value.strategy,
  set: (val) => {
    sectionPrefs.value.strategy = val
    saveSectionPreferences()
  }
})
const showSetup = computed({
  get: () => sectionPrefs.value.setup,
  set: (val) => {
    sectionPrefs.value.setup = val
    saveSectionPreferences()
  }
})
const showTags = computed({
  get: () => sectionPrefs.value.tags,
  set: (val) => {
    sectionPrefs.value.tags = val
    saveSectionPreferences()
  }
})
const showNotes = computed({
  get: () => sectionPrefs.value.notes,
  set: (val) => {
    sectionPrefs.value.notes = val
    saveSectionPreferences()
  }
})
const showCharts = computed({
  get: () => sectionPrefs.value.charts,
  set: (val) => {
    sectionPrefs.value.charts = val
    saveSectionPreferences()
  }
})

const route = useRoute()
const router = useRouter()
const tradesStore = useTradesStore()
const authStore = useAuthStore()
const { selectedAccount } = useGlobalAccountFilter()
const { showSuccess, showError, showConfirmation } = useNotification()
const { trackTradeAction } = useAnalytics()
const { toLocalInput, toUTC, getCurrentTimeLocal, timezoneLabel } = useUserTimezone()

const loading = ref(false)
const error = ref(null)
const validationErrors = ref([])

function normalizeValidationErrors(errorData) {
  if (!errorData) return []

  if (Array.isArray(errorData.fields)) {
    return errorData.fields
      .map(field => field.message || (field.field ? `${field.field}: Invalid value` : null))
      .filter(Boolean)
  }

  if (Array.isArray(errorData.details)) {
    return errorData.details
  }

  if (typeof errorData.details === 'string') {
    return errorData.details
      .split(',')
      .map(detail => detail.trim())
      .filter(Boolean)
  }

  if (typeof errorData.message === 'string') {
    return [errorData.message]
  }

  return []
}
const errorRef = ref(null)
const behavioralAlert = ref(null)
const tradeBlocked = ref(false)
const tradeBlockingInfo = ref(null)
const hasProAccess = ref(false)
const showPublicProfileModal = ref(false)
const previousIsPublicValue = ref(false)

const isEdit = computed(() => !!route.params.id)

const excursion_unit = ref(null)
const active_excursion_unit = computed(() => excursion_unit.value || (form.value.instrumentType === 'future' ? 'points' : 'dollars'))
const excursionUnitSuffix = computed(() => ({ dollars: `(${form.value.originalCurrency || 'USD'})`, points: '(points)', r: '(R)' })[active_excursion_unit.value])
const excursion_form_source = computed(() => getExcursionFormSource(form.value))
const excursion_scale = computed(() => getExcursionScale(excursion_form_source.value, active_excursion_unit.value))
const can_enter_points = computed(() => getExcursionScale(excursion_form_source.value, 'points') != null)
const can_enter_r = computed(() => getExcursionScale(excursion_form_source.value, 'r') != null)

function changeExcursionUnit(next_unit) {
  const previous_scale = excursion_scale.value
  const next_scale = getExcursionScale(excursion_form_source.value, next_unit)
  const has_values = ['mae', 'mfe', 'postExitMae', 'postExitMfe'].some(field => form.value[field] != null && form.value[field] !== '')
  // The picker is driven by active_excursion_unit, so returning here keeps the old unit selected.
  if (next_scale == null || (previous_scale == null && has_values)) return
  for (const field of ['mae', 'mfe', 'postExitMae', 'postExitMfe']) {
    const value = form.value[field]
    if (value !== null && value !== undefined && value !== '') {
      form.value[field] = Number(value) * previous_scale / next_scale
    }
  }
  excursion_unit.value = next_unit
}

function dollarsToExcursionInput(value, source = form.value) {
  const dollars = normalizeExcursionDollars(value, source)
  const scale = getExcursionScale(source, active_excursion_unit.value)
  return dollars != null && scale != null ? dollars / scale : null
}

function excursionInputToDollars(value, source) {
  if (value === null || value === undefined || value === '') return null
  const numeric = Number(value)
  const scale = getExcursionScale(source, active_excursion_unit.value)
  if (!Number.isFinite(numeric) || scale == null) {
    throw new Error('MAE/MFE conversion requires positive quantity and an instrument multiplier. R also requires a stop loss defining positive risk.')
  }
  return numeric * scale
}

function excursionInputTitle(baseText) {
  return `${baseText}. Enter ${active_excursion_unit.value === 'r' ? 'R multiples of the current stop risk' : active_excursion_unit.value}.`
}

// Check if we have grouped executions (complete trades with entry/exit)
const hasGroupedExecutions = computed(() => {
  return form.value.executions &&
    form.value.executions.length > 0 &&
    form.value.executions.some(exec =>
      exec.entryPrice !== undefined ||
      exec.exitPrice !== undefined ||
      exec.entryTime !== undefined
    )
})

// Target Hit First only means something once a stop exists, either on the
// trade (simple mode) or on any grouped execution.
const hasStopLossForTargetHit = computed(() => {
  if (hasGroupedExecutions.value) {
    return form.value.executions.some(exec => exec.stopLoss !== null && exec.stopLoss !== undefined && exec.stopLoss !== '')
  }
  return form.value.stopLoss !== null && form.value.stopLoss !== undefined && form.value.stopLoss !== ''
})

const targetHitFirstOptions = computed(() => [
  { value: null, label: hasStopLossForTargetHit.value ? 'Detect automatically from market data' : 'Set a stop loss first' },
  { value: 'take_profit', label: 'Take Profit Hit First' },
  { value: 'stop_loss', label: 'Stop Loss Hit First' }
])

// Quantity the top-level take profit targets apply to, for the
// "targets exceed position" note.
const topLevelPositionQuantity = computed(() => {
  const executions = form.value.executions || []
  if (executions.length === 0) return parseFloat(form.value.quantity) || 0
  const entryAction = form.value.side === 'short' ? 'sell' : 'buy'
  return executions
    .filter(exec => exec.action === entryAction)
    .reduce((sum, exec) => sum + (parseFloat(exec.quantity) || 0), 0)
})

const topLevelTakeProfitWarning = computed(() => takeProfitQuantityWarning(form.value, topLevelPositionQuantity.value))

const additionalFieldsSummary = computed(() => {
  const account = form.value.account_identifier?.trim() || 'None'
  const broker = form.value.broker?.trim() || 'Not set'
  const confidence = form.value.confidence ? `${form.value.confidence}/10` : 'Not rated'
  return `Account: ${account} · Broker: ${broker} · Confidence: ${confidence}`
})

// Live P&L preview calculation
const computedPnlPreview = computed(() => {
  const instrumentType = form.value.instrumentType || 'stock'
  const side = form.value.side
  const pointValue = instrumentType === 'future' ? parseFloat(form.value.pointValue) : 1
  if (instrumentType === 'future' && (!Number.isFinite(pointValue) || pointValue <= 0)) return null
  const contractSize = instrumentType === 'option' ? (parseFloat(form.value.contractSize) || 100) : 1
  const multiplier = instrumentType === 'future' ? pointValue : (instrumentType === 'option' ? contractSize : 1)

  let totalPnl = 0
  let hasValidData = false

  // Check if we have individual fills (action-based executions)
  const hasIndividualFills = form.value.executions &&
    form.value.executions.length > 0 &&
    form.value.executions.some(exec => exec.action !== undefined)

  if (hasIndividualFills) {
    // Calculate from individual fills
    const executions = form.value.executions.filter(e => e.action && e.price && e.quantity)
    if (executions.length >= 2) {
      // Separate buys and sells
      let totalBuyQty = 0, totalBuyValue = 0
      let totalSellQty = 0, totalSellValue = 0

      executions.forEach(exec => {
        const qty = parseFloat(exec.quantity) || 0
        const price = parseFloat(exec.price) || 0
        if (exec.action === 'buy') {
          totalBuyQty += qty
          totalBuyValue += qty * price
        } else if (exec.action === 'sell') {
          totalSellQty += qty
          totalSellValue += qty * price
        }
      })

      // Calculate P&L based on trade side
      const matchedQty = Math.min(totalBuyQty, totalSellQty)
      if (matchedQty > 0) {
        const avgBuyPrice = totalBuyValue / totalBuyQty
        const avgSellPrice = totalSellValue / totalSellQty
        // For short: profit when sell high, buy low (sell - buy)
        // For long: profit when buy low, sell high (sell - buy)
        totalPnl = (avgSellPrice - avgBuyPrice) * matchedQty * multiplier
        hasValidData = true
      }
    }
  } else if (hasGroupedExecutions.value) {
    // Calculate from grouped executions (entryPrice/exitPrice format)
    form.value.executions.forEach(exec => {
      const entryPrice = parseFloat(exec.entryPrice)
      const exitPrice = parseFloat(exec.exitPrice)
      const quantity = parseFloat(exec.quantity) || 0
      const execSide = exec.side || side

      if (!isNaN(entryPrice) && !isNaN(exitPrice) && quantity > 0) {
        if (execSide === 'long') {
          totalPnl += (exitPrice - entryPrice) * quantity * multiplier
        } else if (execSide === 'short') {
          totalPnl += (entryPrice - exitPrice) * quantity * multiplier
        }
        hasValidData = true
      }
    })
  } else {
    // Simple trade (single entry/exit at form level)
    const entryPrice = parseFloat(form.value.entryPrice)
    const exitPrice = parseFloat(form.value.exitPrice)
    const quantity = parseFloat(form.value.quantity) || 0

    if (!isNaN(entryPrice) && !isNaN(exitPrice) && quantity > 0 && side) {
      if (side === 'long') {
        totalPnl = (exitPrice - entryPrice) * quantity * multiplier
      } else if (side === 'short') {
        totalPnl = (entryPrice - exitPrice) * quantity * multiplier
      }
      hasValidData = true
    }
  }

  // Subtract commission and fees
  const commission = (parseFloat(form.value.entryCommission) || 0) + (parseFloat(form.value.exitCommission) || 0)
  const fees = parseFloat(form.value.fees) || 0
  totalPnl -= (commission + fees)

  return {
    value: totalPnl,
    hasValidData,
    multiplier,
    instrumentType
  }
})

const hasPnlPreview = computed(() => !!computedPnlPreview.value?.hasValidData)

const form = ref({
  symbol: '',
  entryTime: '',
  exitTime: '',
  entryPrice: '',
  exitPrice: '',
  quantity: '',
  side: '',
  instrumentType: 'stock',
  originalCurrency: 'USD',
  entryCommission: 0,
  exitCommission: 0,
  fees: 0,
  mae: null,
  mfe: null,
  postExitMae: null,
  postExitMfe: null,
  postExitWindowOverrideMinutes: null,
  broker: '',
  // Snapshot the filter on creation; later filter changes must not reassign a draft.
  account_identifier: !isEdit.value && selectedAccount.value !== UNSORTED_ACCOUNT
    ? selectedAccount.value || ''
    : '',
  strategy: '',
  setup: '',
  notes: '',
  isPublic: false,
  confidence: null,
  // Risk management fields
  stopLoss: null,
  takeProfit: null,
  takeProfitQty: null,
  takeProfitTargets: [],
  manualTargetHitFirst: null,
  // Options-specific fields
  underlyingSymbol: '',
  optionType: '',
  strikePrice: null,
  expirationDate: '',
  contractSize: 100,
  // Futures-specific fields
  underlyingAsset: '',
  contractMonth: '',
  contractYear: null,
  tickSize: null,
  pointValue: null,
  // Executions array for multiple fills
  executions: []
})

const selectedTags = ref([]) // Tag names assigned to this trade
const currentImages = ref([])
const trade = ref(null) // Store full trade data including charts
const chartUploadRef = ref(null)
const imageUploadRef = ref(null)
const strategiesList = ref([])
const setupsList = ref([])
const brokersList = ref([])

// Instrument templates
const futuresTemplates = ref([])
const optionsTemplates = ref([])
const selectedFuturesTemplate = ref('')
const selectedOptionsTemplate = ref('')
const showSaveFuturesTemplateModal = ref(false)
const showSaveOptionsTemplateModal = ref(false)
const showManageFuturesTemplatesModal = ref(false)
const currencyOptions = CURRENCY_OPTIONS.map(currency => ({
  value: currency.code,
  label: `${currency.code} - ${currency.name}`
}))
const showManageOptionsTemplatesModal = ref(false)
const newFuturesTemplateName = ref('')
const newOptionsTemplateName = ref('')
const savingTemplate = ref(false)
const deletingTemplateId = ref(null)
const accountsList = ref([])
const userSettings = ref(null)
const showBrokerInput = ref(false)
const showAccountInput = ref(false)
const showStrategyInput = ref(false)
const showSetupInput = ref(false)

// Hide/manage strategies and setups in the dropdowns
const {
  hiddenStrategies,
  hiddenSetups,
  refresh: refreshHiddenItems,
  isStrategyHidden,
  isSetupHidden,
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
const strategyUsage = ref([]) // [{ name, count }] most-used first
const setupUsage = ref([])
const showStrategyManager = ref(false)
const showSetupManager = ref(false)

const orderedStrategyUsage = computed(() => orderStrategyUsageItems(strategyUsage.value))
const orderedSetupUsage = computed(() => orderSetupUsageItems(setupUsage.value))

function handleStrategyMove({ name, direction }) {
  moveStrategyInUsage(strategyUsage.value, name, direction)
  strategiesList.value = orderStrategyNames(strategiesList.value)
}

function handleSetupMove({ name, direction }) {
  moveSetupInUsage(setupUsage.value, name, direction)
  setupsList.value = orderSetupNames(setupsList.value)
}

// Strategies shown in the dropdown: drop hidden ones, but always keep the
// currently selected value visible so editing a trade never loses its strategy.
const visibleStrategies = computed(() =>
  orderStrategyNames(
    strategiesList.value.filter(s => !isStrategyHidden(s) || s === form.value.strategy)
  )
)
const visibleSetups = computed(() =>
  orderSetupNames(
    setupsList.value.filter(s => !isSetupHidden(s) || s === form.value.setup)
  )
)

function formatDateTimeLocal(date) {
  if (!date) return ''
  // Convert UTC datetime to user's local timezone for form input
  return toLocalInput(date)
}

function formatDateOnly(date) {
  if (!date) return ''
  
  // If already in YYYY-MM-DD format, return as-is
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return date
  }
  
  // For date-only fields, parse the date string directly to avoid timezone issues
  // Split the date string and reconstruct it to avoid timezone conversion
  const dateStr = date.toString()
  const match = dateStr.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (match) {
    return `${match[1]}-${match[2]}-${match[3]}`
  }
  
  // Fallback to Date object if the above doesn't work
  const d = new Date(date)
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Convert month number (01-12) to month abbreviation (JAN-DEC)
function convertMonthNumberToAbbreviation(monthNumber) {
  if (!monthNumber) return ''

  // If it's already an abbreviation, return it
  const validAbbreviations = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
  if (validAbbreviations.includes(monthNumber.toString().toUpperCase())) {
    return monthNumber.toString().toUpperCase()
  }

  const monthMap = {
    '01': 'JAN', '1': 'JAN',
    '02': 'FEB', '2': 'FEB',
    '03': 'MAR', '3': 'MAR',
    '04': 'APR', '4': 'APR',
    '05': 'MAY', '5': 'MAY',
    '06': 'JUN', '6': 'JUN',
    '07': 'JUL', '7': 'JUL',
    '08': 'AUG', '8': 'AUG',
    '09': 'SEP', '9': 'SEP',
    '10': 'OCT',
    '11': 'NOV',
    '12': 'DEC'
  }

  return monthMap[monthNumber.toString()] || ''
}

// Convert month abbreviation (JAN-DEC) to month number (01-12)
function convertMonthAbbreviationToNumber(monthAbbr) {
  if (!monthAbbr) return null

  const monthMap = {
    'JAN': '01', 'FEB': '02', 'MAR': '03', 'APR': '04',
    'MAY': '05', 'JUN': '06', 'JUL': '07', 'AUG': '08',
    'SEP': '09', 'OCT': '10', 'NOV': '11', 'DEC': '12'
  }

  return monthMap[monthAbbr.toUpperCase()] || null
}

async function loadTrade() {
  if (!isEdit.value) return

  try {
    loading.value = true
    trade.value = await tradesStore.fetchTrade(route.params.id, { raw: true })

    // Create local reference for easier access
    const tradeData = trade.value

    excursion_unit.value = tradeData.instrument_type === 'future' ? 'points' : 'dollars'
    const excursionSource = {
      ...tradeData,
      instrument_type: tradeData.instrument_type || 'stock',
      side: tradeData.side,
      entry_price: tradeData.entry_price,
      exit_price: tradeData.exit_price,
      quantity: tradeData.quantity,
      point_value: tradeData.point_value ?? tradeData.pointValue,
      mfe: tradeData.mfe,
      post_exit_mfe: tradeData.post_exit_mfe ?? tradeData.postExitMfe
    }

    form.value = {
      symbol: tradeData.symbol,
      entryTime: formatDateTimeLocal(tradeData.entry_time),
      exitTime: tradeData.exit_time ? formatDateTimeLocal(tradeData.exit_time) : '',
      entryPrice: tradeData.entry_price != null ? Number(tradeData.entry_price) : '',
      exitPrice: tradeData.exit_price != null ? Number(tradeData.exit_price) : '',
      quantity: tradeData.quantity != null ? Number(tradeData.quantity) : '',
      side: tradeData.side,
      instrumentType: tradeData.instrument_type || 'stock',
      originalCurrency: (tradeData.original_currency || tradeData.originalCurrency || 'USD').toUpperCase(),
      entryCommission: tradeData.entry_commission != null ? Number(tradeData.entry_commission) : (tradeData.commission != null ? Number(tradeData.commission) : 0),
      exitCommission: tradeData.exit_commission != null ? Number(tradeData.exit_commission) : 0,
      fees: tradeData.fees != null ? Number(tradeData.fees) : 0,
      mae: dollarsToExcursionInput(tradeData.mae, excursionSource),
      mfe: dollarsToExcursionInput(tradeData.mfe, excursionSource),
      postExitMae: dollarsToExcursionInput(tradeData.post_exit_mae ?? tradeData.postExitMae, excursionSource),
      postExitMfe: dollarsToExcursionInput(tradeData.post_exit_mfe ?? tradeData.postExitMfe, excursionSource),
      postExitWindowOverrideMinutes: tradeData.post_exit_window_override_minutes ?? tradeData.postExitWindowOverrideMinutes ?? null,
      stopLoss: (tradeData.stop_loss || tradeData.stopLoss) != null ? Number(tradeData.stop_loss || tradeData.stopLoss) : null,
      // Take profit values: use take_profit_targets array as source of truth
      // This prevents stale data issues when editing from multiple tabs
      takeProfit: (() => {
        const targets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
        const firstTarget = targets[0];
        // Prefer first target's price, fall back to take_profit field
        if (firstTarget?.price != null) {
          return Number(firstTarget.price);
        }
        return (tradeData.take_profit || tradeData.takeProfit) != null ? Number(tradeData.take_profit || tradeData.takeProfit) : null;
      })(),
      takeProfitQty: (() => {
        // Get TP1 quantity from first take_profit_targets entry
        const targets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
        const firstTarget = targets[0];
        const qty = firstTarget?.shares || firstTarget?.quantity;
        return qty != null ? Number(qty) : null;
      })(),
      takeProfitTargets: (() => {
        const raw = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
        console.log('[TRADE FORM LOAD] Raw take_profit_targets from API:', raw);
        // ALWAYS skip the first entry - it's TP1 which is stored in takeProfit/takeProfitQty fields
        // This prevents duplicate entries when take_profit and take_profit_targets[0] have different values
        const additionalTargets = raw.slice(1);
        console.log('[TRADE FORM LOAD] Additional targets (TP2+):', additionalTargets);
        return additionalTargets.map(t => ({
          price: t.price != null ? Number(t.price) : null,
          shares: t.shares != null ? Number(t.shares) : null
        }));
      })(),
      manualTargetHitFirst: tradeData.manual_target_hit_first || null,
      broker: tradeData.broker || '',
      account_identifier: tradeData.account_identifier || '',
      strategy: tradeData.strategy || '',
      setup: tradeData.setup || '',
      notes: tradeData.notes || '',
      isPublic: tradeData.is_public || false,
      confidence: normalizeConfidence(tradeData.confidence),
      // Options-specific fields
      underlyingSymbol: tradeData.underlying_symbol || '',
      optionType: tradeData.option_type || '',
      strikePrice: tradeData.strike_price != null ? Number(tradeData.strike_price) : null,
      expirationDate: tradeData.expiration_date ? formatDateOnly(tradeData.expiration_date) : '',
      contractSize: tradeData.contract_size || 100,
      // Futures-specific fields
      underlyingAsset: tradeData.underlying_asset || '',
      contractMonth: convertMonthNumberToAbbreviation(tradeData.contract_month || tradeData.contractMonth) || '',
      contractYear: tradeData.contract_year || tradeData.contractYear || null,
      tickSize: (tradeData.tick_size || tradeData.tickSize) != null ? Number(tradeData.tick_size || tradeData.tickSize) : null,
      pointValue: (tradeData.point_value || tradeData.pointValue) != null ? Number(tradeData.point_value || tradeData.pointValue) : null,
      // Executions
      executions: (() => {
        console.log('[TRADE FORM] Raw tradeData.executions:', JSON.stringify(tradeData.executions, null, 2))
        if (tradeData.executions && Array.isArray(tradeData.executions) && tradeData.executions.length > 0) {
          // Calculate total quantity for proportional distribution (used when distributing trade-level commission)
          const totalQuantity = tradeData.executions.reduce((sum, exec) => sum + (parseFloat(exec.quantity) || 0), 0)
          const tradeCommission = parseFloat(tradeData.commission) || 0
          const tradeFees = parseFloat(tradeData.fees) || 0

          // Pre-scan: if ANY execution already carries non-zero commission or fees, those
          // per-execution values are the source of truth (matches backend pnlEngine logic).
          // Otherwise the trade-level totals get distributed proportionally across executions.
          // Without this pre-scan, an option-expired-worthless trade with $2.44 commission on
          // the entry leg would also get half of trade.commission added to the $0 exit leg,
          // double-counting on save. (Issue #318)
          const anyExecHasCost = tradeData.executions.some(e =>
            (e.commission !== undefined && e.commission !== null && parseFloat(e.commission) !== 0) ||
            (e.fees !== undefined && e.fees !== null && parseFloat(e.fees) !== 0)
          )

          // Use existing executions - preserve format (grouped vs individual)
          const mapped = tradeData.executions.map(exec => {
            console.log('[TRADE FORM] Processing execution:', exec)

            // Calculate proportional commission/fees if not set at execution level
            const execQuantity = parseFloat(exec.quantity) || 0
            const proportion = totalQuantity > 0 ? execQuantity / totalQuantity : 0

            let execCommission = 0
            let execFees = 0

            const thisExecHasNonZeroCommission = exec.commission !== undefined && exec.commission !== null && parseFloat(exec.commission) !== 0
            const thisExecHasNonZeroFees = exec.fees !== undefined && exec.fees !== null && parseFloat(exec.fees) !== 0

            if (thisExecHasNonZeroCommission) {
              // Execution has a real commission value set - use it directly
              execCommission = parseFloat(exec.commission) || 0
              execFees = parseFloat(exec.fees) || 0
            } else if (thisExecHasNonZeroFees) {
              // No commission field, but has non-zero fees - use fees as commission.
              // Handles CSV imports where broker cost is stored in execution.fees only.
              execCommission = parseFloat(exec.fees) || 0
              execFees = 0
            } else if (anyExecHasCost) {
              // Another leg carries the cost — this one is genuinely $0 (e.g. option expired
              // worthless with no exit commission). Do NOT prorate trade-level totals here,
              // or we'll double-count when the backend sums per-execution costs.
              execCommission = 0
              execFees = 0
            } else {
              // No execution carries any cost - distribute trade-level proportionally.
              // Tradovate imports preserve commission: 0 on executions while broker fee
              // settings live at trade level.
              execCommission = tradeCommission * proportion
              execFees = tradeFees * proportion
            }

            // Check if this is a grouped execution (complete trade with entry/exit)
            if ((exec.entryPrice !== undefined || exec.exitPrice !== undefined || exec.entryTime !== undefined) &&
                !(exec.action && exec.price !== undefined && exec.datetime)) {
              // Preserve grouped format
              // Derive side: prefer exec.side (long/short), fall back to mapping exec.action (buy->long, sell->short)
              // IBKR partial-close executions have action:'buy'/'sell' but no side field
              const execSideValue = exec.side || (exec.action === 'buy' ? 'long' : exec.action === 'sell' ? 'short' : '')
              const result = {
                ...exec,
                side: execSideValue,
                quantity: exec.quantity != null ? Number(exec.quantity) : '',
                entryPrice: exec.entryPrice != null ? Number(exec.entryPrice) : '',
                exitPrice: (() => {
                  const value = exec.exitPrice ?? exec.exit_price
                  if (value != null) return Number(value)

                  const hasExitTime = exec.exitTime ?? exec.exit_time
                  return hasExitTime && Number(tradeData.exit_price) === 0 ? 0 : null
                })(),
                entryTime: exec.entryTime ? formatDateTimeLocal(exec.entryTime) : (exec.entry_time ? formatDateTimeLocal(exec.entry_time) : (tradeData.entry_time ? formatDateTimeLocal(tradeData.entry_time) : '')),
                exitTime: exec.exitTime ? formatDateTimeLocal(exec.exitTime) : null,
                commission: execCommission,
                fees: execFees,
                pnl: exec.pnl != null ? Number(exec.pnl) : null,
                // Fall back to trade-level stop loss if not in execution
                stopLoss: (() => { const v = exec.stopLoss || exec.stop_loss || tradeData.stop_loss || tradeData.stopLoss; return v != null ? Number(v) : null; })(),
                // Use targets array as source of truth for take profit
                takeProfit: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  if (targets[0]?.price != null) return Number(targets[0].price);
                  const v = exec.takeProfit || exec.take_profit || tradeData.take_profit || tradeData.takeProfit;
                  return v != null ? Number(v) : null;
                })(),
                takeProfitQty: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  const firstTarget = targets[0];
                  let qty = firstTarget?.shares ?? firstTarget?.quantity;
                  if (qty != null) return Number(qty);
                  // Fall back to trade-level TP1 quantity when execution has no targets
                  const tradeTargets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
                  const tradeFirst = tradeTargets[0];
                  qty = tradeFirst?.shares ?? tradeFirst?.quantity;
                  return qty != null ? Number(qty) : null;
                })(),
                takeProfitTargets: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  // ALWAYS skip first entry - it's TP1 stored in takeProfit/takeProfitQty
                  const additional = targets.length > 0
                    ? targets.slice(1)
                    : (tradeData.take_profit_targets || tradeData.takeProfitTargets || []).slice(1);
                  return additional.map(t => ({
                    price: t.price != null ? Number(t.price) : null,
                    shares: t.shares != null ? Number(t.shares) : null
                  }));
                })()
              }
              console.log('[TRADE FORM] Mapped grouped execution:', result)
              return result
            } else {
              // Individual fill format
              let action = exec.action || exec.side || ''
              // Normalize action to 'buy' or 'sell'
              if (action === 'long') action = 'buy'
              if (action === 'short') action = 'sell'

              const result = {
                ...exec,
                action: action,
                quantity: exec.quantity != null ? Number(exec.quantity) : '',
                price: exec.price != null ? Number(exec.price) : '',
                datetime: exec.datetime ? formatDateTimeLocal(exec.datetime) : '',
                commission: execCommission,
                fees: execFees,
                pnl: exec.pnl != null ? Number(exec.pnl) : null,
                // Fall back to trade-level stop loss if not in execution
                stopLoss: (() => { const v = exec.stopLoss || exec.stop_loss || tradeData.stop_loss || tradeData.stopLoss; return v != null ? Number(v) : null; })(),
                // Use targets array as source of truth for take profit
                takeProfit: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  if (targets[0]?.price != null) return Number(targets[0].price);
                  const v = exec.takeProfit || exec.take_profit || tradeData.take_profit || tradeData.takeProfit;
                  return v != null ? Number(v) : null;
                })(),
                takeProfitQty: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  const firstTarget = targets[0];
                  let qty = firstTarget?.shares ?? firstTarget?.quantity;
                  if (qty != null) return Number(qty);
                  // Fall back to trade-level TP1 quantity when execution has no targets
                  const tradeTargets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
                  const tradeFirst = tradeTargets[0];
                  qty = tradeFirst?.shares ?? tradeFirst?.quantity;
                  return qty != null ? Number(qty) : null;
                })(),
                takeProfitTargets: (() => {
                  const targets = exec.takeProfitTargets || exec.take_profit_targets || [];
                  // ALWAYS skip first entry - it's TP1 stored in takeProfit/takeProfitQty
                  const additional = targets.length > 0
                    ? targets.slice(1)
                    : (tradeData.take_profit_targets || tradeData.takeProfitTargets || []).slice(1);
                  return additional.map(t => ({
                    price: t.price != null ? Number(t.price) : null,
                    shares: t.shares != null ? Number(t.shares) : null
                  }));
                })()
              }
              console.log('[TRADE FORM] Mapped individual fill:', result)
              return result
            }
          })
          console.log('[TRADE FORM] All mapped executions:', mapped)
          return mapped
        } else {
          // No executions array - create a synthetic grouped execution from trade entry/exit data
          // Use the grouped format (entryPrice/exitPrice) for easier editing
          return [{
            side: tradeData.side,
            quantity: tradeData.quantity != null ? Number(tradeData.quantity) : '',
            entryPrice: tradeData.entry_price != null ? Number(tradeData.entry_price) : '',
            exitPrice: tradeData.exit_price != null ? Number(tradeData.exit_price) : null,
            entryTime: tradeData.entry_time ? formatDateTimeLocal(tradeData.entry_time) : '',
            exitTime: tradeData.exit_time ? formatDateTimeLocal(tradeData.exit_time) : null,
            commission: tradeData.commission != null ? Number(tradeData.commission) : 0,
            fees: tradeData.fees != null ? Number(tradeData.fees) : 0,
            pnl: tradeData.pnl != null ? Number(tradeData.pnl) : 0,
            stopLoss: (tradeData.stop_loss || tradeData.stopLoss) != null ? Number(tradeData.stop_loss || tradeData.stopLoss) : null,
            // Use targets array as source of truth for take profit
            takeProfit: (() => {
              const targets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
              if (targets[0]?.price != null) return Number(targets[0].price);
              return (tradeData.take_profit || tradeData.takeProfit) != null ? Number(tradeData.take_profit || tradeData.takeProfit) : null;
            })(),
            takeProfitQty: (() => {
              const targets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
              const firstTarget = targets[0];
              const qty = firstTarget?.shares || firstTarget?.quantity;
              return qty != null ? Number(qty) : null;
            })(),
            takeProfitTargets: (() => {
              const targets = tradeData.take_profit_targets || tradeData.takeProfitTargets || [];
              // ALWAYS skip first entry - it's TP1 stored in takeProfit/takeProfitQty
              return targets.slice(1).map(t => ({
                price: t.price != null ? Number(t.price) : null,
                shares: t.shares != null ? Number(t.shares) : null
              }));
            })()
          }]
        }
      })()
    }

    selectedTags.value = Array.isArray(tradeData.tags) ? [...tradeData.tags] : []
    currentImages.value = tradeData.attachments || []
  } catch (err) {
    showError('Error', 'Failed to load trade')
    router.push('/trades')
  } finally {
    loading.value = false
  }
}

function handleNotesKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    handleSubmit()
  }
}

async function handleSubmit(opts = {}) {
  error.value = null
  validationErrors.value = []

  // Client-side validation for required fields
  const errors = []
  if (!form.value.symbol || !form.value.symbol.trim()) {
    errors.push('Symbol is required')
  }
  if (!hasGroupedExecutions.value && !form.value.side) {
    errors.push('Side is required (Long or Short)')
  }
  // Take profit quantities are never dropped silently: anything that would be
  // truncated or discarded on save is reported instead.
  if (hasGroupedExecutions.value) {
    form.value.executions.forEach((exec, index) => {
      errors.push(...takeProfitQuantityErrors(exec, `Execution ${index + 1}`))
    })
  } else {
    errors.push(...takeProfitQuantityErrors(form.value))
  }
  if (errors.length > 0) {
    error.value = 'Please fix the following issues:'
    validationErrors.value = errors
    nextTick(() => errorRef.value?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
    return
  }

  // Warn about pending (unflushed) images when updating an existing trade.
  // In create mode, pending images are auto-uploaded after the trade is created.
  const pendingImageCount = isEdit.value && imageUploadRef.value
    ? (imageUploadRef.value.selectedFiles?.length || 0)
    : 0
  if (pendingImageCount > 0 && !opts.imagesAcknowledged) {
    const noun = pendingImageCount > 1 ? 'images' : 'image'
    const pronoun = pendingImageCount > 1 ? 'them' : 'it'
    showConfirmation(
      'Unsaved Images',
      `You have ${pendingImageCount} ${noun} selected but not uploaded yet. Save the trade and upload ${pronoun} now?`,
      () => handleSubmit({ imagesAcknowledged: true }),
      null
    )
    return
  }

  loading.value = true

  try {
    // Check for trade blocking if user has Pro access and it's a new trade
    if (!isEdit.value && hasProAccess.value) {
      const blockStatus = await checkTradeBlocking()
      if (blockStatus.shouldBlock) {
        return
      }
    }

    // Calculate values from executions if they exist
    let calculatedQuantity = parseFloat(form.value.quantity) || 0
    let calculatedEntryTime = form.value.entryTime
    let calculatedExitTime = form.value.exitTime
    let calculatedEntryPrice = parseFloat(form.value.entryPrice) || 0
    let calculatedExitPrice = parseNullableNumber(form.value.exitPrice)
    // Commission/fees: positive = fee paid, negative = rebate received
    let calculatedCommission = (parseFloat(form.value.entryCommission) || 0) + (parseFloat(form.value.exitCommission) || 0)
    let calculatedFees = parseFloat(form.value.fees) || 0

    const processedExecutions = form.value.executions && form.value.executions.length > 0
      ? form.value.executions.map(exec => {
          // Check if this is a grouped execution (has entryPrice/exitPrice/entryTime) or individual fill
          // IMPORTANT: This check must match the check in loadTrade (line 1668) to ensure consistency
          if (exec.entryPrice !== undefined || exec.exitPrice !== undefined || exec.entryTime !== undefined) {
            // Grouped format - keep entry/exit fields
            // Convert times from user's local timezone to UTC
            // Derive side: prefer exec.side (long/short), fall back to mapping exec.action (buy->long, sell->short)
            const execSideValue = exec.side || (exec.action === 'buy' ? 'long' : exec.action === 'sell' ? 'short' : '')
            return {
              ...exec,
              side: execSideValue,
              quantity: parseFloat(exec.quantity),
              entryPrice: parseFloat(exec.entryPrice),
              exitPrice: parseNullableNumber(exec.exitPrice),
              entryTime: toUTC(exec.entryTime),
              exitTime: exec.exitTime ? toUTC(exec.exitTime) : null,
              commission: parseFloat(exec.commission) || 0,  // Can be negative for rebates
              fees: parseFloat(exec.fees) || 0,  // Can be negative for rebates
              pnl: exec.pnl != null ? parseFloat(exec.pnl) : null,
              stopLoss: exec.stopLoss && exec.stopLoss !== '' ? parseFloat(exec.stopLoss) : null,
              takeProfit: exec.takeProfit && exec.takeProfit !== '' ? parseFloat(exec.takeProfit) : null,
              takeProfitTargets: (() => {
                const targets = [];
                // Include TP1 with quantity if both price and quantity are set
                if (exec.takeProfit && exec.takeProfit !== '') {
                  targets.push({
                    price: parseFloat(exec.takeProfit),
                    shares: exec.takeProfitQty ? parseInt(exec.takeProfitQty) : null
                  });
                }
                // Add TP2+ from takeProfitTargets array
                const additionalTargets = (exec.takeProfitTargets || []).filter(t => t.price != null && t.price !== '').map(t => ({
                  price: parseFloat(t.price),
                  shares: t.shares ? parseInt(t.shares) : null
                }));
                targets.push(...additionalTargets);
                return targets;
              })()
            }
          } else {
            // Individual fill format - keep action/price/datetime
            // Normalize action to 'buy' or 'sell' (same logic as loadTrade)
            let action = exec.action || exec.side || ''
            if (action === 'long') action = 'buy'
            if (action === 'short') action = 'sell'

            // Convert datetime from user's local timezone to UTC
            return {
              ...exec,
              action: action,
              quantity: parseFloat(exec.quantity),
              price: parseFloat(exec.price),
              datetime: toUTC(exec.datetime),
              commission: parseFloat(exec.commission) || 0,  // Can be negative for rebates
              fees: parseFloat(exec.fees) || 0,  // Can be negative for rebates
              pnl: exec.pnl != null ? parseFloat(exec.pnl) : null,
              stopLoss: exec.stopLoss && exec.stopLoss !== '' ? parseFloat(exec.stopLoss) : null,
              takeProfit: exec.takeProfit && exec.takeProfit !== '' ? parseFloat(exec.takeProfit) : null,
              takeProfitTargets: (() => {
                const targets = [];
                // Include TP1 with quantity if both price and quantity are set
                if (exec.takeProfit && exec.takeProfit !== '') {
                  targets.push({
                    price: parseFloat(exec.takeProfit),
                    shares: exec.takeProfitQty ? parseInt(exec.takeProfitQty) : null
                  });
                }
                // Add TP2+ from takeProfitTargets array
                const additionalTargets = (exec.takeProfitTargets || []).filter(t => t.price != null && t.price !== '').map(t => ({
                  price: parseFloat(t.price),
                  shares: t.shares ? parseInt(t.shares) : null
                }));
                targets.push(...additionalTargets);
                return targets;
              })()
            }
          }
        })
      : undefined

    // If we have executions, calculate summary values from them
    if (processedExecutions && processedExecutions.length > 0) {
      // Check if we have grouped executions (with entryPrice/exitPrice/entryTime) or individual fills
      // IMPORTANT: This check must match the check above to ensure consistency
      const hasGroupedExecutions = processedExecutions.some(e => e.entryPrice !== undefined || e.exitPrice !== undefined || e.entryTime !== undefined)

      if (hasGroupedExecutions) {
        // For grouped executions, calculate weighted average stop loss/take profit from executions
        // and set at trade level (backend ignores execution updates from non-imports)
        const executionsWithStopLoss = processedExecutions.filter(e => e.stopLoss !== null && e.stopLoss !== undefined);
        const executionsWithTakeProfit = processedExecutions.filter(e => e.takeProfit !== null && e.takeProfit !== undefined);

        // The executions are the only visible stop/target inputs in grouped
        // mode, so a value cleared there is cleared on the trade as well
        // instead of falling back to a hidden top-level copy.
        if (executionsWithStopLoss.length > 0) {
          const totalQty = executionsWithStopLoss.reduce((sum, e) => sum + e.quantity, 0);
          const weightedStopLoss = executionsWithStopLoss.reduce((sum, e) => sum + (e.stopLoss * e.quantity), 0) / totalQty;
          form.value.stopLoss = weightedStopLoss;
        } else {
          form.value.stopLoss = null;
        }

        if (executionsWithTakeProfit.length > 0) {
          const totalQty = executionsWithTakeProfit.reduce((sum, e) => sum + e.quantity, 0);
          const weightedTakeProfit = executionsWithTakeProfit.reduce((sum, e) => sum + (e.takeProfit * e.quantity), 0) / totalQty;
          form.value.takeProfit = weightedTakeProfit;
        } else {
          form.value.takeProfit = null;
        }

        // Handle grouped executions (round-trip sub-trades)
        // Total quantity is sum of ALL execution quantities
        calculatedQuantity = processedExecutions.reduce((sum, exec) => sum + exec.quantity, 0)

        // Total commission and fees from all executions (can be negative for rebates)
        calculatedCommission = processedExecutions.reduce((sum, exec) => sum + (exec.commission || 0), 0)
        calculatedFees = processedExecutions.reduce((sum, exec) => sum + (exec.fees || 0), 0)

        // For grouped executions, use the first execution's entry time
        calculatedEntryTime = processedExecutions[0].entryTime

        // For exit time, use the latest exit time (if any)
        const executionsWithExit = processedExecutions.filter(e => e.exitTime)
        if (executionsWithExit.length > 0) {
          const sortedByExitTime = [...executionsWithExit].sort((a, b) =>
            new Date(b.exitTime) - new Date(a.exitTime)
          )
          calculatedExitTime = sortedByExitTime[0].exitTime
        }

        // Entry price is weighted average of all entry prices
        const totalEntryValue = processedExecutions.reduce((sum, exec) => sum + (exec.entryPrice * exec.quantity), 0)
        calculatedEntryPrice = totalEntryValue / calculatedQuantity

        // Exit price is weighted average of exit prices (if any)
        if (executionsWithExit.length > 0) {
          const totalExitValue = executionsWithExit.reduce((sum, exec) => sum + (exec.exitPrice * exec.quantity), 0)
          const totalExitQty = executionsWithExit.reduce((sum, exec) => sum + exec.quantity, 0)
          calculatedExitPrice = totalExitValue / totalExitQty
        }
      } else {
        // Handle individual fill format
        // Entry time is earliest execution
        const sortedByTime = [...processedExecutions].sort((a, b) =>
          new Date(a.datetime) - new Date(b.datetime)
        )
        calculatedEntryTime = sortedByTime[0].datetime

        // Determine which action is entry vs exit based on trade side
        // For LONG trades: buy = entry, sell = exit
        // For SHORT trades: sell = entry, buy = exit
        const tradeSide = form.value.side
        const entryAction = tradeSide === 'short' ? 'sell' : 'buy'
        const exitAction = tradeSide === 'short' ? 'buy' : 'sell'

        // Entry price is weighted average of entry executions
        const entryExecutions = processedExecutions.filter(e => e.action === entryAction)
        const exitExecutions = processedExecutions.filter(e => e.action === exitAction)

        let totalEntryQty = 0
        let totalExitQty = 0

        if (entryExecutions.length > 0) {
          const totalEntryValue = entryExecutions.reduce((sum, exec) => sum + (exec.price * exec.quantity), 0)
          totalEntryQty = entryExecutions.reduce((sum, exec) => sum + exec.quantity, 0)
          calculatedEntryPrice = totalEntryValue / totalEntryQty
        }

        if (exitExecutions.length > 0) {
          const totalExitValue = exitExecutions.reduce((sum, exec) => sum + (exec.price * exec.quantity), 0)
          totalExitQty = exitExecutions.reduce((sum, exec) => sum + exec.quantity, 0)
          calculatedExitPrice = totalExitValue / totalExitQty
        }

        // Calculate net position (entry qty - exit qty)
        const netPosition = totalEntryQty - totalExitQty

        // Only set exit time if position is fully closed (net position is 0)
        // For partial exits, the trade remains open
        if (totalExitQty > 0 && netPosition <= 0) {
          // Fully closed - set exit time to latest execution
          calculatedExitTime = sortedByTime[sortedByTime.length - 1].datetime
          // Quantity is the total entry quantity (what was traded). A broker
          // close-only trade has no entry fills, so its size is what closed.
          calculatedQuantity = totalEntryQty > 0 ? totalEntryQty : totalExitQty
        } else {
          // Open position (no exits or partial exits)
          calculatedExitTime = null
          calculatedExitPrice = null
          // Quantity is the NET position (what is still held)
          calculatedQuantity = netPosition > 0 ? netPosition : totalEntryQty
        }

        // Total commission and fees from all executions (can be negative for rebates)
        calculatedCommission = processedExecutions.reduce((sum, exec) => sum + (exec.commission || 0), 0)
        calculatedFees = processedExecutions.reduce((sum, exec) => sum + (exec.fees || 0), 0)
      }
    }

    // Derive side from first execution if main form side is empty (grouped executions mode)
    const derivedSide = form.value.side || (form.value.executions.length > 0 ? form.value.executions[0].side : '')

    // Convert times from user's local timezone to UTC
    // (execution times are already converted above in processedExecutions)
    // For simple trades without executions, times come from form values which need conversion
    const hasExecutions = processedExecutions && processedExecutions.length > 0
    const finalEntryTime = hasExecutions ? calculatedEntryTime : toUTC(calculatedEntryTime)
    const finalExitTime = hasExecutions ? calculatedExitTime : (calculatedExitTime ? toUTC(calculatedExitTime) : null)

    const excursion_source = {
      ...form.value, entry_price: calculatedEntryPrice, quantity: calculatedQuantity,
      side: derivedSide
    }
    const tradeData = {
      symbol: form.value.symbol,
      side: derivedSide,
      instrumentType: form.value.instrumentType,
      originalCurrency: (form.value.originalCurrency || 'USD').toUpperCase(),
      entryTime: finalEntryTime,
      exitTime: finalExitTime || null,
      // A synced close-only trade has no known entry price. Editing its
      // strategy or tags must not require inventing one, so send null and the
      // server leaves the entry as it is.
      entryPrice: isEdit.value && !(calculatedEntryPrice > 0) ? null : calculatedEntryPrice,
      exitPrice: calculatedExitPrice,
      quantity: calculatedQuantity,
      commission: calculatedCommission,
      fees: calculatedFees,
      mae: excursionInputToDollars(form.value.mae, excursion_source),
      mfe: excursionInputToDollars(form.value.mfe, excursion_source),
      postExitMae: excursionInputToDollars(form.value.postExitMae, excursion_source),
      postExitMfe: excursionInputToDollars(form.value.postExitMfe, excursion_source),
      postExitWindowOverrideMinutes: form.value.postExitWindowOverrideMinutes ? parseInt(form.value.postExitWindowOverrideMinutes, 10) : null,
      confidence: normalizeConfidence(form.value.confidence),
      broker: form.value.broker || '',
      account_identifier: form.value.account_identifier || '',
      strategy: form.value.strategy || '',
      setup: form.value.setup || '',
      notes: form.value.notes || '',
      isPublic: form.value.isPublic || false,
      tags: Array.isArray(selectedTags.value) ? [...selectedTags.value] : [],
      // Risk management fields
      stopLoss: form.value.stopLoss && form.value.stopLoss !== '' ? parseFloat(form.value.stopLoss) : null,
      takeProfit: form.value.takeProfit && form.value.takeProfit !== '' ? parseFloat(form.value.takeProfit) : null,
      takeProfitTargets: (() => {
        // Grouped executions are the only visible target inputs, so the
        // trade-level set is built from them (deduplicated by price and
        // quantity, as the server does when it aggregates on update).
        if (hasGroupedExecutions.value && processedExecutions) {
          const seen = new Set();
          const targets = processedExecutions
            .flatMap(e => e.takeProfitTargets || [])
            .filter(t => {
              const key = `${t.price}-${t.shares}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            });
          console.log('[TRADE FORM] Submitting takeProfitTargets from grouped executions:', targets);
          return targets;
        }
        // Default: form-level (no executions or individual fills)
        const targets = [];
        if (form.value.takeProfit && form.value.takeProfit !== '') {
          targets.push({
            price: parseFloat(form.value.takeProfit),
            shares: form.value.takeProfitQty ? parseInt(form.value.takeProfitQty) : null
          });
        }
        const additionalTargets = (form.value.takeProfitTargets || []).filter(t => t.price != null && t.price !== '').map(t => ({
          price: parseFloat(t.price),
          shares: t.shares ? parseInt(t.shares) : null
        }));
        targets.push(...additionalTargets);
        console.log('[TRADE FORM] Submitting takeProfitTargets:', targets);
        return targets;
      })(),
      manualTargetHitFirst: form.value.manualTargetHitFirst || null,
      // Options-specific fields (only send if option type)
      underlyingSymbol: form.value.instrumentType === 'option' ? form.value.underlyingSymbol : null,
      optionType: form.value.instrumentType === 'option' ? form.value.optionType : null,
      strikePrice: form.value.instrumentType === 'option' && form.value.strikePrice ? parseFloat(form.value.strikePrice) : null,
      expirationDate: form.value.instrumentType === 'option' ? form.value.expirationDate : null,
      contractSize: form.value.instrumentType === 'option' && form.value.contractSize ? parseInt(form.value.contractSize) : null,
      // Futures-specific fields (only send if future type)
      underlyingAsset: form.value.instrumentType === 'future' ? form.value.underlyingAsset : null,
      contractMonth: form.value.instrumentType === 'future' && form.value.contractMonth ? form.value.contractMonth : null,
      contractYear: form.value.instrumentType === 'future' && form.value.contractYear ? parseInt(form.value.contractYear) : null,
      tickSize: form.value.instrumentType === 'future' && form.value.tickSize ? parseFloat(form.value.tickSize) : null,
      pointValue: form.value.instrumentType === 'future' && form.value.pointValue ? parseFloat(form.value.pointValue) : null,
      // Executions array
      executions: processedExecutions
    }

    console.log('[TRADE FORM] form.value.contractMonth:', form.value.contractMonth)
    console.log('[TRADE FORM] Submitting trade data:', JSON.stringify(tradeData, null, 2))

    if (isEdit.value) {
      await tradesStore.updateTrade(route.params.id, tradeData)
      await tradesStore.fetchTrades()
      await tradesStore.fetchAnalytics()

      // Add new values to lists if not already present
      if (tradeData.strategy && !strategiesList.value.includes(tradeData.strategy)) {
        strategiesList.value.push(tradeData.strategy)
      }
      if (tradeData.setup && !setupsList.value.includes(tradeData.setup)) {
        setupsList.value.push(tradeData.setup)
      }
      if (tradeData.broker && !brokersList.value.includes(tradeData.broker)) {
        brokersList.value.push(tradeData.broker)
      }

      // Flush any pending images that were selected but not explicitly uploaded.
      let imageFlushError = null
      if (imageUploadRef.value && imageUploadRef.value.selectedFiles.length > 0) {
        try {
          const imageResult = await imageUploadRef.value.flushPendingImages(route.params.id)
          if (!imageResult.success) {
            imageFlushError = 'Trade saved, but images failed to upload.'
          }
        } catch (err) {
          console.error('[TRADE FORM] Image flush error on update:', err)
          imageFlushError = 'Trade saved, but images failed to upload.'
        }
      }

      if (imageFlushError) {
        showError('Partial Save', imageFlushError)
      } else {
        showSuccess('Success', 'Trade updated successfully')
      }
      trackTradeAction('update', {
        side: tradeData.side,
        broker: tradeData.broker,
        strategy: tradeData.strategy,
        notes: !!tradeData.notes
      })
      // If edit was opened from trade detail, use real history back to avoid duplicate detail entries.
      const fromQuery = route.query.from
      const cameFromTradeDetail = fromQuery === 'trade-detail' || (Array.isArray(fromQuery) && fromQuery.includes('trade-detail'))

      if (cameFromTradeDetail && window.history.length > 1) {
        router.back()
      } else {
        router.replace(`/trades/${route.params.id}`)
      }
    } else {
      // Analyze for revenge trading before creating (non-blocking)
      if (hasProAccess.value) {
        analyzeForRevengeTrading(tradeData, { record: true }).catch(err => {
          console.warn('Revenge trading analysis failed, continuing with trade creation:', err)
        })
      }
      const newTrade = await tradesStore.createTrade(tradeData)
      await tradesStore.fetchTrades()
      await tradesStore.fetchAnalytics()

      // Add new values to lists if not already present
      if (tradeData.strategy && !strategiesList.value.includes(tradeData.strategy)) {
        strategiesList.value.push(tradeData.strategy)
      }
      if (tradeData.setup && !setupsList.value.includes(tradeData.setup)) {
        setupsList.value.push(tradeData.setup)
      }
      if (tradeData.broker && !brokersList.value.includes(tradeData.broker)) {
        brokersList.value.push(tradeData.broker)
      }

      // Flush pending charts and images (non-blocking)
      const uploadErrors = []
      if (chartUploadRef.value && chartUploadRef.value.pendingCharts.length > 0) {
        try {
          const chartResults = await chartUploadRef.value.flushPendingCharts(newTrade.id)
          const failedCharts = chartResults.filter(r => !r.success).length
          if (failedCharts > 0) {
            uploadErrors.push(`${failedCharts} chart${failedCharts > 1 ? 's' : ''} failed to upload`)
          }
        } catch (err) {
          console.error('[TRADE FORM] Chart flush error:', err)
          uploadErrors.push('Charts failed to upload')
        }
      }
      if (imageUploadRef.value && imageUploadRef.value.selectedFiles.length > 0) {
        try {
          const imageResult = await imageUploadRef.value.flushPendingImages(newTrade.id)
          if (!imageResult.success) {
            uploadErrors.push('Images failed to upload')
          }
        } catch (err) {
          console.error('[TRADE FORM] Image flush error:', err)
          uploadErrors.push('Images failed to upload')
        }
      }

      if (uploadErrors.length > 0) {
        showSuccess('Trade Created', 'Trade saved, but ' + uploadErrors.join(' and ') + '. You can add them by editing the trade.')
      } else {
        showSuccess('Success', 'Trade created successfully')
      }
      trackTradeAction('create', {
        side: tradeData.side,
        broker: tradeData.broker,
        strategy: tradeData.strategy,
        notes: !!tradeData.notes
      })
      // Replace the form entry in history so "Back" from detail returns to the prior page.
      router.replace(`/trades/${newTrade.id}`)
    }
  } catch (err) {
    const errorData = err.response?.data
    const serverError = errorData?.error || err.message || 'An unexpected error occurred. Please try again.'
    error.value = serverError
    validationErrors.value = normalizeValidationErrors(errorData)
    showError('Error', error.value)
    nextTick(() => errorRef.value?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
  } finally {
    loading.value = false
  }
}

function handleCancel() {
  if (!isEdit.value) {
    router.push('/trades')
    return
  }
  // If edit was opened from trade detail, use real history back to avoid
  // leaving a duplicate detail entry that traps the detail page's Back arrow.
  const fromQuery = route.query.from
  const cameFromTradeDetail = fromQuery === 'trade-detail' || (Array.isArray(fromQuery) && fromQuery.includes('trade-detail'))

  if (cameFromTradeDetail && window.history.length > 1) {
    router.back()
  } else {
    router.replace(`/trades/${route.params.id}`)
  }
}

function handleImageUploaded(newImages) {
  // Add new images to the local array without reloading the trade
  if (newImages && newImages.length > 0) {
    currentImages.value = [...currentImages.value, ...newImages]
  }
  showSuccess('Images Uploaded', 'Trade images uploaded successfully')
}

function handleImageDeleted(imageId) {
  // Remove the deleted image from the current images array
  currentImages.value = currentImages.value.filter(img => img.id !== imageId)
}

async function handleChartAdded(chart) {
  // Add the new chart to the local charts array without reloading the trade
  if (trade.value) {
    if (!trade.value.charts) {
      trade.value.charts = []
    }
    trade.value.charts.push(chart)
  }
  showSuccess('Chart Added', 'Chart link added successfully')
}

async function handleChartDeleted(chartId) {
  // Remove the deleted chart from the local charts array without reloading the trade
  if (trade.value && trade.value.charts) {
    trade.value.charts = trade.value.charts.filter(c => c.id !== chartId)
  }
}

// Watch for changes to isPublic checkbox
watch(() => form.value.isPublic, async (newValue, oldValue) => {
  // Only trigger if changing from false to true
  if (newValue && !oldValue) {
    // Fetch fresh user data to get current public profile status
    await authStore.fetchUser()

    // Check if user's profile is already public
    const userSettings = authStore.user?.settings || {}
    const isProfilePublic = userSettings.publicProfile || false

    if (!isProfilePublic) {
      // Profile is not public, show modal
      previousIsPublicValue.value = oldValue
      showPublicProfileModal.value = true
    }
  }
})

// Close modal and revert checkbox
function closePublicProfileModal() {
  showPublicProfileModal.value = false
  form.value.isPublic = previousIsPublicValue.value
}

// Enable public profile and close modal
async function enablePublicProfile() {
  try {
    // Update user settings to enable public profile
    await api.put('/settings', { publicProfile: true })

    // Refresh user data to get updated settings
    await authStore.fetchUser()

    showPublicProfileModal.value = false
    showSuccess('Success', 'Your profile is now public')
  } catch (error) {
    console.error('Failed to enable public profile:', error)
    showError('Error', 'Failed to enable public profile. Please try again.')
    // Revert the checkbox
    form.value.isPublic = previousIsPublicValue.value
    showPublicProfileModal.value = false
  }
}

// Check if user has access to behavioral analytics
async function checkProAccess() {
  try {
    const response = await api.get('/features/check/behavioral_analytics')
    hasProAccess.value = response.data.hasAccess
  } catch (error) {
    hasProAccess.value = false
  }
}

// Check if user should be blocked from trading
async function checkTradeBlocking() {
  try {
    const response = await api.get('/behavioral-analytics/trade-block-status')
    const { shouldBlock, reason, alerts, recommendedCoolingPeriod } = response.data.data
    
    if (shouldBlock) {
      tradeBlocked.value = true
      tradeBlockingInfo.value = {
        reason,
        alerts,
        recommendedCoolingPeriod
      }
      return { shouldBlock: true }
    }
    
    return { shouldBlock: false }
  } catch (error) {
    console.error('Error checking trade blocking:', error)
    return { shouldBlock: false }
  }
}

// Analyze trade for revenge trading patterns
// record: true only on submit, so the server stores one alert per save and
// never while the entry time is being edited.
async function analyzeForRevengeTrading(tradeData, { record = false } = {}) {
  try {
    const response = await api.post('/behavioral-analytics/analyze-trade', {
      trade: tradeData,
      record
    })
    
    const analysis = response.data.data
    if (analysis && analysis.alerts && Array.isArray(analysis.alerts) && analysis.alerts.length > 0) {
      const alert = analysis.alerts[0]
      behavioralAlert.value = {
        message: alert.message,
        recommendation: alert.recommendation,
        coolingPeriod: analysis.recommendedCoolingPeriod
      }
    }
  } catch (error) {
    console.error('Error analyzing trade for revenge trading:', error)
  }
}

// Handle cooling period action
function takeCoolingPeriod() {
  showSuccess('Cooling Period', `Taking a ${behavioralAlert.value.coolingPeriod} minute break. Come back refreshed!`)
  router.push('/dashboard')
}

// Acknowledge behavioral alert and continue
function acknowledgeBehavioralAlert() {
  behavioralAlert.value = null
}

// Watch for changes in instrument type to auto-expand more options
watch(() => form.value.instrumentType, (newType) => {
  if (newType === 'option' || newType === 'future') {
    showMoreOptions.value = true
  }
})

// Watch for changes in entry time to trigger revenge trading analysis
watch(() => form.value.entryTime, async (newTime) => {
  if (!isEdit.value && hasProAccess.value && newTime) {
    // Clear previous alerts when entry time changes
    behavioralAlert.value = null

    // Only analyze if we have enough data to calculate patterns
    if (form.value.symbol && form.value.entryPrice && form.value.quantity && form.value.side) {
      // The input holds local time in the user's timezone; send the same UTC
      // instant the submit path sends.
      const tradeData = {
        ...form.value,
        entryTime: toUTC(newTime),
        entryPrice: parseFloat(form.value.entryPrice),
        quantity: parseInt(form.value.quantity)
      }
      await analyzeForRevengeTrading(tradeData)
    }
  }
})

async function fetchLists() {
  try {
    // Fetch strategies list (most-used first) plus per-item usage counts
    const strategiesResponse = await api.get('/trades/strategies')
    strategyUsage.value = strategiesResponse.data.usage || []
    strategiesList.value = orderStrategyNames(strategiesResponse.data.strategies || [])

    // Fetch setups list
    const setupsResponse = await api.get('/trades/setups')
    setupsList.value = orderSetupNames(setupsResponse.data.setups || [])
    setupUsage.value = setupsResponse.data.usage || []

    // Fetch brokers list
    const brokersResponse = await api.get('/trades/brokers')
    brokersList.value = brokersResponse.data.brokers || []

    // Fetch accounts list
    const accountsResponse = await api.get('/trades/accounts')
    accountsList.value = accountsResponse.data.accounts || []
  } catch (error) {
    console.error('Error fetching lists:', error)
  }
}

async function fetchUserSettings() {
  try {
    const response = await api.get('/settings')
    userSettings.value = response.data

    // Set default broker if not editing and default exists
    if (!isEdit.value && userSettings.value.default_broker) {
      form.value.broker = userSettings.value.default_broker
    }
  } catch (error) {
    console.error('Error fetching user settings:', error)
  }
}

function startAddBroker() {
  form.value.broker = ''
  showBrokerInput.value = true
  // Focus the input after a brief delay to allow DOM update
  setTimeout(() => {
    document.getElementById('broker')?.focus()
  }, 100)
}

function handleBrokerInputEnter() {
  const newBroker = form.value.broker.trim()
  if (newBroker) {
    // Add to the list if it's not already there
    if (!brokersList.value.includes(newBroker)) {
      brokersList.value.push(newBroker)
      showSuccess('Added', `Broker "${newBroker}" added`)
    }
    showBrokerInput.value = false
  }
}

function handleBrokerInputBlur() {
  const newBroker = form.value.broker.trim()
  if (newBroker) {
    // Add to the list if it's not already there
    if (!brokersList.value.includes(newBroker)) {
      brokersList.value.push(newBroker)
    }
  }
  showBrokerInput.value = false
}

async function showAccountField() {
  showAdditionalFields.value = true
  await nextTick()
  document.querySelector('[data-trade-account-field]')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  document.querySelector('[data-trade-account-field] button, [data-trade-account-field] input')?.focus({ preventScroll: true })
}

function startAddAccount() {
  form.value.account_identifier = ''
  showAccountInput.value = true
  // Focus the input after a brief delay to allow DOM update
  setTimeout(() => {
    document.getElementById('account_identifier')?.focus()
  }, 100)
}

async function createAccountRecord(identifier) {
  try {
    const accountsStore = useAccountsStore()

    // Check if an account with this identifier already exists (forced fetch so
    // the check never runs against a stale cached list)
    const accounts = (await accountsStore.fetchAccounts({ force: true })) || []
    if (accounts.some(a => a.accountIdentifier === identifier)) {
      console.log('[TRADE FORM] Account record already exists for:', identifier)
      return
    }

    // Store action refreshes the shared accounts cache after creation
    await accountsStore.createAccount({
      accountName: identifier,
      accountIdentifier: identifier,
      broker: form.value.broker || null,
      initialBalance: 0,
      initialBalanceDate: new Date().toISOString().split('T')[0],
      isPrimary: false,
      notes: null
    })
    console.log('[TRADE FORM] Created account record for:', identifier)
  } catch (err) {
    console.log('[TRADE FORM] Account record creation skipped:', err.response?.data?.error || err.message)
  }
}

function handleAccountInputEnter() {
  const newAccount = form.value.account_identifier.trim()
  if (newAccount) {
    // Add to the list if it's not already there
    if (!accountsList.value.includes(newAccount)) {
      accountsList.value.push(newAccount)
      createAccountRecord(newAccount)
      showSuccess('Added', `Account "${newAccount}" added`)
    }
    showAccountInput.value = false
  }
}

function handleAccountInputBlur() {
  const newAccount = form.value.account_identifier.trim()
  if (newAccount) {
    // Add to the list if it's not already there
    if (!accountsList.value.includes(newAccount)) {
      accountsList.value.push(newAccount)
      createAccountRecord(newAccount)
    }
  }
  showAccountInput.value = false
}

function startAddStrategy() {
  form.value.strategy = ''
  showStrategyInput.value = true
  setTimeout(() => {
    document.getElementById('strategy')?.focus()
  }, 100)
}

function handleStrategyInputEnter() {
  const newStrategy = form.value.strategy.trim()
  if (newStrategy) {
    // Add to the list if it's not already there
    if (!strategiesList.value.includes(newStrategy)) {
      strategiesList.value.push(newStrategy)
      showSuccess('Added', `Strategy "${newStrategy}" added`)
    }
    showStrategyInput.value = false
  }
}

function handleStrategyInputBlur() {
  const newStrategy = form.value.strategy.trim()
  if (newStrategy) {
    // Add to the list if it's not already there
    if (!strategiesList.value.includes(newStrategy)) {
      strategiesList.value.push(newStrategy)
    }
  }
  showStrategyInput.value = false
}

function startAddSetup() {
  form.value.setup = ''
  showSetupInput.value = true
  setTimeout(() => {
    document.getElementById('setup')?.focus()
  }, 100)
}

function handleSetupInputEnter() {
  const newSetup = form.value.setup.trim()
  if (newSetup) {
    // Add to the list if it's not already there
    if (!setupsList.value.includes(newSetup)) {
      setupsList.value.push(newSetup)
      showSuccess('Added', `Setup "${newSetup}" added`)
    }
    showSetupInput.value = false
  }
}

function handleSetupInputBlur() {
  const newSetup = form.value.setup.trim()
  if (newSetup) {
    // Add to the list if it's not already there
    if (!setupsList.value.includes(newSetup)) {
      setupsList.value.push(newSetup)
    }
  }
  showSetupInput.value = false
}

// Take Profit Targets management for main form (non-grouped trades)
function addTakeProfitTarget() {
  if (!form.value.takeProfitTargets) {
    form.value.takeProfitTargets = []
  }
  form.value.takeProfitTargets.push({
    price: null,
    shares: null
  })
}

function removeTakeProfitTarget(targetIndex) {
  form.value.takeProfitTargets.splice(targetIndex, 1)
}

// Take Profit Targets management for executions
function addExecutionTakeProfitTarget(executionIndex) {
  if (!form.value.executions[executionIndex].takeProfitTargets) {
    form.value.executions[executionIndex].takeProfitTargets = []
  }
  form.value.executions[executionIndex].takeProfitTargets.push({
    price: null,
    shares: null
  })
}

function removeExecutionTakeProfitTarget(executionIndex, targetIndex) {
  form.value.executions[executionIndex].takeProfitTargets.splice(targetIndex, 1)
}

// New rows default to the current minute; seconds only stay when they came
// from stored data (see datetimeInputStep).
function currentMinuteLocal() {
  return toMinutePrecision(getCurrentTimeLocal())
}

function hasFieldValue(value) {
  return value !== null && value !== undefined && value !== ''
}

function hasTopLevelRiskValues() {
  return hasFieldValue(form.value.stopLoss) ||
    hasFieldValue(form.value.takeProfit) ||
    hasFieldValue(form.value.takeProfitQty) ||
    (form.value.takeProfitTargets || []).length > 0
}

function addExecution() {
  form.value.executions.push({
    action: '',
    quantity: '',
    price: '',
    datetime: currentMinuteLocal(),
    commission: 0,
    fees: 0,
    stopLoss: null,
    takeProfit: null,
    takeProfitQty: null,
    takeProfitTargets: []
  })
}

function addGroupedExecution() {
  const execution = {
    side: form.value.side || '',
    quantity: '',
    entryPrice: '',
    exitPrice: null,
    entryTime: currentMinuteLocal(),
    exitTime: null,
    commission: 0,
    fees: 0,
    stopLoss: null,
    takeProfit: null,
    takeProfitQty: null,
    takeProfitTargets: []
  }

  // The first complete trade replaces the top-level Side/Stop/Target fields,
  // so move what was typed there into the execution the user now sees.
  // Clearing the hidden copies keeps what is saved equal to what is shown.
  if (!hasGroupedExecutions.value && hasTopLevelRiskValues()) {
    execution.stopLoss = form.value.stopLoss
    execution.takeProfit = form.value.takeProfit
    execution.takeProfitQty = form.value.takeProfitQty
    execution.takeProfitTargets = (form.value.takeProfitTargets || []).map(target => ({ ...target }))
    form.value.stopLoss = null
    form.value.takeProfit = null
    form.value.takeProfitQty = null
    form.value.takeProfitTargets = []
  }

  form.value.executions.push(execution)
}

function removeExecution(index) {
  const [removed] = form.value.executions.splice(index, 1)

  // Removing the last complete trade brings the top-level fields back; give
  // them the stop and targets that were on it instead of blank inputs.
  const wasGrouped = removed && (removed.entryPrice !== undefined || removed.exitPrice !== undefined || removed.entryTime !== undefined)
  if (wasGrouped && !hasGroupedExecutions.value && !hasTopLevelRiskValues()) {
    form.value.stopLoss = removed.stopLoss ?? null
    form.value.takeProfit = removed.takeProfit ?? null
    form.value.takeProfitQty = removed.takeProfitQty ?? null
    form.value.takeProfitTargets = (removed.takeProfitTargets || []).map(target => ({ ...target }))
    if (!form.value.side && removed.side) form.value.side = removed.side
  }
}

// Instrument Template Functions
async function fetchInstrumentTemplates() {
  try {
    const [futuresRes, optionsRes] = await Promise.all([
      api.get('/instrument-templates', { params: { instrument_type: 'future' } }),
      api.get('/instrument-templates', { params: { instrument_type: 'option' } })
    ])
    console.log('[Templates] Futures response:', futuresRes.data)
    console.log('[Templates] Options response:', optionsRes.data)
    futuresTemplates.value = futuresRes.data.templates || []
    optionsTemplates.value = optionsRes.data.templates || []
    console.log('[Templates] Loaded:', { futures: futuresTemplates.value.length, options: optionsTemplates.value.length })
  } catch (err) {
    console.error('[Templates] Failed to fetch instrument templates:', err)
  }
}

function applyFuturesTemplate() {
  if (!selectedFuturesTemplate.value) return
  const template = futuresTemplates.value.find(t => t.id === selectedFuturesTemplate.value)
  if (template) {
    form.value.underlyingAsset = template.underlying_asset || ''
    form.value.tickSize = template.tick_size || null
    form.value.pointValue = template.point_value || null
    form.value.contractMonth = template.contract_month || ''
    form.value.contractYear = template.contract_year || null
    if (template.symbol) {
      form.value.symbol = template.symbol
    }
  }
  selectedFuturesTemplate.value = ''
}

function applyOptionsTemplate() {
  if (!selectedOptionsTemplate.value) return
  const template = optionsTemplates.value.find(t => t.id === selectedOptionsTemplate.value)
  console.log('[Templates] Applying options template:', template)
  if (template) {
    form.value.underlyingSymbol = template.underlying_symbol || ''
    form.value.optionType = template.option_type || ''
    form.value.contractSize = template.contract_size || 100
    console.log('[Templates] Set values:', {
      underlyingSymbol: form.value.underlyingSymbol,
      optionType: form.value.optionType,
      contractSize: form.value.contractSize
    })
    if (template.symbol) {
      form.value.symbol = template.symbol
    }
  }
  selectedOptionsTemplate.value = ''
}

async function saveFuturesTemplate() {
  if (!newFuturesTemplateName.value.trim()) return
  savingTemplate.value = true
  try {
    const response = await api.post('/instrument-templates', {
      name: newFuturesTemplateName.value.trim(),
      instrument_type: 'future',
      symbol: form.value.symbol || null,
      underlying_asset: form.value.underlyingAsset || null,
      tick_size: form.value.tickSize || null,
      point_value: form.value.pointValue || null,
      contract_month: form.value.contractMonth || null,
      contract_year: form.value.contractYear || null
    })
    futuresTemplates.value.push(response.data.template)
    showSaveFuturesTemplateModal.value = false
    newFuturesTemplateName.value = ''
    showSuccess('Template Saved', 'Futures template saved successfully')
  } catch (err) {
    showError('Save Failed', err.response?.data?.message || 'Failed to save template')
  } finally {
    savingTemplate.value = false
  }
}

async function saveOptionsTemplate() {
  if (!newOptionsTemplateName.value.trim()) return
  savingTemplate.value = true
  try {
    const response = await api.post('/instrument-templates', {
      name: newOptionsTemplateName.value.trim(),
      instrument_type: 'option',
      symbol: form.value.symbol || null,
      underlying_symbol: form.value.underlyingSymbol || null,
      option_type: form.value.optionType || null,
      contract_size: form.value.contractSize || 100
    })
    optionsTemplates.value.push(response.data.template)
    showSaveOptionsTemplateModal.value = false
    newOptionsTemplateName.value = ''
    showSuccess('Template Saved', 'Options template saved successfully')
  } catch (err) {
    showError('Save Failed', err.response?.data?.message || 'Failed to save template')
  } finally {
    savingTemplate.value = false
  }
}

async function deleteTemplate(id, type) {
  deletingTemplateId.value = id
  try {
    await api.delete(`/instrument-templates/${id}`)
    if (type === 'future') {
      futuresTemplates.value = futuresTemplates.value.filter(t => t.id !== id)
    } else {
      optionsTemplates.value = optionsTemplates.value.filter(t => t.id !== id)
    }
    showSuccess('Template Deleted', 'Template deleted successfully')
  } catch (err) {
    showError('Delete Failed', err.response?.data?.message || 'Failed to delete template')
  } finally {
    deletingTemplateId.value = null
  }
}

onMounted(async () => {
  refreshHiddenItems()
  refreshStrategyOrder()
  refreshSetupOrder()
  await checkProAccess()
  await fetchLists()
  await fetchUserSettings()
  await fetchInstrumentTemplates()

  if (isEdit.value) {
    loadTrade()
  } else {
    // Set default entry time in user's timezone
    form.value.entryTime = currentMinuteLocal()

    // Check for trade blocking on new trades
    if (hasProAccess.value) {
      await checkTradeBlocking()
    }
  }
})
</script>
