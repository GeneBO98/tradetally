<template>
  <section class="ph-no-capture ph-mask space-y-4 text-sm text-gray-900 dark:text-gray-100 tabular-nums" aria-label="What-If Simulator"
    data-tour="what-if-simulator" :data-tour-empty="!data?.ready">
    <section class="card-dense card-dense-body space-y-3" aria-label="Strategy">
      <StrategyImport :current="anyRuleActive ? portable : null" @apply="applyStrategy" />
      <a v-if="anyRuleActive" :href="downloadUrl" download="tradetally-strategy.json" class="btn-secondary btn-sm">
        Download active rules
      </a>
      <div v-if="strategy" class="flex flex-wrap items-center gap-2" role="status">
        <strong class="break-all">{{ strategy.name }}</strong>
        <span v-for="key in strategy.signals" :key="key" class="badge-primary">{{ signalLabels[key] }}</span>
        <span v-if="paired" class="badge-primary">{{ strategy.stop_loss_percent }}% stop · {{ strategy.take_profit_percent }}% target</span>
        <span v-if="strategy.entry_side" class="badge-primary">{{ strategy.entry_side }} only</span>
        <span v-if="strategy.entry_start" class="badge-primary">{{ strategy.entry_start }}–{{ strategy.entry_end }} local</span>
        <button v-if="hasEntry" type="button" class="btn-secondary btn-sm" @click="clearEntry">Remove entry filters</button>
      </div>
    </section>

    <p v-if="initialLoading" role="status" class="text-data-secondary flex items-center justify-center gap-2 py-8">
      <span class="spinner spinner-sm"></span> Replaying your trades…
    </p>
    <div v-else-if="error && !data" class="callout-danger flex items-center justify-between gap-3" role="alert">
      Couldn’t load the simulation. <button type="button" class="btn-link" @click="load">Retry</button>
    </div>
    <div v-else-if="!data?.ready" class="card card-body text-center" role="status">
      <h3 class="heading-card">Need a few more closed trades</h3>
      <p class="text-data-secondary mt-2">
        The simulator needs at least 5 closed trades to replay your history. We found {{ data?.trade_count ?? 0 }} matching your filters. Try clearing a filter or widening the date range.
      </p>
    </div>

    <div v-else class="space-y-4 transition-opacity" :class="{ 'opacity-70': refreshing }">
      <div v-if="error" class="callout-danger flex items-center justify-between gap-3" role="alert">
        Couldn’t refresh the simulation — showing your previous results. <button type="button" class="btn-link" @click="load">Retry</button>
      </div>
      <section class="card-dense card-dense-body space-y-3" aria-label="Replay results" data-testid="simulator-verdict">
        <div class="grid grid-cols-2 gap-3 md:grid-cols-4" aria-live="polite" :aria-busy="refreshing">
          <div v-for="kpi in kpis" :key="kpi.label" class="min-w-0 space-y-1">
            <h3 class="heading-sub">{{ kpi.label }}</h3>
            <p class="stat-value stat-value-sm break-words" :class="tone(kpi.value)">{{ kpi.text }}</p>
            <p class="text-data-secondary">{{ kpi.detail }}</p>
            <span v-if="kpi.flipped" class="badge-success">Flips Profitable!</span>
          </div>
        </div>
        <div v-if="strategyNotice" :class="strategyNotice.toneClass" role="status">
          <p class="font-semibold">{{ strategyNotice.headline }}</p>
          <p class="text-sm opacity-90">{{ strategyNotice.detail }}</p>
        </div>
        <p v-if="data.signal_coverage" class="text-data-secondary">
          {{ data.signal_coverage.matched }} of {{ data.signal_coverage.eligible }} eligible entries matched all signals.
          <span v-if="data.signal_coverage.missing">{{ data.signal_coverage.missing }} skipped for unavailable signals. Open Trade Replay to populate available stock sessions.</span>
        </p>
        <p v-if="hasEntry" class="text-data-secondary">
          {{ data.trade_count - summary.trades_removed }} of {{ data.trade_count }} trades kept.
          Single-rule comparisons and typical win and loss amounts use the full selected history.
        </p>
        <div v-if="paired && data.exit_scenarios" class="space-y-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <h3 class="heading-sub">Which price was reached first?</h3>
          <div class="overflow-x-auto">
            <table class="w-full whitespace-nowrap text-right">
              <thead class="table-head">
                <tr>
                  <th class="table-th px-3 py-2 text-left">If both hit</th>
                  <th class="table-th px-3 py-2">Evaluated / kept</th>
                  <th class="table-th px-3 py-2">Both hit</th>
                  <th class="table-th px-3 py-2">Stops</th>
                  <th class="table-th px-3 py-2">Targets</th>
                  <th class="table-th px-3 py-2">Net P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in pairedRows" :key="row.label" class="border-t border-gray-200 dark:border-gray-700">
                  <th scope="row" class="table-th px-3 py-2 text-left">{{ row.label }}</th>
                  <td>{{ row.evaluated }} / {{ row.evaluated + row.unscored }}</td>
                  <td>{{ row.both }}</td><td>{{ row.stops }}</td><td>{{ row.targets }}</td>
                  <td class="pl-4 font-semibold">{{ money(row.simulated_pnl) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="strategy.candle_replay" class="text-data-secondary">{{ pairedRows[0].candle_resolved }} stop-first exits resolved by one-minute candles. Remaining exits use excursion estimates.</p>
          <p class="text-data-secondary">Stock MAE and MFE estimate price moves during each recorded trade. If both levels were touched, the order is unknown. Each replay applies daily rules at recorded close times and assumes fills at the levels with original costs and no slippage.</p>
          <p v-if="pairedRows.some(row => row.unscored)" class="callout-warning">Unevaluated trades keep their recorded P&amp;L and still count toward daily limits. Paired exits require stock trades with a known direction, position size, one execution record at most and either a resolved candle touch or both excursions.</p>
        </div>
        <p v-if="stopBreakdown" class="text-data-secondary">{{ stopBreakdown }}</p>
        <p v-if="isHindsightStop || isUpperBound" class="text-xs text-yellow-800 dark:text-yellow-300">
          <strong class="mr-1">Best case.</strong>
          <template v-if="isHindsightStop">
            {{ hasMaeCoverage ? 'Intraday stop-outs are off.' : 'Intraday data is missing for winners.' }}
            Some winners may have hit the stop before recovering.
          </template>
          <span v-if="isUpperBound" :class="{ 'ml-1': isHindsightStop }">We can’t verify whether the exit triggered before the trade peaked.</span>
        </p>
        <p v-if="hindsightRules.length" class="text-xs text-yellow-800 dark:text-yellow-300" data-testid="hindsight-note">
          <strong class="mr-1">Hindsight.</strong>
          {{ hindsightRules.join(' and ') }} {{ hindsightRules.length === 1 ? 'is' : 'are' }} picked with hindsight on these same trades, so new trades will likely gain less.
        </p>
        <section v-if="bestPlan && (!bestPlan.available || !planApplied)" aria-labelledby="plan-title"
          class="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <div class="min-w-0 flex-1 basis-52">
            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <h3 id="plan-title" class="heading-sub">{{ planTitle }}</h3>
              <template v-if="bestPlan.available">
                <strong :class="tone(bestPlan.delta_pnl)">{{ signed(bestPlan.delta_pnl) }} vs. actual</strong>
                <span class="text-data-secondary">{{ planLabels.join(' · ') }}</span>
                <span v-if="planHasStop && summary.total_winners" class="text-data-secondary">
                  (stops checked on {{ summary.mae_covered_winners }}/{{ summary.total_winners }} winners)
                </span>
              </template>
              <span v-else class="text-data-secondary">No tested plan beat your actual P&amp;L.</span>
            </div>
            <p v-if="bestPlan.available" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Picked with hindsight on these same trades, so new trades will likely gain less.
            </p>
            <p v-if="bestPlan.available && exitActive" class="text-xs">Applying this plan restores your recorded exits.</p>
            <p v-if="bestPlan.stop_excluded_for_low_mae" class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Plan search excluded stops because fewer than 20% of your winners have intraday data.
            </p>
          </div>
          <button v-if="bestPlan.available" type="button" class="btn-secondary btn-sm" @click="applyPlan">Apply plan</button>
        </section>
      </section>

      <div class="grid gap-4 lg:grid-cols-2">
        <section class="card-dense card-dense-body @container min-w-0" aria-labelledby="rules-title">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <h3 id="rules-title" class="heading-card">Rules</h3>
              <span role="status" class="inline-flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400"
                :class="refreshing ? 'opacity-100' : 'opacity-0'">
                <template v-if="refreshing"><span class="spinner spinner-xs"></span> Updating…</template>
              </span>
            </div>
            <div class="segmented" role="group" aria-label="Rule presets">
              <button v-for="(label, key) in presets" :key="key" type="button" class="segment"
                :class="{ 'segment-active': activePreset === key }"
                :aria-pressed="activePreset === key" @click="preset(key)">{{ label }}</button>
            </div>
          </div>
          <p class="text-data-secondary my-2">Each amount is that rule on its own, not added to the others. Select an amount to test only that rule.</p>
          <div class="divide-y divide-gray-100 dark:divide-gray-700">
            <div v-for="{ rule, impact } in ruleRows" :key="rule.key" class="grid grid-cols-[1fr_auto] items-center gap-x-2 py-1.5 @lg:grid-cols-[auto_1fr_auto]">
              <label class="flex min-h-9 cursor-pointer items-center gap-2 font-medium" :title="rule.help(limits[rule.limitKey || rule.key])">
                <input v-model="enabled[rule.key]" class="peer sr-only" type="checkbox" role="switch"
                  :aria-label="rule.label" :aria-describedby="rule.key + '-help'" @change="trackRuleChange(rule.limitKey || rule.key)" />
                <span aria-hidden="true" class="switch-track shrink-0"></span>
                <span>{{ rule.label }}</span>
                <span v-if="rule.hindsight" class="badge-warning">Hindsight</span>
              </label>
              <button v-if="impact" type="button" class="btn-link col-start-2 row-start-1 min-h-9 justify-end gap-1.5 text-right @lg:col-start-3"
                :aria-label="'Test only ' + rule.label + ' ' + (impact.setting || '') + ', ' + signed(impact.delta)"
                :title="[impact.setting, impact.impactNote].filter(Boolean).join(' · ')"
                @click="isolateRule(rule.key)">
                <span v-if="impact === topImpact" class="badge-success hidden @sm:inline-flex">Top rule</span>
                <span class="underline decoration-dotted underline-offset-4" :class="tone(impact.delta) || 'text-gray-500 dark:text-gray-400'">{{ signed(impact.delta) }}</span>
              </button>
              <p :id="rule.key + '-help'" class="col-span-full text-xs text-gray-600 dark:text-gray-400"
                :class="{ 'sr-only': rule.values }">
                {{ rule.help(limits[rule.limitKey || rule.key]) }}
                <template v-if="rule.key === 'skipSameSymbolAfterLoss' && data.profile?.dominant_symbol_share_pct >= 85">
                  On a single-symbol account, this works like stopping after your first loss of the day.
                </template>
              </p>
              <span v-if="rule.values && !enabled[rule.key] && impact" class="col-span-full text-xs text-gray-500 dark:text-gray-400 @lg:col-span-1 @lg:col-start-2 @lg:row-start-1">
                {{ impact.setting }}
              </span>
              <div v-if="rule.values" v-show="enabled[rule.key]"
                class="col-span-full flex min-w-0 flex-wrap items-center gap-2"
                :class="rule.key === 'stopCapMultiplier' ? '@2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1' : '@lg:col-span-1 @lg:col-start-2 @lg:row-start-1'">
                <div v-if="rule.key === 'stopCapMultiplier'" class="segmented" role="group" aria-label="Stop cap mode">
                  <button v-for="(label, mode) in stopModes" :key="mode" type="button" class="segment"
                    :class="{ 'segment-active': stopCapMode === mode }"
                    :aria-pressed="stopCapMode === mode" @click="changeStopMode(mode)">{{ label }}</button>
                </div>
                <BaseSelect v-model="limits[rule.limitKey || rule.key]" :options="rule.values.map(value => ({ value, label: optionLabel(rule, value) }))"
                  size="sm" auto-width :searchable="false" class="min-w-0" :aria-label="rule.label + ' limit'" :disabled="!enabled[rule.key]"
                  @change="trackRuleChange(rule.limitKey || rule.key)" />
              </div>
              <label v-if="rule.key === 'stopCapMultiplier' && hasMaeCoverage && enabled.stopCapMultiplier"
                class="col-span-full mt-1 flex cursor-pointer items-center gap-2 text-xs">
                <input v-model="includeMaeStopouts" type="checkbox" class="checkbox" :aria-label="maeStopLabel"
                  @change="trackRuleChange('includeMaeStopouts')" />
                {{ maeStopLabel }} ({{ stopSweep.mae_covered_winners }}/{{ stopSweep.total_winners }} winners checked)
              </label>
            </div>
          </div>
        </section>

        <section class="card-dense card-dense-body flex min-w-0 flex-col" aria-labelledby="chart-title">
          <div class="flex flex-wrap items-baseline justify-between gap-1">
            <h3 id="chart-title" class="heading-card">Cumulative P&amp;L</h3>
            <span class="text-data-secondary">{{ counted(data.trading_days, 'trading day') }}</span>
          </div>
          <p v-if="data.exit_scenarios" class="text-data-secondary mt-1">
            The dashed line shows actual results. The solid line assumes the stop hit first. The dotted line assumes the target hit first.
          </p>
          <div class="relative mt-3 h-48 min-h-0 sm:h-64 lg:flex-1">
            <Line :data="chartData" :options="chartOptions" aria-label="Actual and simulated cumulative P&L by trading day" />
          </div>
        </section>
      </div>

      <div class="card-dense divide-y divide-gray-200 dark:divide-gray-700">
        <details v-if="!paired && stopSweep?.points.length" class="group card-dense-body" data-testid="stop-reality-check">
          <summary class="flex cursor-pointer list-none items-center justify-between gap-2">
            <span class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span class="heading-sub">Compare stop sizes</span>
              <span class="text-data-secondary">{{ stopFinding }}</span>
            </span>
            <ChevronDownIcon class="h-5 w-5 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <div class="my-3 flex flex-wrap items-center justify-between gap-2">
            <p class="text-data-secondary">
              Each stop is tested alone.
              {{ stopSweep.mae_adjusted ? 'Includes winners that hit the stop before recovering.' : 'Best case assumes no winners hit the stop.' }}
            </p>
            <button v-if="stopSweep.optimal_stop && !isActiveCap(stopSweep.optimal_stop)" type="button"
              class="btn-secondary btn-sm" @click="applyStopCap(stopSweep.optimal_stop, 'sweet_spot')">
              Apply {{ capLabel(stopSweep.optimal_stop) }}
            </button>
            <button v-else-if="!stopSweep.optimal_stop && bestNonStop" type="button" class="btn-secondary btn-sm"
              @click="isolateRule(bestNonStop.key)">Test {{ bestNonStop.label }} alone</button>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-right text-sm">
              <thead class="table-head hidden md:table-header-group">
                <tr>
                  <th class="table-th px-3 py-2 text-left">Stop</th>
                  <th class="table-th px-3 py-2">Losses capped</th>
                  <th class="table-th px-3 py-2">Stopped early</th>
                  <th class="table-th px-3 py-2">Impact</th>
                  <th class="table-th px-3 py-2"></th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                <tr class="grid grid-cols-[1fr_auto_auto] items-center py-1 md:table-row"
                  v-for="pt in stopSweep.points"
                  :key="pointValue(pt)"
                  :class="isActiveCap(pt) ? 'bg-primary-50/50 dark:bg-primary-900/20' : ''"
                >
                  <th scope="row" class="table-th min-w-0 break-words py-2 text-left md:px-3">
                    <span>{{ capLabel(pt) }}</span>
                    <span
                      v-if="stopSweep.optimal_stop && pointValue(stopSweep.optimal_stop) === pointValue(pt)"
                      class="badge-success ml-2"
                    >Best</span>
                  </th>
                  <td class="order-last col-span-3 text-left text-xs md:px-3 md:py-2 md:text-right md:text-sm"><span class="md:hidden">Losses capped </span>{{ pt.losses_capped }} ({{ signed(pt.loss_cap_savings) }})</td>
                  <td class="order-last col-span-3 text-left text-xs md:px-3 md:py-2 md:text-right md:text-sm" :class="stoppedEarly(pt).count > 0 ? loss : 'text-gray-500 dark:text-gray-400'"><span class="md:hidden">Stopped early </span>
                    {{ stoppedEarly(pt).count }}
                    <span v-if="stoppedEarly(pt).cost > 0">({{ signed(-stoppedEarly(pt).cost) }})</span>
                  </td>
                  <td class="px-3 py-2 font-semibold" :class="tone(pt.delta_pnl)">{{ signed(pt.delta_pnl) }}</td>
                  <td class="pl-1 pr-1 md:px-3 md:py-1">
                    <button
                      type="button"
                      :aria-label="(isActiveCap(pt) ? 'Active stop ' : 'Apply stop ') + capLabel(pt)"
                      class="btn-link min-h-11 md:min-h-8"
                      :disabled="isActiveCap(pt)"
                      @click="applyStopCap(pt, 'sweep_table')"
                    >
                      {{ isActiveCap(pt) ? 'Active' : 'Apply' }}
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>

        <details v-if="exitComparison && !paired" class="group card-dense-body">
          <summary class="flex cursor-pointer list-none items-center justify-between gap-2">
            <span class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span id="exit-comparison-heading" class="heading-sub">Profit-taking exits</span>
              <span class="text-data-secondary">{{ exitFinding }}</span>
            </span>
            <ChevronDownIcon class="h-5 w-5 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <p v-if="exitComparison.mfe_covered_trades" class="text-data-secondary mt-3">{{ riskBasis }} {{ exitModel.describe(exitChoice.param) }}</p>
          <p v-if="exitActive && !exitRows.length" class="mt-2">
            <button type="button" class="btn-link min-h-11 md:min-h-8" @click="changeExit('none')">Use recorded exits</button>
          </p>
          <template v-if="exitRows.length">
            <p class="text-data-secondary my-2">
              {{ exitComparison.mfe_covered_trades }}/{{ exitComparison.total_trades }} trades have peak profit data<template v-if="!exitComparison.available">, too few for a reliable comparison</template>.
              Pick a threshold to preview it, then apply it. Exit impact is the change on top of your rules. Stops take priority.
            </p>
            <div class="overflow-x-auto">
              <table class="w-full text-right text-sm" aria-labelledby="exit-comparison-heading">
                <thead class="table-head hidden md:table-header-group">
                  <tr>
                    <th class="table-th px-3 py-2 text-left">Strategy</th>
                    <th class="table-th px-3 py-2">Changed</th>
                    <th class="table-th px-3 py-2">Locked in</th>
                    <th class="table-th px-3 py-2">Given up</th>
                    <th class="table-th px-3 py-2">Exit Impact</th>
                    <th class="table-th relative px-3 py-2"><span class="sr-only">Apply exit</span></th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                  <tr class="grid grid-cols-[1fr_auto_auto] items-center py-1 md:table-row"
                    :class="{ 'bg-primary-50 dark:bg-primary-900/20': !exitActive }"
                  >
                    <th scope="row" class="table-th min-w-0 break-words py-2 text-left md:px-3">Your recorded exits</th>
                    <td class="hidden md:table-cell md:px-3 md:py-2"></td>
                    <td class="hidden md:table-cell md:px-3 md:py-2"></td>
                    <td class="hidden md:table-cell md:px-3 md:py-2"></td>
                    <td class="px-3 py-2 font-semibold">{{ signed(0) }}</td>
                    <td class="pl-1 pr-1 md:px-3 md:py-1">
                      <button
                        type="button" class="btn-link min-h-11 md:min-h-8" :disabled="!exitActive"
                        :aria-label="exitActive ? 'Apply your recorded exits' : 'Active: your recorded exits'"
                        @click="changeExit('none')"
                      >{{ exitActive ? 'Apply' : 'Active' }}</button>
                    </td>
                  </tr>
                  <tr class="grid grid-cols-[1fr_auto_auto] items-center py-1 md:table-row"
                    v-for="row in exitRows" :key="row.strategy"
                    :class="{ 'bg-primary-50 dark:bg-primary-900/20': row.active }"
                  >
                    <th scope="row" class="table-th min-w-0 py-2 text-left md:px-3">
                      <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span class="break-words">{{ exitOptions[row.strategy].label }}<span v-if="row.model.path_caveat">*</span></span>
                        <BaseSelect
                          size="sm" auto-width :searchable="false" class="normal-case" :aria-label="`${exitOptions[row.strategy].label} threshold`"
                          :model-value="row.model.param" :options="row.options.map(option => ({ value: option.param, label: thresholdLabel(row.strategy, option.param) }))"
                          @update:model-value="pickThreshold(row.strategy, $event)"
                        />
                      </span>
                    </th>
                    <td class="order-last col-span-3 text-left text-xs md:px-3 md:py-2 md:text-right md:text-sm"><span class="md:hidden">Trades changed </span>{{ row.model.trades_modified }}</td>
                    <td class="order-last col-span-3 text-left text-xs md:px-3 md:py-2 md:text-right md:text-sm" :class="tone(row.model.gains_added)"><span class="md:hidden">Locked in </span>{{ signed(row.model.gains_added) }}</td>
                    <td class="order-last col-span-3 text-left text-xs md:px-3 md:py-2 md:text-right md:text-sm" :class="tone(-row.model.upside_capped)"><span class="md:hidden">Given up </span>{{ signed(-row.model.upside_capped) }}</td>
                    <td class="px-3 py-2 font-semibold" :class="tone(row.model.exit_delta_pnl)">{{ signed(row.model.exit_delta_pnl) }}</td>
                    <td class="pl-1 pr-1 md:px-3 md:py-1">
                      <button
                        type="button" class="btn-link min-h-11 md:min-h-8" :disabled="row.active"
                        :aria-label="(row.active ? 'Active: ' : 'Apply ') + row.model.label"
                        @click="changeExit(row.strategy, row.model.param)"
                      >{{ row.active ? 'Active' : 'Apply' }}</button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-if="exitRows.some(row => row.model.path_caveat)" class="text-xs text-gray-600 dark:text-gray-400">
              *Best case. Peak profit data can’t show the order of price moves.
            </p>
          </template>
        </details>

        <details class="group card-dense-body">
          <summary data-tour="simulator-patterns" class="flex cursor-pointer list-none items-center justify-between gap-2">
            <span class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span class="heading-sub">Patterns in your actual trades</span>
              <span class="text-data-secondary">{{ tiltSummary }}</span>
            </span>
            <ChevronDownIcon class="h-5 w-5 shrink-0 group-open:rotate-180" aria-hidden="true" />
          </summary>
          <p v-if="data.profile" class="text-data-secondary mt-3">{{ profileLabel(data.profile) }}</p>
          <PatternSummary :summary="data.pattern_summary" :filters="summaryFilters" />
          <div class="mt-3 gap-x-5 lg:columns-2 [&>article]:mb-5 [&>article]:break-inside-avoid">
            <!-- Diagnostic 1: Tilt Spiral -->
            <article class="min-w-0">
              <div class="border-t border-gray-200 pt-3 dark:border-gray-700">
                <h3 class="heading-card">After wins and losses</h3>
                <div class="@container mt-3 overflow-x-auto">
                  <table class="w-full text-right text-xs @lg:text-sm">
                    <thead class="table-head">
                      <tr class="grid grid-cols-[24%_32%_44%] items-center @lg:table-row">
                        <th class="table-th px-1 py-2 @lg:px-3 text-left hidden @lg:table-cell">When You Entered</th>
                        <th class="table-th px-1 py-2 @lg:px-3">Trades</th>
                        <th class="table-th px-1 py-2 @lg:px-3">Win Rate</th>
                        <th class="table-th px-1 py-2 @lg:px-3">Avg P&amp;L</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                      <tr v-for="{ label, stats } in streaks" :key="label" class="grid grid-cols-[24%_32%_44%] items-center @lg:table-row">
                        <th scope="row" class="table-th col-span-3 px-1 pt-2 text-left @lg:px-3 @lg:pb-2">{{ label }}</th>
                        <td class="py-2 pr-1 @lg:px-3">{{ stats.trades }}</td>
                        <td class="py-2 pr-1 @lg:px-3">{{ rate(stats.win_rate, stats.trades) }}</td>
                        <td class="py-2 pr-1 @lg:px-3" :class="tone(stats.avg_pnl)">{{ stats.trades ? signed(stats.avg_pnl) : '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <section v-if="reentry && (reentry.same_symbol.trades || reentry.different_symbol.trades)" class="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700">
                  <h4 class="heading-sub">After a loss: same ticker vs. switching</h4>
                  <p v-if="reentrySummary" class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ reentrySummary }}</p>
                  <div class="@container mt-3 overflow-x-auto">
                    <table class="w-full text-right text-xs @lg:text-sm">
                      <thead class="table-head">
                        <tr class="grid grid-cols-[19%_21%_28%_32%] items-center @lg:table-row">
                          <th class="table-th px-1 py-2 @lg:px-3 text-left hidden @lg:table-cell">Post-Loss Target</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Trades</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Win Rate</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Avg P&amp;L</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Total P&amp;L</th>
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                        <tr v-for="{ label, stats } in reentryRows" :key="label" class="grid grid-cols-[19%_21%_28%_32%] items-center @lg:table-row">
                          <th scope="row" class="table-th col-span-4 px-1 pt-2 text-left @lg:px-3 @lg:pb-2">{{ label }}</th>
                          <td class="py-2 pr-1 @lg:px-3">{{ stats.trades }}</td>
                          <td class="py-2 pr-1 @lg:px-3">{{ rate(stats.win_rate, stats.trades) }}</td>
                          <td class="py-2 pr-1 @lg:px-3" :class="tone(stats.avg_pnl)">{{ stats.trades ? signed(stats.avg_pnl) : '—' }}</td>
                          <td class="py-2 pr-1 @lg:px-3" :class="tone(stats.total_pnl)">{{ stats.trades ? signed(stats.total_pnl) : '—' }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            </article>

            <!-- Diagnostic 2: Ticker Focus -->
            <article class="min-w-0">
              <div class="border-t border-gray-200 pt-3 dark:border-gray-700">
                <h3 class="heading-card">Core vs. one-off tickers</h3>
                <p class="text-data-secondary mt-1">
                  {{ focus.unique_symbols }} symbols · Top 3 account for {{ focus.top_three_share_pct }}% of trades
                </p>
                <div v-for="group in tickerGroups" :key="group.label" class="mt-4">
                  <div class="flex flex-wrap justify-between gap-2 font-medium">
                    <span>{{ group.label }}</span>
                    <span :class="tone(group.pnl)">{{ group.trades ? signed(group.pnl) : '—' }}</span>
                  </div>
                  <div class="my-1.5 h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
                    <div class="h-full rounded-full bg-primary-600 dark:bg-primary-400" :style="{ width: (group.trades ? group.rate : 0) + '%' }"></div>
                  </div>
                  <p class="text-data-secondary">
                    {{ group.trades }} trades · Win rate: {{ rate(group.rate, group.trades) }}
                  </p>
                </div>
              </div>
            </article>

            <!-- Diagnostic 3: Tail Risk -->
            <article class="min-w-0">
              <div class="border-t border-gray-200 pt-3 dark:border-gray-700 space-y-4">
                <div>
                  <h3 class="heading-card">Largest loss vs. largest win</h3>
                  <p v-if="riskRatio == null" class="mt-1 text-sm text-gray-700 dark:text-gray-300">This comparison needs both wins and losses.</p>
                </div>
                <div class="rounded-lg bg-gray-50 p-3.5 dark:bg-gray-900/50">
                  <p class="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Worst loss ÷ biggest win (target: 1.0× or less)</p>
                  <p class="stat-value my-1" :class="riskTone">{{ riskRatio == null ? '—' : riskRatio + '×' }}</p>
                  <p class="text-data-secondary">Worst loss {{ money(tail.worst_loss) }} vs. biggest win {{ money(tail.biggest_win) }}</p>
                </div>
                <p class="text-sm text-gray-700 dark:text-gray-300">
                  <strong>{{ tail.outlier_loss_count }}</strong> {{ tail.outlier_loss_count === 1 ? 'trade lost' : 'trades lost' }} more than
                  3× your typical loss ({{ money(summary.median_loss) }}), causing
                  <strong>{{ tail.outlier_loss_share_pct }}%</strong> of all your gross losses.
                </p>
              </div>
            </article>

            <!-- Diagnostic 4: Green-to-Red & Journaling Balance -->
            <article class="min-w-0">
              <div class="border-t border-gray-200 pt-3 dark:border-gray-700 space-y-4">
                <div>
                  <h3 class="heading-card">Reversals and journal notes</h3>
                </div>

                <div v-if="green.available" class="rounded-lg bg-gray-50 p-3.5 dark:bg-gray-900/50">
                  <p class="font-medium">
                    {{ green.losing_trades_analyzed }} losing stock trades checked against intraday prices
                  </p>
                  <dl class="mt-2.5 space-y-1.5 text-sm">
                    <div v-for="step in funnel" :key="step.label" class="flex justify-between gap-2">
                      <dt class="text-gray-600 dark:text-gray-400">{{ step.label }}</dt>
                      <dd class="shrink-0 whitespace-nowrap font-medium">{{ step.count }} ({{ step.pct }}%)</dd>
                    </div>
                  </dl>
                </div>
                <p v-else class="rounded-lg bg-gray-50 p-3 text-data-secondary dark:bg-gray-900/50">
                  <strong>Green-to-Red tracking:</strong> Requires intraday price data for at least 5 losing stock trades.
                </p>

                <div class="border-t border-gray-200 pt-4 dark:border-gray-700">
                  <h4 class="heading-sub">Journal note balance</h4>
                  <p class="text-data-secondary mt-1">
                    {{ notes.noted_trades }} of {{ notes.noted_trades + notes.unnoted_trades }} trades have a note
                  </p>
                  <div v-if="notes.winning_trades != null" class="mt-2 grid grid-cols-2 gap-3">
                    <div v-for="side in noteSides" :key="side.label" class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-900/50">
                      <p class="text-xs text-gray-500 dark:text-gray-400">{{ side.label }}</p>
                      <p class="mt-0.5 font-semibold">{{ rate(side.pct, side.total) }}</p>
                      <p class="text-data-secondary">{{ side.noted }} of {{ side.total }}</p>
                    </div>
                  </div>
                  <p v-if="noteFinding" class="callout-info mt-3">{{ noteFinding }}</p>
                </div>
              </div>
            </article>

            <article v-for="card in adaptiveCards" :key="card.title" class="min-w-0">
              <div class="border-t border-gray-200 pt-3 dark:border-gray-700 space-y-4">
                <h3 class="heading-card">{{ card.title }}</h3>
                <p v-if="card.subtitle" class="text-data-secondary">{{ card.subtitle }}</p>
                <dl v-if="card.metrics" class="grid grid-cols-2 gap-3">
                  <div v-for="metric in card.metrics" :key="metric.label"
                    class="rounded-lg bg-gray-50 p-3 last:odd:col-span-2 dark:bg-gray-900/50">
                    <dt class="text-data-secondary">{{ metric.label }}</dt>
                    <dd class="mt-1 text-lg font-semibold">{{ metric.value }}</dd>
                    <dd v-if="metric.detail" class="text-data-secondary">{{ metric.detail }}</dd>
                  </div>
                </dl>
                <section v-for="group in card.groups" :key="group.title" class="space-y-2">
                  <h4 class="heading-sub">{{ group.title }}</h4>
                  <div class="@container overflow-x-auto">
                    <table class="w-full text-right text-xs @lg:text-sm" :aria-label="group.title">
                      <thead class="table-head">
                        <tr class="grid grid-cols-[19%_21%_28%_32%] items-center @lg:table-row">
                          <th class="table-th hidden px-3 py-2 text-left @lg:table-cell">{{ group.label }}</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Trades</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Win Rate</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Avg P&amp;L</th>
                          <th class="table-th px-1 py-2 @lg:px-3">Total P&amp;L</th>
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                        <tr v-for="row in group.rows" :key="row.label" class="grid grid-cols-[19%_21%_28%_32%] items-center @lg:table-row">
                          <th scope="row" class="table-th col-span-4 px-1 pt-2 text-left @lg:px-3 @lg:pb-2">
                            {{ row.label }}
                            <span v-if="row.highlight" :class="row.highlight === 'Best' ? 'badge-success' : 'badge-danger'">
                              {{ row.highlight }}
                            </span>
                          </th>
                          <td class="py-2 pr-1 @lg:px-3">{{ row.trades }}</td>
                          <td class="py-2 pr-1 @lg:px-3">{{ rate(row.win_rate, row.trades) }}</td>
                          <td class="break-words py-2 pr-1 @lg:whitespace-nowrap @lg:px-3" :class="tone(row.avg_pnl)">{{ row.trades ? signed(row.avg_pnl) : '—' }}</td>
                          <td class="break-words py-2 pr-1 @lg:whitespace-nowrap @lg:px-3" :class="tone(row.total_pnl)">{{ row.trades ? signed(row.total_pnl) : '—' }}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p v-if="group.note" class="text-sm text-gray-700 dark:text-gray-300">{{ group.note }}</p>
                </section>
                <p v-if="card.note" class="callout-info">{{ card.note }}</p>
              </div>
            </article>
          </div>
        </details>
      </div>

      <footer class="text-data-secondary">
        This replay uses closed trades and leaves your journal unchanged. It excludes slippage and can’t predict future results.
      </footer>
    </div>
  </section>
</template>

<script setup>
import BaseSelect from '@/components/common/BaseSelect.vue'
import { computed, reactive, ref, watch } from 'vue'
import { ChevronDownIcon } from '@heroicons/vue/20/solid'
import { Line } from 'vue-chartjs'
import { chartAccent, chartGain } from '@/lib/chartSetup'
import { useAnalytics } from '@/composables/useAnalytics'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import api from '@/services/api'
import { diagnosticCards, profileLabel, worded } from './disciplineDiagnostics'
import PatternSummary from './PatternSummary.vue'
import StrategyImport from './StrategyImport.vue'
import { thresholds, signalLabels } from './strategyImport'

const props = defineProps({ filters: { type: Object, default: () => ({}) } })
const { track } = useAnalytics()

const stopModes = { fixed: 'Median loss', percent: '% Position' }
const stopCapMode = ref('fixed')
const isPercent = computed(() => stopCapMode.value === 'percent')
const stopLimitKey = computed(() => isPercent.value ? 'stopCapPercent' : 'stopCapMultiplier')
const positionLabel = value => `${value}% of position`

const controls = [
  {
    key: 'lockoutLosses', result: 'daily_loss_lockout',
    label: 'Daily Loss Lockout',
    values: thresholds.lockout_losses,
    describe: n => `${n} ${n === 1 ? 'loss' : 'losses'}/day`,
    help: n => `Stop for the day after ${n} losing ${n === 1 ? 'trade' : 'trades'}.`
  },
  {
    key: 'stopCapMultiplier', result: 'hard_stop_cap',
    label: 'Max Loss Per Trade',
    get limitKey() { return stopLimitKey.value },
    get values() { return isPercent.value ? thresholds.stop_cap_percent : thresholds.stop_cap_multiplier },
    describe: n => `${n}× typical loss`,
    help: n => isPercent.value
      ? `Limit losses to ${n}% of the position’s value at entry.`
      : `Limit each loss to ${n}× your median loss.`
  },
  {
    key: 'excludeOneOffTickers', result: 'exclude_one_off_tickers',
    label: 'Skip One-Off Tickers',
    help: () => 'Skip symbols you traded once or twice in this period.'
  },
  {
    key: 'maxTradesPerDay', result: 'daily_trade_cap',
    label: 'Max Trades Per Day',
    values: thresholds.max_trades_per_day,
    describe: n => `${n} trades/day`,
    help: n => `Stop opening new trades once you reach ${n} trades in a single session.`
  },
  {
    key: 'skipSameSymbolAfterLoss', result: 'skip_same_symbol_after_loss',
    label: 'Skip Same Ticker After Loss',
    help: () => 'Stay off a ticker after a loss until another trade closes flat or green.'
  },
  {
    key: 'lockInBigWinMultiplier', result: 'lock_in_big_wins',
    label: 'Stop After a Big Win',
    values: thresholds.lock_in_big_win_multiplier,
    describe: n => `${n}× typical win`,
    help: n => `Stop trading for the day after a win of ${n}× your typical win or more.`
  },
  // The rules below come from the history itself, so a row only shows when the
  // replay returned something for it to act on.
  {
    key: 'entryCutoffMinute', result: 'entry_cutoff', optional: true,
    label: 'Entry Cutoff',
    get values() { return data.value?.individual_rules?.entry_cutoff?.values ?? [] },
    describe: n => `No entries from ${clockLabel(n)}`,
    help: n => n == null ? 'Skip trades entered after a chosen time of day.'
      : `Skip trades entered at or after ${clockLabel(n)}${timezoneNote.value}.`
  },
  {
    key: 'skipTag', result: 'skip_tag', optional: true,
    label: 'Skip Tagged Trades',
    get values() { return data.value?.individual_rules?.skip_tag?.options?.map(option => option.tag) ?? [] },
    describe: tag => `#${tag}`,
    help: tag => `Skip every trade tagged ${tag ? '#' + tag : 'with a chosen tag'}. Lists tags used on two or more trades, most used first.`
  },
  {
    key: 'skipBrokenPlaybook', result: 'skip_broken_playbook', optional: true,
    label: 'Skip Broken-Playbook Trades',
    help: () => `Skip trades whose playbook review says the plan wasn’t followed or scored under ${data.value?.individual_rules?.skip_broken_playbook?.score_threshold ?? 70}.`
  },
  {
    key: 'skipWorstSymbol', result: 'skip_worst_symbol', optional: true, hindsight: true,
    label: 'Skip Worst Symbol',
    help: () => {
      const worst = data.value?.individual_rules?.skip_worst_symbol
      return worst
        ? `Skip ${worst.symbol}, your biggest net loser in this period (${counted(worst.trade_count, 'trade')}, ${signed(worst.total_pnl)}). Picked after seeing the results.`
        : 'Skip the symbol with the biggest net loss in this period. Picked after seeing the results.'
    }
  },
  {
    key: 'skipWorstHour', result: 'skip_worst_hour', optional: true, hindsight: true,
    label: 'Skip Worst Hour',
    help: () => {
      const worst = data.value?.individual_rules?.skip_worst_hour
      return worst
        ? `Skip entries from ${hourLabel(worst.hour)}${timezoneNote.value}, your weakest entry hour (${counted(worst.trade_count, 'trade')}, ${signed(worst.total_pnl)}). Picked after seeing the results.`
        : 'Skip entries in the hour of the day with the biggest net loss. Picked after seeing the results.'
    }
  }
]
const ruleExtras = ['entryCutoffMinute', 'skipTag', 'skipBrokenPlaybook', 'skipWorstSymbol', 'skipWorstHour']
const pad = n => String(n).padStart(2, '0')
const clockLabel = minute => `${pad(Math.floor(minute / 60) % 24)}:${pad(minute % 60)}`
const hourLabel = hour => `${clockLabel(hour * 60)}–${clockLabel(((hour + 1) % 24) * 60)}`
const timezoneNote = computed(() => {
  const zone = data.value?.diagnostics?.session_windows?.timezone
  return zone ? ` (${zone.replace(/_/g, ' ')})` : ''
})

const defaults = { lockoutLosses: 2, stopCapMultiplier: 3, stopCapPercent: 3, maxTradesPerDay: 5, lockInBigWinMultiplier: 2 }
// The cutoff time and tag come from the trades, so they fill in once a replay arrives.
const limits = reactive({ ...defaults, entryCutoffMinute: null, skipTag: null })
const enabled = reactive({})
const includeMaeStopouts = ref(true)
const presets = { recommended: 'Loss limits', fomo: 'Skip one-offs', reset: 'All off' }
const exitOptions = {
  none: {
    label: 'Your recorded exits',
    describe: () => 'Targets use the highest open profit recorded for each trade.'
  },
  fixed_target: {
    label: 'Fixed target',
    describe: n => `Sell the full position at +${n}R if reached. This also caps larger winners at the target.`
  },
  breakeven_stop: {
    label: 'Breakeven stop',
    describe: n => `Move the stop to breakeven after +${n}R. Winners that returned to breakeven stay unchanged.`
  },
  partial_scale: {
    label: 'Partial scale-out (50%)',
    describe: n => `Exit half at +${n}R if reached and hold the remaining half to your actual exit.`
  },
  trailing_stop: {
    label: 'Trailing profit floor',
    describe: n => `After +1R, limit giveback to ${n}% of peak profit, keeping at least ${100 - n}%.`
  }
}
const thresholdLabel = (strategy, n) => strategy === 'trailing_stop' ? `${n}% giveback`
  : strategy === 'breakeven_stop' ? `after +${n}R` : `at ${n}R`
const exitChoice = ref({ strategy: 'none', param: null })
const exitActive = computed(() => exitChoice.value.strategy !== 'none')
const isUpperBound = computed(() => ['breakeven_stop', 'trailing_stop'].includes(exitChoice.value.strategy))
const exitModel = computed(() => exitOptions[exitChoice.value.strategy])
const isActiveExit = ({ strategy, param }) => strategy === exitChoice.value.strategy && param === exitChoice.value.param

// Threshold each strategy row shows while it is not the active exit.
const rowThresholds = reactive({})

function changeExit(strategy, param = null) {
  if (isActiveExit({ strategy, param })) return
  if (strategy !== 'none') rowThresholds[strategy] = param
  exitChoice.value = { strategy, param }
  track('discipline_simulator_exit_changed', { strategy, param })
}

function pickThreshold(strategy, param) {
  if (exitChoice.value.strategy === strategy) changeExit(strategy, param)
  else rowThresholds[strategy] = param
}

const strategy = ref(null)
const paired = computed(() => Boolean(strategy.value?.stop_loss_percent))
const visibleControls = computed(() => paired.value ? controls.filter(rule => rule.key !== 'stopCapMultiplier') : controls)
const hasEntry = computed(() => Boolean(strategy.value?.signals || strategy.value?.entry_side || strategy.value?.entry_start))
function clearEntry() {
  const { name, stop_loss_percent, take_profit_percent, candle_replay } = strategy.value
  strategy.value = paired.value ? { name, stop_loss_percent, take_profit_percent, candle_replay } : null
}

function applyStrategy(spec) {
  setPreset('reset')
  strategy.value = spec
  includeMaeStopouts.value = spec.include_mae_stopouts ?? true
  stopCapMode.value = spec.stop_cap_percent ? 'percent' : 'fixed'
  enabled.stopCapMultiplier = Boolean(spec.stop_cap_multiplier || spec.stop_cap_percent)
  limits.stopCapPercent = spec.stop_cap_percent ?? defaults.stopCapPercent
  limits.stopCapMultiplier = spec.stop_cap_multiplier ?? defaults.stopCapMultiplier
  enabled.excludeOneOffTickers = spec.exclude_one_off_tickers ?? false
  enabled.skipSameSymbolAfterLoss = spec.skip_same_symbol_after_loss ?? false
  for (const [key, value] of Object.entries({
    lockoutLosses: spec.lockout_losses,
    maxTradesPerDay: spec.max_trades_per_day,
    lockInBigWinMultiplier: spec.lock_in_big_win_multiplier
  })) {
    enabled[key] = Boolean(value)
    limits[key] = value ?? defaults[key]
  }
}

function setPreset(name) {
  strategy.value = null
  exitChoice.value = { strategy: 'none', param: null }
  stopCapMode.value = 'fixed'
  Object.assign(limits, defaults)
  enabled.lockoutLosses = enabled.stopCapMultiplier = name === 'recommended'
  enabled.excludeOneOffTickers = name === 'fomo'
  enabled.maxTradesPerDay = false
  enabled.skipSameSymbolAfterLoss = enabled.lockInBigWinMultiplier = false
  for (const key of ruleExtras) enabled[key] = false
}
setPreset('recommended')

function preset(name) {
  setPreset(name)
  track('discipline_simulator_preset_applied', { preset: name })
}

function changeStopMode(mode) {
  if (stopCapMode.value === mode) return
  stopCapMode.value = mode
  trackRuleChange('stopCapMode')
}

// Presets and CTAs have their own events. Only send rule choices, never account or trade data.
function trackRuleChange(rule) {
  const stopChange = rule === 'stopCapMode' || rule === 'stopCapPercent'
  const key = stopChange ? 'stopCapMultiplier' : rule
  track('discipline_simulator_rule_changed', {
    rule,
    enabled: rule === 'includeMaeStopouts' ? includeMaeStopouts.value : enabled[key],
    // Tag names are the trader's own words, so only the rule is sent.
    limit: rule === 'skipTag' ? null : limits[stopChange ? stopLimitKey.value : rule] ?? null,
    ...(stopChange ? { mode: stopCapMode.value } : {}),
    include_mae_stopouts: includeMaeStopouts.value,
    active_rules_count: activeCount.value
  })
}

function isolateRule(key) {
  strategy.value = null
  exitChoice.value = { strategy: 'none', param: null }
  for (const rule of controls) {
    enabled[rule.key] = rule.key === key
    if (rule.key === key && rule.values) {
      const result = data.value.individual_rules[rule.result]
      if (key === 'stopCapMultiplier') stopCapMode.value = result.mode || 'fixed'
      limits[rule.limitKey || key] = result.enabled_value
    }
  }
  track('discipline_simulator_lever_isolated', { rule: key })
}

const pointValue = point => point.percent ?? point.multiplier
const pointMode = point => point.percent != null ? 'percent' : 'fixed'
const isActiveCap = point => enabled.stopCapMultiplier && stopCapMode.value === pointMode(point) &&
  limits[stopLimitKey.value] === pointValue(point)

function applyStopCap(point, source) {
  stopCapMode.value = pointMode(point)
  enabled.stopCapMultiplier = true
  limits[stopLimitKey.value] = pointValue(point)
  track('discipline_simulator_stop_applied', {
    mode: stopCapMode.value, source,
    ...(isPercent.value ? { percent: point.percent } : { multiplier: point.multiplier })
  })
}

const activeCount = computed(() => controls.filter(rule => enabled[rule.key]).length + Number(exitActive.value))
const anyRuleActive = computed(() => paired.value || hasEntry.value || activeCount.value > 0)
const activePreset = computed(() => {
  if (exitActive.value || paired.value || hasEntry.value) return ''
  if (!activeCount.value) return 'reset'
  if (activeCount.value === 1 && enabled.excludeOneOffTickers) return 'fomo'
  if (!isPercent.value && activeCount.value === 2 && enabled.lockoutLosses && enabled.stopCapMultiplier &&
    limits.lockoutLosses === defaults.lockoutLosses && limits.stopCapMultiplier === defaults.stopCapMultiplier) return 'recommended'
  return ''
})

const data = ref(null)
const loading = ref(true)
const error = ref(false)
const currency = ref()
const initialLoading = computed(() => loading.value && data.value === null)
const refreshing = computed(() => loading.value && data.value !== null)

// Use the same wire values for the replay query and the JSON summary request.
// Saved selections may still contain arrays, booleans and numeric bounds.
const tradeFilters = computed(() => {
  const filters = {}
  for (const [key, value] of Object.entries(resolveMonthlyFilterParams(props.filters))) {
    if (value == null || (key === 'symbolExact' && !value)) continue
    const param = Array.isArray(value) ? value.join(',') : String(value)
    if (param !== '') filters[key] = param
  }
  return filters
})

const params = computed(() => ({
  ...tradeFilters.value,
  exitStrategy: exitChoice.value.strategy,
  exitParam: exitChoice.value.param,
  stop_loss_percent: strategy.value?.stop_loss_percent,
  take_profit_percent: strategy.value?.take_profit_percent,
  signals: strategy.value?.signals?.join(','),
  candle_replay: strategy.value?.candle_replay,
  entry_side: strategy.value?.entry_side,
  entry_start: strategy.value?.entry_start,
  entry_end: strategy.value?.entry_end,
  lockoutLosses: enabled.lockoutLosses ? limits.lockoutLosses : 0,
  stopCapMode: stopCapMode.value,
  stopCapPercent: enabled.stopCapMultiplier && isPercent.value ? limits.stopCapPercent : 0,
  stopCapMultiplier: enabled.stopCapMultiplier && !isPercent.value ? limits.stopCapMultiplier : 0,
  includeMaeStopouts: includeMaeStopouts.value,
  excludeOneOffTickers: enabled.excludeOneOffTickers,
  maxTradesPerDay: enabled.maxTradesPerDay ? limits.maxTradesPerDay : 0,
  skipSameSymbolAfterLoss: enabled.skipSameSymbolAfterLoss,
  lockInBigWinMultiplier: enabled.lockInBigWinMultiplier ? limits.lockInBigWinMultiplier : 0,
  entryCutoffMinute: enabled.entryCutoffMinute ? limits.entryCutoffMinute : 0,
  skipTag: enabled.skipTag ? limits.skipTag : null,
  skipBrokenPlaybook: Boolean(enabled.skipBrokenPlaybook),
  skipWorstSymbol: Boolean(enabled.skipWorstSymbol),
  skipWorstHour: Boolean(enabled.skipWorstHour)
}))

// Whitelist rule fields so a shared file never carries account or trade data.
const portable = computed(() => {
  const rules = params.value
  const spec = {
    version: 1,
    name: strategy.value?.name ?? 'My TradeTally strategy',
    signals: strategy.value?.signals,
    candle_replay: rules.candle_replay,
    entry_side: rules.entry_side,
    entry_start: rules.entry_start,
    entry_end: rules.entry_end,
    stop_loss_percent: rules.stop_loss_percent,
    take_profit_percent: rules.take_profit_percent,
    lockout_losses: rules.lockoutLosses || undefined,
    stop_cap_percent: rules.stopCapPercent || undefined,
    stop_cap_multiplier: rules.stopCapMultiplier || undefined,
    include_mae_stopouts: enabled.stopCapMultiplier ? rules.includeMaeStopouts : undefined,
    exclude_one_off_tickers: rules.excludeOneOffTickers || undefined,
    max_trades_per_day: rules.maxTradesPerDay || undefined,
    skip_same_symbol_after_loss: rules.skipSameSymbolAfterLoss || undefined,
    lock_in_big_win_multiplier: rules.lockInBigWinMultiplier || undefined
  }
  return JSON.parse(JSON.stringify(spec))
})
const downloadUrl = computed(() => 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(portable.value, null, 2)))

// While refreshing, the visible patterns still belong to the last successful replay.
const summaryFilters = ref({})

let requestId = 0
async function load() {
  const id = ++requestId
  const filters = tradeFilters.value
  loading.value = true
  error.value = false
  try {
    const response = await api.get('/behavioral-analytics/discipline-simulator', { params: params.value })
    if (id !== requestId) return
    const payload = response.data.data
    if (payload.ready && ((paired.value && !payload.exit_scenarios) || (strategy.value?.signals && !payload.signal_coverage))) throw new Error('Paired exit replay unavailable')
    summaryFilters.value = filters
    data.value = payload
    currency.value = response.data.display_currency
  } catch {
    if (id === requestId) error.value = true
  } finally {
    if (id === requestId) loading.value = false
  }
}
// Only an accepted response changes data, so retries and stale requests cannot double count a view.
watch(data, payload => {
  track('discipline_simulator_viewed', {
    ready: Boolean(payload?.ready),
    primary_instrument: payload?.profile?.primary_instrument ?? null,
    hold_style: payload?.profile?.hold_style ?? null,
    has_mae_coverage: Boolean(payload?.stop_sweep?.mae_covered_winners > 0),
    flipped_profitable: Boolean(payload?.summary?.flipped_profitable)
  })
}, { once: true })
watch(params, load, { immediate: true })
// Fill in, or move off, a cutoff time or tag that the new range does not offer.
watch(data, payload => {
  const rules = payload?.individual_rules
  for (const [key, result, choices] of [
    ['entryCutoffMinute', rules?.entry_cutoff, rules?.entry_cutoff?.values],
    ['skipTag', rules?.skip_tag, rules?.skip_tag?.options?.map(option => option.tag)]
  ]) {
    if (result && !choices.includes(limits[key])) limits[key] = result.enabled_value
  }
})

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const money = value => formatCurrency(value, { currency: currency.value })
const signed = value => formatSignedCurrency(value, { currency: currency.value })
const optionLabel = (rule, value) => {
  if (rule.limitKey === 'stopCapPercent') return positionLabel(value)
  if (rule.key === 'stopCapMultiplier' && data.value?.ready && data.value?.summary?.median_loss > 0) {
    const cap = Math.round(value * data.value.summary.median_loss * 100) / 100
    return `${value}× (${money(cap)})`
  }
  if (rule.key === 'entryCutoffMinute') return clockLabel(value)
  if (rule.key === 'skipTag') {
    const option = data.value?.individual_rules?.skip_tag?.options?.find(item => item.tag === value)
    return option ? `#${value} · ${counted(option.trade_count, 'trade')} · ${signed(option.delta_pnl)}` : `#${value}`
  }
  if (rule.key === 'lockInBigWinMultiplier') {
    const win = data.value?.individual_rules?.lock_in_big_wins
    if (win?.threshold_amount != null) {
      const threshold = win.threshold_amount * value / win.enabled_value
      return `${rule.describe(value)} (${money(threshold)})`
    }
  }
  return rule.describe(value)
}
const rate = (pct, count) => count ? pct + '%' : '—'
const gain = 'text-green-700 dark:text-green-400'
const loss = 'text-red-600 dark:text-red-400'
const tone = value => value > 0 ? gain : value < 0 ? loss : ''

const summary = computed(() => data.value.summary)
const pairedRows = computed(() => [
  { label: 'Stop first', ...data.value.exit_scenarios.stop_first },
  { label: 'Target first', ...data.value.exit_scenarios.target_first }
])
// Explains results an imported strategy can produce that the rule switches cannot.
const strategyNotice = computed(() => {
  const coverage = data.value.signal_coverage
  if (coverage?.eligible && coverage.eligible === coverage.missing) {
    return {
      toneClass: 'callout-warning',
      headline: 'No entries had enough indicator history',
      detail: 'The zero simulated total reflects missing coverage. Try a cached stock session or remove the indicator filters.'
    }
  }
  if (hasEntry.value && summary.value.trades_removed === data.value.trade_count) {
    return {
      toneClass: 'callout-info',
      headline: 'No trades matched the active rules',
      detail: 'Check the direction, entry window and profile timezone or widen the date range. No trades were simulated.'
    }
  }
  if (data.value.exit_scenarios) {
    const first = data.value.exit_scenarios.stop_first
    return {
      toneClass: 'callout-info',
      headline: first.evaluated ? `Stop-first replay · ${money(summary.value.simulated_pnl)} net P&L` : 'No retained trades could be evaluated for paired exits',
      detail: 'The metrics above use stop-first results. Daily lockouts can change which trades qualify, so either scenario can finish ahead.'
    }
  }
  return null
})
const bestPlan = computed(() => data.value?.ready && data.value.best_plan)
const planTitle = computed(() => {
  if (!bestPlan.value.available) return 'Plan comparison'
  const tested = bestPlan.value.plans_tested
  return tested > 1 ? `Best of ${tested} rule combinations tested` : 'Best tested plan'
})
const planSettings = computed(() => {
  const r = bestPlan.value.rules
  return {
    lockoutLosses: r.lockout_losses,
    stopCapMode: r.stop_cap_mode,
    stopCapMultiplier: r.stop_cap_multiplier,
    stopCapPercent: r.stop_cap_percent,
    includeMaeStopouts: r.include_mae_stopouts,
    excludeOneOffTickers: r.exclude_one_off_tickers,
    maxTradesPerDay: r.max_trades_per_day,
    skipSameSymbolAfterLoss: r.skip_same_symbol_after_loss,
    lockInBigWinMultiplier: r.lock_in_big_win_multiplier,
    // The plan search leaves these out, so applying a plan turns them off.
    entryCutoffMinute: r.entry_cutoff_minute || 0,
    skipTag: r.skip_tag ?? null,
    skipBrokenPlaybook: Boolean(r.skip_broken_playbook),
    skipWorstSymbol: Boolean(r.skip_worst_symbol),
    skipWorstHour: Boolean(r.skip_worst_hour)
  }
})
const planHasStop = computed(() => Boolean(planSettings.value.stopCapMultiplier || planSettings.value.stopCapPercent))
const planLabels = computed(() => {
  const r = planSettings.value
  return [
    r.lockoutLosses && `Stop after ${r.lockoutLosses} ${r.lockoutLosses === 1 ? 'loss' : 'losses'}`,
    r.stopCapMultiplier && `Max ${r.stopCapMultiplier}× median loss/trade`,
    r.stopCapPercent && `Max ${r.stopCapPercent}% loss/trade`,
    r.excludeOneOffTickers && 'Skip one-off tickers',
    r.maxTradesPerDay && `Max ${r.maxTradesPerDay} trades/day`,
    r.skipSameSymbolAfterLoss && 'Skip same ticker after loss',
    r.lockInBigWinMultiplier && `Stop after a ${r.lockInBigWinMultiplier}× median win`
  ].filter(Boolean)
})
const planApplied = computed(() => !exitActive.value && Object.entries(planSettings.value)
  .every(([key, value]) => params.value[key] === value))

function applyPlan() {
  const r = planSettings.value
  setPreset('reset')
  stopCapMode.value = r.stopCapMode
  includeMaeStopouts.value = r.includeMaeStopouts
  for (const rule of controls) {
    const key = rule.limitKey || rule.key
    enabled[rule.key] = Boolean(r[key])
    if (enabled[rule.key] && rule.values) limits[key] = r[key]
  }
  track('discipline_simulator_best_plan_applied', {
    active_rules_count: activeCount.value,
    mae_verified: bestPlan.value.mae_verified,
    flipped_profitable: bestPlan.value.flipped_profitable
  })
}

const exitComparison = computed(() => data.value?.ready && data.value.exit_comparison)
const riskBasis = computed(() => {
  const r = data.value.rules
  if (enabled.stopCapMultiplier && r.stop_cap_percent) return `1R = ${r.stop_cap_percent}% of each entry position.`
  if (!summary.value.median_loss) return 'No median loss to define 1R. Enable a percentage cap to test exits.'
  return enabled.stopCapMultiplier && r.stop_cap_amount != null
    ? `1R = your ${money(r.stop_cap_amount)} stop cap.`
    : `1R = your ${money(summary.value.median_loss)} median loss (yardstick only — no stop-loss is simulated).`
})
const stopSweep = computed(() => data.value?.stop_sweep || null)
const hasMaeCoverage = computed(() => Boolean(stopSweep.value && stopSweep.value.mae_covered_winners > 0))
const maeStopLabel = 'Count intraday stop-outs'
const isHindsightStop = computed(() => enabled.stopCapMultiplier && summary.value.total_winners > 0 &&
  (isPercent.value || summary.value.median_loss > 0) && (!hasMaeCoverage.value || !includeMaeStopouts.value))
const stopBreakdown = computed(() => {
  const s = summary.value
  if (!enabled.stopCapMultiplier || isHindsightStop.value || !stoppedEarly(s).count) return ''
  const costs = []
  if (s.winners_stopped_out) costs.push(`${money(s.winner_stopout_cost)} on recovering winners`)
  if (s.losers_stopped_out) costs.push(`${money(s.loser_stopout_cost)} on losses that recovered part of the way`)
  return `Stops saved ${money(s.loss_cap_savings)} on losses and cost ${costs.join(' and ')}.`
})

// Trades that touched the stop and then closed better than it.
function stoppedEarly(result) {
  return {
    count: (result.winners_stopped_out || 0) + (result.losers_stopped_out || 0),
    cost: (result.winner_stopout_cost || 0) + (result.loser_stopout_cost || 0)
  }
}

const counted = (count, singular, plural = singular + 's') => `${count} ${count === 1 ? singular : plural}`

const kpis = computed(() => {
  const s = summary.value
  const affectedParts = []
  if (s.trades_removed) affectedParts.push(`${s.trades_removed} skipped`)
  if (s.losses_capped) affectedParts.push(`${counted(s.losses_capped, 'loss', 'losses')} capped`)
  if (s.winners_stopped_out > 0) affectedParts.push(`${counted(s.winners_stopped_out, 'winner')} stopped`)
  if (s.losers_stopped_out > 0) affectedParts.push(`${counted(s.losers_stopped_out, 'smaller loss', 'smaller losses')} stopped earlier`)
  if (s.exit_trades_modified > 0) affectedParts.push(`${counted(s.exit_trades_modified, 'exit')} changed`)
  if (data.value.exit_scenarios?.stop_first.changed) affectedParts.push(`${counted(data.value.exit_scenarios.stop_first.changed, 'exit')} changed`)
  return [
    { label: 'Actual P&L', value: s.actual_pnl, text: money(s.actual_pnl), detail: `${s.actual_win_rate}% win rate · ${data.value.trade_count} trades` },
    {
      label: 'With rules',
      value: s.simulated_pnl,
      text: money(s.simulated_pnl),
      flipped: s.flipped_profitable,
      detail: s.trades_removed === data.value.trade_count ? 'No trades retained' : `${s.simulated_win_rate}% win rate`
    },
    {
      label: 'P&L change',
      value: s.delta_pnl,
      text: signed(s.delta_pnl),
      detail: `Profit Factor ${s.actual_profit_factor ?? '—'} → ${s.simulated_profit_factor ?? '—'}`
    },
    { label: 'Trades changed', text: s.trades_affected, detail: affectedParts.join(' · ') || (activeCount.value ? 'No change' : 'All rules off') }
  ]
})

const impacts = computed(() => {
  const rows = []
  for (const rule of controls) {
    const result = data.value.individual_rules[rule.result]
    if (!result) continue
    let setting = rule.describe?.(result.enabled_value)
    let impactNote = `${counted(result.trades_removed, 'trade')} skipped`
    if (rule.key === 'stopCapMultiplier') {
      if (result.mode === 'percent') setting = positionLabel(result.enabled_value)
      else if (result.cap_amount != null) setting = `${money(result.cap_amount)} max/trade (${result.enabled_value}×)`
      impactNote = stoppedEarly(result).count > 0
        ? [
            `${counted(result.losses_capped, 'loss', 'losses')} capped`,
            result.winners_stopped_out > 0 && `${counted(result.winners_stopped_out, 'winner')} stopped`,
            result.losers_stopped_out > 0 && `${counted(result.losers_stopped_out, 'smaller loss', 'smaller losses')} stopped earlier`
          ].filter(Boolean).join(' · ')
        : `${counted(result.losses_capped, 'oversized loss', 'oversized losses')} capped`
    } else if (rule.key === 'excludeOneOffTickers') {
      setting = counted(result.unique_one_off_symbols, 'one-off symbol')
      impactNote = `${counted(result.trades_removed, 'one-off trade')} skipped`
    } else if (rule.key === 'maxTradesPerDay') {
      impactNote = `${counted(result.trades_removed, 'extra trade')} skipped`
    } else if (rule.key === 'skipSameSymbolAfterLoss') {
      setting = 'Until another trade closes flat or green'
    } else if (rule.key === 'lockInBigWinMultiplier') {
      setting = optionLabel(rule, result.enabled_value)
    } else if (rule.key === 'skipBrokenPlaybook') {
      setting = `${result.broken_trades} of ${counted(result.reviewed_trades, 'reviewed trade')}`
    } else if (rule.key === 'skipWorstSymbol') {
      setting = `${result.symbol} · ${counted(result.trade_count, 'trade')}`
    } else if (rule.key === 'skipWorstHour') {
      setting = `${hourLabel(result.hour)} · ${counted(result.trade_count, 'trade')}`
    }
    rows.push({ key: rule.key, label: rule.label, setting, delta: result.delta_pnl, impactNote, hindsight: Boolean(rule.hindsight) })
  }
  return rows.sort((a, b) => b.delta - a.delta)
})

// Keep switches in place while their standalone results change. A rule the
// history gives nothing to act on stays hidden unless it is switched on.
const ruleRows = computed(() => visibleControls.value
  .map(rule => ({ rule, impact: impacts.value.find(item => item.key === rule.key) }))
  .filter(({ rule, impact }) => !rule.optional || impact || enabled[rule.key]))
// A hindsight pick always looks like a gain, so it never counts as the top rule.
const topImpact = computed(() => impacts.value.find(item => !item.hindsight && item.delta > 0))
const hindsightRules = computed(() => controls.filter(rule => rule.hindsight && enabled[rule.key]).map(rule => rule.label))
const bestNonStop = computed(() => impacts.value.find(item => item.key !== 'stopCapMultiplier' && !item.hindsight && item.delta > 0))
const capLabel = point => point.percent != null ? positionLabel(point.percent) : `${point.multiplier}× (${money(point.cap_amount)})`
const stopFinding = computed(() => {
  const best = stopSweep.value.optimal_stop
  if (!best) return 'None of the tested stops improved P&L.'
  const qualifier = stopSweep.value.mae_adjusted ? 'Best stop alone' : 'Best case for a stop alone'
  return `${qualifier} · ${capLabel(best)} · ${signed(best.delta_pnl)}`
})
// One row per strategy; its threshold picker chooses which precomputed run the row shows.
const exitRows = computed(() => {
  const models = exitComparison.value?.models ?? []
  return Object.keys(exitOptions).flatMap(strategy => {
    const options = models.filter(model => model.strategy === strategy)
    if (!options.length) return []
    const active = exitChoice.value.strategy === strategy
    const wanted = active ? exitChoice.value.param : rowThresholds[strategy]
    const model = options.find(option => option.param === wanted) ?? options.find(option => option.default) ?? options[0]
    return [{ strategy, options, model, active }]
  })
})
const hasExitChanges = computed(() => exitComparison.value?.models?.some(model => model.trades_modified))
const exitFinding = computed(() => {
  if (exitActive.value) {
    return `${exitModel.value.label} ${thresholdLabel(exitChoice.value.strategy, exitChoice.value.param)}`
  }
  if (!exitComparison.value.mfe_covered_trades) return 'No recorded peak profits for stocks or futures.'
  return hasExitChanges.value ? 'Using recorded exits' : 'None of the tested exits changed a trade.'
})

const chartData = computed(() => {
  const { actual_equity_curve: actual, simulated_equity_curve: simulated } = data.value
  const series = (label, points, color) => ({
    label,
    data: points.map(p => p.cumulative_pnl),
    borderColor: color,
    backgroundColor: color,
    pointRadius: points.length > 30 ? 0 : 3,
    tension: 0
  })
  return {
    labels: actual.map(p => p.date),
    datasets: [
      { ...series('Actual P&L', actual, chartAccent(1)), borderDash: [5, 4] },
      series(data.value.exit_scenarios ? 'Stop first' : 'With rules', simulated, chartGain(1)),
      ...(data.value.exit_scenarios ? [{
        ...series('Target first', data.value.exit_scenarios.target_first_curve, chartAccent(1)), borderDash: [2, 3]
      }] : [])
    ]
  }
})

const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  animation: false,
  interaction: { mode: 'index', intersect: false },
  scales: {
    x: {
      grid: { display: false },
      ticks: {
        maxTicksLimit: 6,
        maxRotation: 0,
        callback(value) {
          const date = this.getLabelForValue(value)
          return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
        }
      }
    },
    // Whole amounts drop the cents; a small account whose axis steps in cents keeps them.
    y: { ticks: { callback: value => Number.isInteger(value) ? formatCurrency(value, { currency: currency.value, minimumFractionDigits: 0, maximumFractionDigits: 0 }) : money(value) } }
  },
  plugins: { tooltip: { callbacks: { label: ctx => ctx.dataset.label + ': ' + money(ctx.parsed.y) } } }
}

const diagnostics = computed(() => data.value.diagnostics)
const adaptiveCards = computed(() => diagnosticCards(diagnostics.value, money, signed, data.value?.profile))

const streaks = computed(() => Object.entries({
  fresh_day: 'First trade of the day',
  after_win: 'After a win',
  after_one_loss: 'After 1 loss',
  after_two_plus_losses: 'After 2+ losses in a row'
}).map(([key, label]) => ({ label, stats: diagnostics.value.tilt_spiral[key] })))

// The header line names the losing-streak comparison only as far as the
// backend's evidence grade supports it.
const tiltSummary = computed(() => {
  const t = diagnostics.value.tilt_spiral
  const streak = t.after_two_plus_losses
  if (!streak.trades) {
    return 'You have no trades entered after 2+ consecutive losses in this period.'
  }
  const reference = t.comparison?.reference === 'after_win' ? 'after_win' : 'fresh_day'
  const afterWin = reference === 'after_win'
  const trades = `${streak.trades} ${streak.trades === 1 ? 'trade' : 'trades'}`
  return worded(t.comparison?.evidence, `${streak.win_rate}% win rate after 2+ losses (${trades}) vs. ${t[reference].win_rate}% ${afterWin ? 'after a win' : 'on your first trade of the day'}.`) ||
    `${trades} entered after 2+ losses: no clear difference in win rate from ${afterWin ? 'trades after a win' : 'your first trades of the day'}.`
})

const reentry = computed(() => diagnostics.value.post_loss_reentry)
const reentryRows = computed(() => [
  { label: 'Same ticker as the loss', stats: reentry.value.same_symbol },
  { label: 'Switched to a different ticker', stats: reentry.value.different_symbol }
])

const reentrySummary = computed(() => {
  const { same_symbol: same, different_symbol: switched, evidence } = reentry.value
  if (!same.trades || !switched.trades) return ''
  const gap = same.avg_pnl < switched.avg_pnl ? 'below' : 'above'
  const trades = n => `${n} ${n === 1 ? 'trade' : 'trades'}`
  return worded(evidence, `Same-ticker re-entries after a loss averaged ${signed(same.avg_pnl)} across ${trades(same.trades)}, ${gap} ${signed(switched.avg_pnl)} when you switched tickers (${trades(switched.trades)}).`) ||
    'No clear difference between the two groups so far.'
})

const focus = computed(() => diagnostics.value.ticker_focus)
const tickerGroups = computed(() => [
  { label: 'Core tickers (5+ trades each)', trades: focus.value.core_trades, rate: focus.value.core_win_rate, pnl: focus.value.core_pnl },
  { label: 'One-off tickers (1–2 trades each)', trades: focus.value.one_off_trades, rate: focus.value.one_off_win_rate, pnl: focus.value.one_off_pnl }
])

const tail = computed(() => diagnostics.value.tail_risk)
const riskRatio = computed(() => tail.value.worst_loss_to_best_win_ratio)
const riskTone = computed(() => riskRatio.value == null ? '' : riskRatio.value <= 1 ? gain
  : riskRatio.value <= 1.5 ? 'text-yellow-700 dark:text-yellow-400' : loss)

const notes = computed(() => diagnostics.value.journaling_balance)
const noteSides = computed(() => [
  { label: 'Winning trades with a note', noted: notes.value.winners_noted, total: notes.value.winning_trades, pct: notes.value.winners_noted_pct },
  { label: 'Losing trades with a note', noted: notes.value.losers_noted, total: notes.value.losing_trades, pct: notes.value.losers_noted_pct }
])
// Compares how often a loser gets a note with how often a winner does.
const noteFinding = computed(() => {
  const { winners_noted_pct: winners, losers_noted_pct: losers, note_gap_evidence: evidence } = notes.value
  const more = losers > winners
  const gap = `${more ? losers : winners}% vs. ${more ? winners : losers}%`
  const plain = more
    ? `Your losing trades get a note more often than your winning ones (${gap}). Notes on winners show what to repeat.`
    : `Your winning trades get a note more often than your losing ones (${gap}). Notes on losers show what to change.`
  return worded(evidence, plain)
})
const green = computed(() => diagnostics.value.green_to_red)
const funnel = computed(() => [
  // "Any unrealized profit" is left out: nearly every loser ticks above its
  // entry at some point, so that count says nothing.
  { label: 'Up by at least half the eventual loss first', count: green.value.reached_half_loss_count, pct: green.value.reached_half_loss_pct },
  { label: 'Up by at least the full eventual loss (+1R) first', count: green.value.reached_full_r_count, pct: green.value.reached_full_r_pct }
])
</script>
