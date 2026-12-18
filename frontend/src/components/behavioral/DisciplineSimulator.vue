<template>
  <section class="ph-no-capture ph-mask space-y-6 text-sm text-gray-900 dark:text-gray-100 tabular-nums" aria-labelledby="simulator-title">
    <!-- Step 1: Plain-English Intro, Verdict & Rule Controls -->
    <div class="card">
      <div class="card-body space-y-5">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="max-w-2xl">
            <div class="flex flex-wrap items-center gap-2">
              <h2 id="simulator-title" class="heading-card">What-If Discipline Simulator</h2>
              <span v-if="data?.ready && data.profile" class="badge-primary max-w-full !whitespace-normal">{{ profileLabel(data.profile) }}</span>
            </div>
            <p class="text-data-secondary mt-1">
              See how simple risk guardrails would have changed your past P&amp;L. Toggle rules below to replay your actual closed trades — your real journal is never modified.
            </p>
          </div>
          <span
            role="status"
            aria-live="polite"
            class="inline-flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 mr-1 transition-opacity"
            :class="refreshing ? 'opacity-100' : 'opacity-0 pointer-events-none select-none'"
          >
            <span class="spinner spinner-xs"></span> Updating…
          </span>
        </div>

        <div class="space-y-1.5">
          <section
            v-if="bestPlan"
            aria-label="Best plan found"
            class="flex flex-wrap items-center justify-between gap-4 rounded-lg bg-gray-900 p-4 text-white sm:p-5 dark:ring-1 dark:ring-primary-700"
          >
            <div class="min-w-0 flex-1 basis-96 space-y-2.5">
              <template v-if="bestPlan.available">
                <p class="text-lg font-semibold leading-snug sm:text-xl">
                  Best plan found <span class="text-green-300">{{ signed(bestPlan.delta_pnl) }}</span> <span class="text-sm font-medium text-gray-200">({{ money(summary.actual_pnl) }} → {{ money(bestPlan.simulated_pnl) }})</span>
                </p>
                <ul class="flex flex-wrap gap-1.5">
                  <li v-for="label in planLabels" :key="label" class="badge bg-white/10">{{ label }}</li>
                  <li v-if="!planHasStop" class="badge-success">Exact trade-skip replay</li>
                  <template v-else-if="summary.total_winners > 0">
                    <li v-if="summary.mae_covered_winners === summary.total_winners" class="badge-success">MAE-verified</li>
                    <li v-else class="badge-warning">MAE checked ({{ summary.mae_covered_winners }}/{{ summary.total_winners }} winners)</li>
                  </template>
                </ul>
                <p class="flex flex-wrap gap-x-1 text-xs text-gray-300">
                  <span>The search used your recorded exits.</span>
                  <span v-if="exitActive">Applying this plan turns off simulated exits.</span>
                </p>
              </template>
              <template v-else>
                <p class="text-lg font-semibold">Plan comparison</p>
                <p>No tested rule combination beat your actual results on this history.</p>
              </template>
              <p v-if="bestPlan.stop_excluded_for_low_mae" class="text-xs text-gray-300">
                Stop caps were excluded because fewer than 20% of your winners have verified intraday MAE data.
              </p>
            </div>
            <button
              v-if="bestPlan.available" type="button" class="btn-primary w-full justify-center sm:w-auto sm:min-w-56"
              :disabled="planApplied" @click="applyPlan"
            >{{ planApplied ? 'Applied ✓' : 'Apply Best Plan' }}</button>
          </section>
          <div class="flex flex-wrap items-center gap-x-1 text-xs text-gray-600 dark:text-gray-300">
            <span class="mr-1">Other presets:</span>
            <button
              v-for="(label, key) in presets" :key="key" type="button"
              class="btn-ghost btn-xs aria-pressed:underline"
              :aria-pressed="activePreset === key" @click="preset(key)"
            >{{ label }}</button>
          </div>
        </div>

        <!-- Plain-English Verdict Callout (stays mounted while refreshing to prevent layout shift) -->
        <div
          v-if="data?.ready"
          :class="[verdict.toneClass, { 'opacity-70 transition-opacity': refreshing }]"
          role="status"
          aria-live="polite"
          data-testid="simulator-verdict"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="font-semibold">{{ verdict.headline }}</p>
              <span v-if="summary.flipped_profitable" class="badge-success">Flips Profitable!</span>
              <span v-if="isHindsightStop" class="badge-warning">Hindsight Only</span>
              <span v-if="isUpperBound" class="badge-warning">Upper Bound</span>
            </div>
            <p class="text-sm opacity-90">{{ verdict.detail }}</p>
            <p v-if="isUpperBound" class="text-sm">Summary MFE can’t verify the tick-by-tick order of peaks and stops.</p>
            <p v-if="stopBreakdown" class="font-medium">{{ stopBreakdown }}</p>
            <p v-if="isHindsightStop" class="font-medium text-yellow-800 dark:text-yellow-300">
              {{ hasMaeCoverage
                ? 'Hindsight ceiling only — unchecking intraday stop-outs clips closed losers while leaving recovering winners untouched, which can’t be traded live.'
                : 'Closed-loss ceiling — intraday stock or futures MAE data isn’t available in this filter, so stopped-out winners aren’t deducted.' }}
            </p>
          </div>
        </div>

        <!-- Rule Toggles with Plain-English Explanations -->
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div
            v-for="rule in controls"
            :key="rule.key"
            class="flex flex-col justify-between rounded-lg border p-3.5 transition-colors"
            :class="enabled[rule.key]
              ? 'border-primary-300 bg-primary-50/40 dark:border-primary-700 dark:bg-primary-900/15'
              : 'border-gray-200 bg-gray-50/50 dark:border-gray-700 dark:bg-gray-900/30'"
          >
            <div class="space-y-1.5">
              <label class="flex cursor-pointer items-center justify-between gap-2 font-medium">
                <span>{{ rule.label }}</span>
                <input
                  v-model="enabled[rule.key]"
                  class="peer sr-only" type="checkbox" role="switch" :aria-label="rule.label"
                  @change="trackRuleChange(rule.limitKey || rule.key)"
                />
                <span aria-hidden="true" class="switch-track shrink-0"></span>
              </label>
              <p class="text-xs leading-relaxed text-gray-600 dark:text-gray-400">
                {{ rule.help(limits[rule.limitKey || rule.key]) }}
                <span v-if="rule.key === 'skipSameSymbolAfterLoss' && data?.profile?.dominant_symbol_share_pct >= 85">
                  On a single-symbol account, this works like stopping after your first loss of the day.
                </span>
              </p>
            </div>
            <div class="mt-3 space-y-2">
              <div v-if="rule.key === 'stopCapMultiplier'" class="segmented w-full" role="group" aria-label="Stop cap mode">
                <button
                  v-for="(label, mode) in stopModes"
                  :key="mode"
                  type="button"
                  class="segment flex-1 justify-center"
                  :class="{ 'segment-active': stopCapMode === mode }"
                  :aria-pressed="stopCapMode === mode"
                  @click="changeStopMode(mode)"
                >{{ label }}</button>
              </div>
              <select
                v-if="rule.values"
                v-model="limits[rule.limitKey || rule.key]"
                @change="trackRuleChange(rule.limitKey || rule.key)"
                :aria-label="rule.label + ' limit'"
                class="input input-sm w-full disabled:opacity-50"
                :disabled="!enabled[rule.key]"
              >
                <option v-for="value in rule.values" :key="value" :value="value">{{ optionLabel(rule, value) }}</option>
              </select>
              <template v-if="rule.key === 'stopCapMultiplier'">
                <label
                  class="flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300"
                  :class="enabled[rule.key] && (!data?.ready || hasMaeCoverage) ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'"
                >
                  <input
                    v-model="includeMaeStopouts"
                    @change="trackRuleChange('includeMaeStopouts')"
                    type="checkbox"
                    :disabled="!enabled[rule.key] || (data?.ready && !hasMaeCoverage)"
                    :aria-label="maeStopLabel"
                    :aria-describedby="data?.ready && enabled.stopCapMultiplier ? 'mae-stop-help' : undefined"
                    class="checkbox mt-0.5"
                  />
                  <span>{{ maeStopLabel }}</span>
                </label>
                <p
                  v-if="data?.ready && enabled.stopCapMultiplier"
                  id="mae-stop-help"
                  class="text-xs"
                  :class="isHindsightStop ? 'font-medium text-yellow-700 dark:text-yellow-400' : 'text-gray-600 dark:text-gray-400'"
                >
                  <template v-if="!hasMaeCoverage">
                    Hindsight only: no intraday stock or futures MAE data yet, so recovering winners are not deducted.
                  </template>
                  <template v-else-if="!includeMaeStopouts">
                    Hindsight only: caps closed losers without stopping out recovering winners (not achievable in live trading).
                  </template>
                  <template v-else-if="summary.winners_stopped_out > 0">
                    Realistic stop: cuts {{ summary.winners_stopped_out }} recovering {{ summary.winners_stopped_out === 1 ? 'winner' : 'winners' }}
                    <strong :class="loss">({{ signed(-summary.winner_stopout_cost) }})</strong> that dipped past your cap intraday.
                  </template>
                  <template v-else>
                    Realistic stop: 0 of your {{ stopSweep.mae_covered_winners }} MAE-tracked winners dipped past this cap intraday.
                  </template>
                </p>
                <p v-if="data?.ready" class="text-xs text-gray-600 dark:text-gray-400">
                  <template v-if="!enabled[rule.key]">Max loss cap is off.</template>
                  <template v-else-if="!isPercent && !summary.median_loss">
                    No losing trades in this range to cap.
                  </template>
                  <template v-else>
                    <template v-if="isPercent">Cap varies by position · </template>
                    <template v-else-if="data.rules.stop_cap_amount != null">Total cap: {{ money(data.rules.stop_cap_amount) }}/trade · </template>
                    {{ hasMaeCoverage
                      ? `MAE available on ${stopSweep.mae_covered_winners}/${stopSweep.total_winners} winners`
                      : 'Enrich stock MAE/MFE to check stopped-out winners' }}
                  </template>
                </p>
              </template>
            </div>
          </div>
        </div>
        <section
          v-if="exitComparison" aria-labelledby="exit-heading"
          class="grid items-center gap-3 rounded-lg border border-gray-200 p-3.5 lg:grid-cols-2 dark:border-gray-700"
        >
          <div class="space-y-2">
            <h3 id="exit-heading" class="heading-sub">Profit-Taking Exit Rule (What-If)</h3>
            <div class="flex flex-wrap gap-2">
              <select
                class="input input-sm min-w-0 flex-1 basis-56 disabled:opacity-50" aria-label="Profit-taking exit strategy"
                :value="exitChoice.strategy" :disabled="!exitComparison.mfe_covered_trades"
                @change="changeExit($event.target.value)"
              >
                <option v-for="(model, key) in exitOptions" :key="key" :value="key">{{ model.label }}</option>
              </select>
              <select
                v-if="exitActive" class="input input-sm w-auto disabled:opacity-50" aria-label="Exit parameter"
                :value="exitChoice.param" :disabled="!exitComparison.mfe_covered_trades"
                @change="changeExit(exitChoice.strategy, Number($event.target.value))"
              >
                <option v-for="n in exitModel.values" :key="n" :value="n">{{ n }}{{ exitChoice.strategy === 'trailing_stop' ? '%' : 'R' }}</option>
              </select>
            </div>
          </div>
          <div class="space-y-1 text-xs leading-relaxed text-gray-600 dark:text-gray-300 lg:min-h-20" aria-live="polite">
            <p v-if="!exitComparison.mfe_covered_trades">Actual exits only. No verified positive stock or futures MFE in this history.</p>
            <template v-else>
              <p>{{ exitModel.describe(exitChoice.param) }}</p>
              <p>{{ riskBasis }}</p>
              <div v-if="exitActive" class="flex min-h-5 flex-wrap gap-x-3 font-medium">
                <span v-if="refreshing">Updating exit impact…</span>
                <template v-else-if="!error">
                  <span :class="gain">+{{ money(summary.exit_gains_added) }} locked in</span>
                  <span v-if="summary.exit_upside_capped > 0" :class="loss">-{{ money(summary.exit_upside_capped) }} runner upside capped</span>
                </template>
              </div>
            </template>
          </div>
        </section>
      </div>
    </div>

    <p v-if="initialLoading" role="status" class="text-data-secondary flex items-center justify-center gap-2 py-8">
      <span class="spinner spinner-sm"></span> Replaying your trades…
    </p>
    <div v-else-if="error && !data" class="callout-danger flex items-center justify-between gap-3" role="alert">
      Couldn’t load the simulation. <button type="button" class="btn-link" @click="load">Retry</button>
    </div>
    <div v-else-if="!data?.ready" class="card card-body text-center" role="status">
      <h3 class="heading-card">Need a few more closed trades</h3>
      <p class="text-data-secondary mt-2">
        The simulator needs at least 5 closed trades to replay your history. We found {{ data?.trade_count ?? 0 }} in your current filter — try a wider date range or another account.
      </p>
    </div>

    <div v-else class="space-y-6 transition-opacity" :class="{ 'opacity-70': refreshing }">
      <div v-if="error" class="callout-danger flex items-center justify-between gap-3" role="alert">
        Couldn’t refresh the simulation — showing your previous results. <button type="button" class="btn-link" @click="load">Retry</button>
      </div>
      <!-- Step 2: Before vs. After KPI Summary -->
      <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-live="polite">
        <div v-for="kpi in kpis" :key="kpi.label" class="card">
          <div class="card-body space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="heading-sub">{{ kpi.label }}</h3>
              <span v-if="kpi.hindsight" class="badge-warning">Hindsight Only</span>
              <span v-if="kpi.upperBound" class="badge-warning">Upper Bound</span>
            </div>
            <p class="stat-value break-words" :class="tone(kpi.value)">{{ kpi.text }}</p>
            <p class="text-data-secondary">{{ kpi.detail }}</p>
            <span v-if="kpi.flipped" class="badge-success">Flips Profitable!</span>
          </div>
        </div>
      </div>

      <!-- Dual Equity Curve + Clickable Single-Rule Lever Comparison -->
      <div class="card">
        <div class="card-body">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 class="heading-card">Your Equity Curve: Actual vs. With Active Rules</h3>
              <p class="text-data-secondary mt-1">
                Dashed line = your actual cumulative P&amp;L. Solid green line = if you had followed the active rules above. The gap between them is what those rules save (or cost).
              </p>
            </div>
            <span class="text-data-secondary shrink-0">{{ data.trade_count }} trades · {{ data.trading_days }} trading days</span>
          </div>
          <div class="relative mt-4 h-64 sm:h-80">
            <Line :data="chartData" :options="chartOptions" aria-label="Actual and simulated cumulative P&L by trading day" />
          </div>

          <div class="mt-5 border-t border-gray-200 pt-5 dark:border-gray-700">
            <div>
              <h3 class="heading-sub">Which Single Rule Helps You Most?</h3>
              <p class="text-data-secondary mt-1">
                Each rule tested by itself against your actual P&amp;L. Click any card to isolate that rule on the chart.
              </p>
            </div>
            <div class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <button
                v-for="(item, idx) in impacts"
                :key="item.key"
                type="button"
                class="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-left transition-colors hover:border-primary-400 hover:bg-primary-50/40 dark:border-gray-700 dark:bg-gray-900/50 dark:hover:border-primary-600 dark:hover:bg-primary-900/20"
                @click="isolateRule(item.key)"
              >
                <div class="flex items-center justify-between gap-2">
                  <p class="font-medium">{{ item.label }}</p>
                  <span v-if="idx === 0 && item.delta > 0" class="badge-success">#1 Lever</span>
                </div>
                <p class="text-data-secondary mt-0.5">{{ item.setting }}</p>
                <p class="stat-value stat-value-sm mt-2 break-words" :class="tone(item.delta)">{{ signed(item.delta) }}</p>
                <p class="text-xs text-gray-500 dark:text-gray-400 mt-1">{{ item.impactNote }}</p>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Stop-Loss Reality Check (MAE Winner Stop-Outs + Optimal Sweet-Spot Sweep) -->
      <div v-if="stopSweep && stopSweep.points.length > 0" class="card" data-testid="stop-reality-check">
        <div class="card-body space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="max-w-2xl">
              <h3 class="heading-card">Stop-Loss Reality Check: Does a Hard Cap Actually Help Your Style?</h3>
              <p class="text-data-secondary mt-1">
                A real stop-loss cuts oversized losers — but it also stops out winning trades that dipped past your cap before recovering. Here is the honest trade-off across your history.
              </p>
            </div>
            <span class="badge-secondary shrink-0">
              {{ stopSweep.mae_adjusted
                ? `MAE-adjusted (${stopSweep.mae_covered_winners}/${stopSweep.total_winners} winners)`
                : 'Closed-loss upper bound (no MAE)' }}
            </span>
          </div>

          <div class="grid gap-4 lg:grid-cols-2">
            <!-- Active / Standalone Cap Trade-Off Breakdown -->
            <div class="rounded-lg border border-gray-200 bg-gray-50/70 p-4 dark:border-gray-700 dark:bg-gray-900/40 space-y-2.5">
              <p class="heading-sub">
                Trade-Off at {{ standaloneStop.mode === 'percent'
                  ? positionLabel(standaloneStop.enabled_value)
                  : `${standaloneStop.enabled_value}× (${money(standaloneStop.cap_amount)} max/trade)` }}
              </p>
              <div class="flex items-center justify-between gap-2">
                <span class="text-gray-600 dark:text-gray-400">
                  Saved on {{ standaloneStop.losses_capped }} oversized {{ standaloneStop.losses_capped === 1 ? 'loser' : 'losers' }}
                </span>
                <span class="font-semibold" :class="gain">{{ signed(standaloneStop.loss_cap_savings) }}</span>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-gray-600 dark:text-gray-400">
                  Cost of {{ standaloneStop.winners_stopped_out }} {{ standaloneStop.winners_stopped_out === 1 ? 'winner' : 'winners' }} stopped out intraday
                </span>
                <span class="font-semibold" :class="standaloneStop.winner_stopout_cost > 0 ? loss : ''">
                  {{ standaloneStop.winner_stopout_cost > 0 ? signed(-standaloneStop.winner_stopout_cost) : money(0) }}
                </span>
              </div>
              <div class="flex items-center justify-between gap-2 border-t border-gray-200 pt-2.5 dark:border-gray-700">
                <span class="font-semibold">Net Max-Loss Impact</span>
                <span class="text-base font-bold" :class="tone(standaloneStop.delta_pnl)">{{ signed(standaloneStop.delta_pnl) }}</span>
              </div>
            </div>

            <!-- Guru Finding / Recommendation -->
            <div class="flex flex-col justify-between rounded-lg border p-4 space-y-3" :class="guruStopAdvice.boxClass">
              <div class="space-y-1">
                <p class="font-semibold">{{ guruStopAdvice.headline }}</p>
                <p class="text-sm text-gray-700 dark:text-gray-300">{{ guruStopAdvice.detail }}</p>
              </div>
              <div v-if="guruStopAdvice.actionLabel" class="flex flex-wrap gap-2">
                <button type="button" class="btn-primary btn-sm" @click="guruStopAdvice.action()">
                  {{ guruStopAdvice.actionLabel }}
                </button>
              </div>
            </div>
          </div>

          <!-- Interactive Stop-Level Sweep Table -->
          <div class="overflow-x-auto">
            <table class="w-full text-right text-sm">
              <thead class="table-head">
                <tr>
                  <th class="table-th px-3 py-2 text-left">Max Loss Cap</th>
                  <th class="table-th px-3 py-2">Losers Capped</th>
                  <th class="table-th px-3 py-2">Winners Stopped (MAE)</th>
                  <th class="table-th px-3 py-2">Net Impact</th>
                  <th class="table-th px-3 py-2"></th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                <tr
                  v-for="pt in stopSweep.points"
                  :key="pointValue(pt)"
                  :class="isActiveCap(pt) ? 'bg-primary-50/50 dark:bg-primary-900/20' : ''"
                >
                  <th scope="row" class="table-th px-3 py-2 text-left">
                    <span>{{ pt.percent != null ? positionLabel(pt.percent) : `${pt.multiplier}× (${money(pt.cap_amount)})` }}</span>
                    <span
                      v-if="stopSweep.optimal_stop && pointValue(stopSweep.optimal_stop) === pointValue(pt)"
                      class="badge-success ml-2"
                    >Sweet Spot</span>
                  </th>
                  <td class="px-3 py-2">{{ pt.losses_capped }} ({{ signed(pt.loss_cap_savings) }})</td>
                  <td class="px-3 py-2" :class="pt.winners_stopped_out > 0 ? loss : 'text-gray-500 dark:text-gray-400'">
                    {{ pt.winners_stopped_out }}
                    <span v-if="pt.winner_stopout_cost > 0">({{ signed(-pt.winner_stopout_cost) }})</span>
                  </td>
                  <td class="px-3 py-2 font-semibold" :class="tone(pt.delta_pnl)">{{ signed(pt.delta_pnl) }}</td>
                  <td class="px-3 py-2">
                    <button
                      type="button"
                      class="btn-link text-xs"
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
        </div>
      </div>

      <section v-if="exitComparison?.available" class="card" aria-labelledby="exit-comparison-heading">
        <div class="card-body space-y-3">
          <div>
            <h3 id="exit-comparison-heading" class="heading-card">Profit-Taking Exit Comparison</h3>
            <p class="text-data-secondary mt-1">
              {{ exitComparison.mfe_covered_trades }}/{{ exitComparison.total_trades }} trades have verified positive MFE.
              {{ riskBasis }} Exit Impact shows the change from adding each exit to your active guardrails.
              Net Impact compares the combined result with actual P&amp;L. Stops take priority.
            </p>
            <p v-if="isHindsightStop" class="badge-warning mt-2">Hindsight Only</p>
          </div>
          <div class="overflow-x-auto">
            <table class="w-full text-right text-sm" aria-labelledby="exit-comparison-heading">
              <thead class="table-head">
                <tr>
                  <th class="table-th px-3 py-2 text-left">Strategy</th>
                  <th class="table-th px-3 py-2">Trades Changed</th>
                  <th class="table-th px-3 py-2">Gains Locked</th>
                  <th class="table-th px-3 py-2">Runner Upside Given Up</th>
                  <th class="table-th px-3 py-2">Exit Impact</th>
                  <th class="table-th px-3 py-2">Net Impact</th>
                  <th class="table-th px-3 py-2"><span class="sr-only">Apply exit</span></th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                <tr
                  v-for="model in exitComparison.models" :key="model.label"
                  :class="{ 'bg-primary-50 dark:bg-primary-900/20': isActiveExit(model) }"
                >
                  <th scope="row" class="table-th px-3 py-2 text-left">{{ model.label }}<span v-if="model.path_caveat">*</span></th>
                  <td class="px-3 py-2">{{ model.trades_modified }}</td>
                  <td class="px-3 py-2" :class="tone(model.gains_added)">{{ signed(model.gains_added) }}</td>
                  <td class="px-3 py-2" :class="tone(-model.upside_capped)">{{ signed(-model.upside_capped) }}</td>
                  <td class="px-3 py-2 font-semibold" :class="tone(model.exit_delta_pnl)">{{ signed(model.exit_delta_pnl) }}</td>
                  <td class="px-3 py-2" :class="tone(model.delta_pnl)">{{ signed(model.delta_pnl) }}</td>
                  <td class="px-3 py-2">
                    <button
                      type="button" class="btn-link min-w-12 text-xs" :disabled="isActiveExit(model)"
                      :aria-label="(isActiveExit(model) ? 'Active ' : 'Apply ') + model.label"
                      @click="changeExit(model.strategy, model.param)"
                    >{{ isActiveExit(model) ? 'Active' : 'Apply' }}</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="text-xs text-gray-600 dark:text-gray-400">
            *Summary MFE upper bound. Without tick-by-tick order we can’t tell if a winner returned to breakeven or hit a trailing stop before its peak.
          </p>
        </div>
      </section>

      <!-- Step 3: Plain-English Diagnostics Explaining WHY These Rules Matter -->
      <div>
        <h2 class="heading-section">Why These Rules Matter (From Your Actual Trades)</h2>
        <p class="text-data-secondary mt-1">
          These patterns come from your actual closed trades. Changing the replay rules leaves them unchanged.
        </p>
      </div>

      <div class="grid gap-5 lg:grid-cols-2">
        <!-- Diagnostic 1: Tilt Spiral -->
        <article class="card min-w-0">
          <div class="card-body">
            <h3 class="heading-card">1. Do You Tilt After Losing?</h3>
            <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ tiltSummary }}</p>
            <div class="mt-4 overflow-x-auto">
              <table class="w-full text-right text-sm">
                <thead class="table-head">
                  <tr>
                    <th class="table-th px-3 py-2 text-left">When You Entered</th>
                    <th class="table-th px-3 py-2">Trades</th>
                    <th class="table-th px-3 py-2">Win Rate</th>
                    <th class="table-th px-3 py-2">Avg P&amp;L</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                  <tr v-for="{ label, stats } in streaks" :key="label">
                    <th scope="row" class="table-th px-3 py-2 text-left">{{ label }}</th>
                    <td class="px-3 py-2">{{ stats.trades }}</td>
                    <td class="px-3 py-2">{{ rate(stats.win_rate, stats.trades) }}</td>
                    <td class="px-3 py-2" :class="tone(stats.avg_pnl)">{{ stats.trades ? signed(stats.avg_pnl) : '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <section v-if="reentry" class="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700">
              <h4 class="heading-sub">After a Loss: Same Ticker vs. Switching</h4>
              <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ reentrySummary }}</p>
              <div class="mt-4 overflow-x-auto">
                <table class="w-full text-right text-sm">
                  <thead class="table-head">
                    <tr>
                      <th class="table-th px-3 py-2 text-left">Post-Loss Target</th>
                      <th class="table-th px-3 py-2">Trades</th>
                      <th class="table-th px-3 py-2">Win Rate</th>
                      <th class="table-th px-3 py-2">Avg P&amp;L</th>
                      <th class="table-th px-3 py-2">Total P&amp;L</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-100 dark:divide-gray-700">
                    <tr v-for="{ label, stats } in reentryRows" :key="label">
                      <th scope="row" class="table-th px-3 py-2 text-left">{{ label }}</th>
                      <td class="px-3 py-2">{{ stats.trades }}</td>
                      <td class="px-3 py-2">{{ rate(stats.win_rate, stats.trades) }}</td>
                      <td class="px-3 py-2" :class="tone(stats.avg_pnl)">{{ stats.trades ? signed(stats.avg_pnl) : '—' }}</td>
                      <td class="px-3 py-2" :class="tone(stats.total_pnl)">{{ stats.trades ? signed(stats.total_pnl) : '—' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </article>

        <!-- Diagnostic 2: Ticker Focus -->
        <article class="card min-w-0">
          <div class="card-body">
            <h3 class="heading-card">2. Core Tickers vs. One-Off Chasing</h3>
            <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ tickerSummary }}</p>
            <p class="text-data-secondary mt-1">
              {{ focus.unique_symbols }} unique symbols traded · Your top 3 symbols make up {{ focus.top_three_share_pct }}% of all trades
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
        <article class="card">
          <div class="card-body space-y-4">
            <div>
              <h3 class="heading-card">3. Are Blowup Losses Erasing Your Wins?</h3>
              <p class="mt-1 text-sm text-gray-700 dark:text-gray-300">{{ tailSummary }}</p>
            </div>
            <div class="rounded-lg bg-gray-50 p-3.5 dark:bg-gray-900/50">
              <p class="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Worst Single Loss ÷ Biggest Single Win (Target: ≤ 1.0×)</p>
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
        <article class="card">
          <div class="card-body space-y-4">
            <div>
              <h3 class="heading-card">4. Green-to-Red Losers &amp; Note Habits</h3>
              <p class="text-data-secondary mt-1">Did losing stock trades start in profit before reversing, and are you journaling winners as well as losers?</p>
            </div>

            <div v-if="green.available" class="rounded-lg bg-gray-50 p-3.5 dark:bg-gray-900/50">
              <p class="font-medium">
                {{ green.went_green_count }} of {{ green.losing_trades_analyzed }} losing stock trades ({{ green.went_green_pct }}%) were profitable first
              </p>
              <dl class="mt-2.5 space-y-1.5 text-sm">
                <div v-for="step in funnel" :key="step.label" class="flex justify-between gap-2">
                  <dt class="text-gray-600 dark:text-gray-400">{{ step.label }}</dt>
                  <dd class="font-medium">{{ step.count }} ({{ step.pct }}%)</dd>
                </div>
              </dl>
            </div>
            <p v-else class="rounded-lg bg-gray-50 p-3 text-data-secondary dark:bg-gray-900/50">
              <strong>Green-to-Red tracking:</strong> Needs intraday price excursion (MFE) data on at least 5 losing stock trades to show how many losers were profitable first.
            </p>

            <div class="border-t border-gray-200 pt-4 dark:border-gray-700">
              <h4 class="heading-sub">Journal Note Balance</h4>
              <div class="mt-2 grid grid-cols-2 gap-3">
                <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-900/50">
                  <p class="text-xs text-gray-500 dark:text-gray-400">Trades with notes ({{ notes.noted_trades }})</p>
                  <p class="mt-0.5 font-semibold">{{ rate(notes.noted_win_rate, notes.noted_trades) }} win rate</p>
                </div>
                <div class="rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-900/50">
                  <p class="text-xs text-gray-500 dark:text-gray-400">Trades without notes ({{ notes.unnoted_trades }})</p>
                  <p class="mt-0.5 font-semibold">{{ rate(notes.unnoted_win_rate, notes.unnoted_trades) }} win rate</p>
                </div>
              </div>
              <p v-if="notes.loss_note_bias" class="callout-info mt-3">
                You mostly write notes after losses — try journaling your top winning setups too so you know exactly what to repeat.
              </p>
            </div>
          </div>
        </article>

        <article v-for="(card, index) in adaptiveCards" :key="card.title" class="card min-w-0">
          <div class="card-body space-y-4">
            <h3 class="heading-card">{{ index + 5 }}. {{ card.title }}</h3>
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
              <div v-if="group.rows.length" class="@container overflow-x-auto">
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
              <p v-else class="text-data-secondary">{{ group.empty }}</p>
              <p v-if="group.note" class="text-sm text-gray-700 dark:text-gray-300">{{ group.note }}</p>
            </section>
            <p v-if="card.note" class="callout-info">{{ card.note }}</p>
          </div>
        </article>
      </div>

      <footer class="text-data-secondary">
        Counterfactual replay based on your historical closed trades. MAE stop-outs use intraday stock or futures excursion data where available. Simulated caps exclude slippage and do not guarantee future execution or results.
      </footer>
    </div>
  </section>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import { Line } from 'vue-chartjs'
import { chartAccent, chartGain } from '@/lib/chartSetup'
import { useAnalytics } from '@/composables/useAnalytics'
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import api from '@/services/api'
import { diagnosticCards, profileLabel } from './disciplineDiagnostics'

const props = defineProps({ filters: { type: Object, default: () => ({}) } })
const { track } = useAnalytics()

const stopModes = { fixed: '$ Fixed', percent: '% Position' }
const stopCapMode = ref('fixed')
const isPercent = computed(() => stopCapMode.value === 'percent')
const stopLimitKey = computed(() => isPercent.value ? 'stopCapPercent' : 'stopCapMultiplier')
const positionLabel = value => `${value}% of position`

const controls = [
  {
    key: 'lockoutLosses', result: 'daily_loss_lockout',
    label: 'Daily Loss Lockout',
    values: [1, 2, 3, 4],
    describe: n => `Stop after ${n} ${n === 1 ? 'loss' : 'losses'}/day`,
    help: n => `Stop trading for the rest of the day once you have closed ${n} losing ${n === 1 ? 'trade' : 'trades'}.`
  },
  {
    key: 'stopCapMultiplier', result: 'hard_stop_cap',
    label: 'Max Loss Per Trade',
    get limitKey() { return stopLimitKey.value },
    get values() { return isPercent.value ? [1, 2, 3, 4, 5, 6, 8, 10] : [1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] },
    describe: n => `${n}× typical loss`,
    help: n => isPercent.value
      ? `Caps loss on each trade at ${n}% of its entry position size (ideal when your trade sizes vary).`
      : `Caps total dollar loss on any single trade at ${n}× your median losing trade (via a tighter stop or smaller size).`
  },
  {
    key: 'excludeOneOffTickers', result: 'exclude_one_off_tickers',
    label: 'Skip One-Off Tickers',
    help: () => 'Exclude symbols you only traded 1–2 times in this period (impulse / FOMO trades).'
  },
  {
    key: 'maxTradesPerDay', result: 'daily_trade_cap',
    label: 'Max Trades Per Day',
    values: [3, 5, 8, 10],
    describe: n => `Max ${n} trades/day`,
    help: n => `Stop opening new trades once you reach ${n} trades in a single session.`
  },
  {
    key: 'skipSameSymbolAfterLoss', result: 'skip_same_symbol_after_loss',
    label: 'Skip Same Ticker After Loss',
    help: () => 'Stay off a ticker after a loss until another trade closes flat or green.'
  },
  {
    key: 'lockInBigWinMultiplier', result: 'lock_in_big_wins',
    label: 'Lock In Big Wins',
    values: [2, 3, 5],
    describe: n => `${n}× typical win`,
    help: n => `Stop trading for the day after a win of ${n}× your typical win or more.`
  }
]

const defaults = { lockoutLosses: 2, stopCapMultiplier: 3, stopCapPercent: 3, maxTradesPerDay: 5, lockInBigWinMultiplier: 2 }
const limits = reactive({ ...defaults })
const enabled = reactive({})
const includeMaeStopouts = ref(true)
const presets = { recommended: 'Stop Tilt + Blowups', fomo: 'Core Tickers Only', reset: 'All Rules Off' }
const exitOptions = {
  none: {
    label: 'Actual Exits (Off)', initial: null,
    describe: () => 'Keep your recorded exits. Compare targets using maximum favorable excursion (MFE), the most a trade was up while open.'
  },
  fixed_target: {
    label: 'Fixed Target (R-Multiple)', initial: 2, values: [1, 1.5, 2, 2.5, 3, 4],
    describe: n => `Sell the full position at +${n}R if reached. This also caps larger winners at the target.`
  },
  breakeven_stop: {
    label: 'Breakeven Stop', initial: 1, values: [0.5, 1, 1.5, 2],
    describe: n => `Move the stop to breakeven after +${n}R. Upper bound: summary MFE lacks tick-by-tick order, so winners that returned to breakeven stay unchanged.`
  },
  partial_scale: {
    label: 'Partial Scale-Out (50%)', initial: 1.5, values: [1, 1.5, 2, 3],
    describe: n => `Exit half at +${n}R if reached and hold the remaining half to your actual exit.`
  },
  trailing_stop: {
    label: 'Trailing Profit Floor', initial: 35, values: [25, 35, 50],
    describe: n => `After +1R, limit giveback to ${n}% of MFE, keeping at least ${100 - n}% of the peak. Upper bound: summary MFE lacks tick-by-tick order.`
  }
}
const exitChoice = ref({ strategy: 'none', param: null })
const exitActive = computed(() => exitChoice.value.strategy !== 'none')
const isUpperBound = computed(() => ['breakeven_stop', 'trailing_stop'].includes(exitChoice.value.strategy))
const exitModel = computed(() => exitOptions[exitChoice.value.strategy])
const isActiveExit = ({ strategy, param }) => strategy === exitChoice.value.strategy && param === exitChoice.value.param

function changeExit(strategy, param = exitOptions[strategy].initial) {
  if (isActiveExit({ strategy, param })) return
  exitChoice.value = { strategy, param }
  track('discipline_simulator_exit_changed', { strategy, param })
}

function setPreset(name) {
  exitChoice.value = { strategy: 'none', param: null }
  stopCapMode.value = 'fixed'
  Object.assign(limits, defaults)
  enabled.lockoutLosses = enabled.stopCapMultiplier = name === 'recommended'
  enabled.excludeOneOffTickers = name === 'fomo'
  enabled.maxTradesPerDay = false
  enabled.skipSameSymbolAfterLoss = enabled.lockInBigWinMultiplier = false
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
    limit: limits[stopChange ? stopLimitKey.value : rule] ?? null,
    ...(stopChange ? { mode: stopCapMode.value } : {}),
    include_mae_stopouts: includeMaeStopouts.value,
    active_rules_count: activeCount.value
  })
}

function isolateRule(key) {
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
const anyRuleActive = computed(() => activeCount.value > 0)
const activePreset = computed(() => {
  if (exitActive.value) return ''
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

const params = computed(() => {
  const { startDate, endDate, accounts } = resolveMonthlyFilterParams(props.filters)
  return {
    startDate: startDate || undefined,
    endDate: endDate || undefined,
    accounts: (Array.isArray(accounts) ? accounts.join(',') : accounts) || undefined,
    exitStrategy: exitChoice.value.strategy,
    exitParam: exitChoice.value.param,
    lockoutLosses: enabled.lockoutLosses ? limits.lockoutLosses : 0,
    stopCapMode: stopCapMode.value,
    stopCapPercent: enabled.stopCapMultiplier && isPercent.value ? limits.stopCapPercent : 0,
    stopCapMultiplier: enabled.stopCapMultiplier && !isPercent.value ? limits.stopCapMultiplier : 0,
    includeMaeStopouts: includeMaeStopouts.value,
    excludeOneOffTickers: enabled.excludeOneOffTickers,
    maxTradesPerDay: enabled.maxTradesPerDay ? limits.maxTradesPerDay : 0,
    skipSameSymbolAfterLoss: enabled.skipSameSymbolAfterLoss,
    lockInBigWinMultiplier: enabled.lockInBigWinMultiplier ? limits.lockInBigWinMultiplier : 0
  }
})

let requestId = 0
async function load() {
  const id = ++requestId
  loading.value = true
  error.value = false
  try {
    const response = await api.get('/behavioral-analytics/discipline-simulator', { params: params.value })
    if (id !== requestId) return
    data.value = response.data.data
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

const { formatCurrency, formatSignedCurrency } = useCurrencyFormatter()
const money = value => formatCurrency(value, { currency: currency.value })
const signed = value => formatSignedCurrency(value, { currency: currency.value })
const optionLabel = (rule, value) => {
  if (rule.limitKey === 'stopCapPercent') return positionLabel(value)
  if (rule.key === 'stopCapMultiplier' && data.value?.ready && data.value?.summary?.median_loss > 0) {
    const cap = Math.round(value * data.value.summary.median_loss * 100) / 100
    return `${value}× typical (${money(cap)} max/trade)`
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
const bestPlan = computed(() => data.value?.ready && data.value.best_plan)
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
    lockInBigWinMultiplier: r.lock_in_big_win_multiplier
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
const maeStopLabel = computed(() => data.value?.ready && !hasMaeCoverage.value
  ? 'Intraday MAE stop-outs unavailable (no stock or futures MAE data yet)'
  : 'Simulate realistic intraday stop-outs (recommended)')
const isHindsightStop = computed(() => Boolean(data.value?.ready && enabled.stopCapMultiplier && (!hasMaeCoverage.value || !includeMaeStopouts.value)))
const standaloneStop = computed(() => data.value.individual_rules.hard_stop_cap)

const stopBreakdown = computed(() => {
  const s = summary.value
  if (!enabled.stopCapMultiplier || !(s.losses_capped > 0 || s.winners_stopped_out > 0)) return ''
  const savings = `Max-loss cap: +${money(s.loss_cap_savings)} saved on ${s.losses_capped} oversized ${s.losses_capped === 1 ? 'loser' : 'losers'}`
  return isHindsightStop.value
    ? `${savings} (hindsight ceiling — assumes 0 winners were stopped out intraday).`
    : `${savings}, minus ${money(s.winner_stopout_cost)} from ${s.winners_stopped_out} ${s.winners_stopped_out === 1 ? 'winner' : 'winners'} stopped out intraday.`
})

const verdict = computed(() => {
  const s = summary.value
  const total = data.value.trade_count
  if (!anyRuleActive.value) {
    return {
      toneClass: 'callout-info',
      headline: 'All rules are off — showing your actual trading history',
      detail: `Toggle any rule below or pick a preset to see how it would have changed your ${money(s.actual_pnl)} P&L across ${total} trades.`
    }
  }
  const changePhrase = s.trades_removed > 0
    ? `After skipping ${s.trades_removed} ${s.trades_removed === 1 ? 'trade' : 'trades'}, your`
    : 'Your'

  if (s.flipped_profitable) {
    return {
      toneClass: 'callout-success',
      headline: `These rules would have flipped you profitable (${money(s.actual_pnl)} → ${money(s.simulated_pnl)})`,
      detail: `${changePhrase} rules would have saved ${signed(s.delta_pnl)} across ${total} closed trades.`
    }
  }
  if (s.delta_pnl > 0) {
    return {
      toneClass: 'callout-success',
      headline: `These rules would have improved your P&L by ${signed(s.delta_pnl)}`,
      detail: `${changePhrase} simulated P&L moves from ${money(s.actual_pnl)} to ${money(s.simulated_pnl)} across ${total} closed trades.`
    }
  }
  if (s.delta_pnl < 0) {
    return {
      toneClass: 'callout-warning',
      headline: `These rules would have reduced your P&L by ${signed(s.delta_pnl)}`,
      detail: `${changePhrase} P&L drops from ${money(s.actual_pnl)} to ${money(s.simulated_pnl)}. Check the Stop-Loss Reality Check or click a single rule below to find what fits your style.`
    }
  }
  return {
    toneClass: 'callout-info',
    headline: s.trades_affected > 0 ? 'These rules would have left your P&L unchanged' : 'No trades triggered the active rules',
    detail: `Your P&L stays ${money(s.actual_pnl)} across all ${total} trades. Try a tighter limit or toggle another rule below.`
  }
})

const kpis = computed(() => {
  const s = summary.value
  const affectedParts = [`${s.trades_removed} skipped`, `${s.losses_capped} losses capped`]
  if (s.winners_stopped_out > 0) affectedParts.push(`${s.winners_stopped_out} winners stopped`)
  if (s.exit_trades_modified > 0) affectedParts.push(`${s.exit_trades_modified} exits changed`)
  return [
    { label: 'Your Actual P&L', value: s.actual_pnl, text: money(s.actual_pnl), detail: `${s.actual_win_rate}% win rate · ${data.value.trade_count} trades` },
    {
      label: 'With Active Rules',
      hindsight: isHindsightStop.value,
      upperBound: isUpperBound.value,
      value: s.simulated_pnl,
      text: money(s.simulated_pnl),
      flipped: s.flipped_profitable,
      detail: s.trades_removed === data.value.trade_count ? 'No trades retained' : `${s.simulated_win_rate}% win rate`
    },
    {
      label: 'Rules Impact (Difference)',
      value: s.delta_pnl,
      text: signed(s.delta_pnl),
      detail: `Profit Factor ${s.actual_profit_factor ?? '—'} → ${s.simulated_profit_factor ?? '—'}`
    },
    { label: 'Trades Changed', text: s.trades_affected, detail: affectedParts.join(' · ') }
  ]
})

const impacts = computed(() => {
  const rows = []
  for (const rule of controls) {
    const result = data.value.individual_rules[rule.result]
    if (!result) continue
    let setting = rule.describe?.(result.enabled_value)
    let impactNote = `${result.trades_removed} trades skipped`
    if (rule.key === 'stopCapMultiplier') {
      if (result.mode === 'percent') setting = positionLabel(result.enabled_value)
      else if (result.cap_amount != null) setting = `${money(result.cap_amount)} max/trade (${result.enabled_value}×)`
      impactNote = result.winners_stopped_out > 0
        ? `${result.losses_capped} losers capped · ${result.winners_stopped_out} winners stopped`
        : `${result.losses_capped} oversized losses capped`
    } else if (rule.key === 'excludeOneOffTickers') {
      setting = `${result.unique_one_off_symbols} one-off symbols`
      impactNote = `${result.trades_removed} one-off trades skipped`
    } else if (rule.key === 'maxTradesPerDay') {
      impactNote = `${result.trades_removed} extra trades skipped`
    } else if (rule.key === 'skipSameSymbolAfterLoss') {
      setting = 'Until another trade closes flat or green'
    } else if (rule.key === 'lockInBigWinMultiplier') {
      setting = optionLabel(rule, result.enabled_value)
    }
    rows.push({ key: rule.key, label: rule.label, setting, delta: result.delta_pnl, impactNote })
  }
  return rows.sort((a, b) => b.delta - a.delta)
})

const guruStopAdvice = computed(() => {
  const sw = stopSweep.value
  if (!sw) return { boxClass: 'border-gray-200 dark:border-gray-700', headline: '', detail: '' }
  const opt = sw.optimal_stop
  const percentMode = sw.mode === 'percent'
  const range = percentMode ? '1%–10% of position' : '1.5×–10×'
  const bestNonStop = impacts.value.find(item => item.key !== 'stopCapMultiplier' && item.delta > 0)

  if (!sw.mae_adjusted) {
    return {
      boxClass: 'border-yellow-200 bg-yellow-50/60 dark:border-yellow-800 dark:bg-yellow-900/15',
      headline: sw.mae_covered_winners > 0
        ? 'MAE winner stop-outs are currently turned off'
        : 'Upper-bound estimate — no intraday MAE on winners yet',
      detail: sw.mae_covered_winners > 0
        ? `Turn on "${maeStopLabel.value}" to see how many of your ${sw.mae_covered_winners} MAE-tracked winners would have been stopped out.`
        : 'None of your winning trades in this range have intraday stock or futures MAE data yet, so this cap only clips closed losers and does not deduct winners that dipped deep before recovering.',
      actionLabel: sw.mae_covered_winners > 0 ? 'Turn On MAE Reality Check' : null,
      action: () => { includeMaeStopouts.value = true }
    }
  }

  if (opt) {
    const alreadyActive = isActiveCap(opt)
    const label = percentMode ? positionLabel(opt.percent) : `${money(opt.cap_amount)}/trade (${opt.multiplier}× typical)`
    const level = percentMode ? `${opt.percent}%` : `${opt.multiplier}×`
    return {
      boxClass: 'border-green-200 bg-green-50/60 dark:border-green-800 dark:bg-green-900/15',
      headline: `Your sweet-spot cap: ${label}`,
      detail: `Across ${range} caps, ${level} delivers the highest net gain (${signed(opt.delta_pnl)}): capping ${opt.losses_capped} oversized ${opt.losses_capped === 1 ? 'loser' : 'losers'} while stopping out ${opt.winners_stopped_out} ${opt.winners_stopped_out === 1 ? 'winner' : 'winners'}.`,
      actionLabel: alreadyActive ? null : `Apply ${percentMode ? level : money(opt.cap_amount)} Sweet Spot`,
      action: () => applyStopCap(opt, 'sweet_spot')
    }
  }

  if (bestNonStop) {
    return {
      boxClass: 'border-yellow-200 bg-yellow-50/60 dark:border-yellow-800 dark:bg-yellow-900/15',
      headline: 'Tight hard stops choke too many of your winning trades',
      detail: `None of the tested caps (${range}) improves net P&L. Your highest-impact lever isn’t a tighter stop — it’s ${bestNonStop.label} (${signed(bestNonStop.delta)}).`,
      actionLabel: `Isolate ${bestNonStop.label}`,
      action: () => isolateRule(bestNonStop.key)
    }
  }

  return {
    boxClass: 'border-gray-200 bg-gray-50/70 dark:border-gray-700 dark:bg-gray-900/40',
    headline: 'Tight hard stops hurt your winning trades in this sample',
    detail: `None of the tested caps (${range}) improves net P&L after accounting for winners stopped out before recovery.`
  }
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
      series('With Active Rules', simulated, chartGain(1))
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
        maxTicksLimit: 8,
        callback(value) {
          const date = this.getLabelForValue(value)
          return this.chart.width < 500 ? date.slice(5) : date
        }
      }
    },
    y: { ticks: { callback: value => money(value) } }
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

const tiltSummary = computed(() => {
  const t = diagnostics.value.tilt_spiral
  if (!t.after_two_plus_losses.trades) {
    return 'You have no trades entered after 2+ consecutive losses in this period.'
  }
  const refBucket = t.after_win.trades >= 3 ? t.after_win : t.fresh_day
  const refName = t.after_win.trades >= 3 ? 'after a win' : 'on your first trade'
  if (t.after_two_plus_losses.avg_pnl < 0) {
    return `After 2+ losses in a row, your win rate is ${t.after_two_plus_losses.win_rate}% (avg ${signed(t.after_two_plus_losses.avg_pnl)}/trade) vs. ${refBucket.win_rate}% ${refName}.`
  }
  return `You stay composed after 2+ losses in a row (${t.after_two_plus_losses.win_rate}% win rate, avg ${signed(t.after_two_plus_losses.avg_pnl)}/trade).`
})

const reentry = computed(() => diagnostics.value.post_loss_reentry)
const reentryRows = computed(() => [
  { label: 'Same ticker as the loss', stats: reentry.value.same_symbol },
  { label: 'Switched to a different ticker', stats: reentry.value.different_symbol }
])

const reentrySummary = computed(() => {
  const { same_symbol: same, different_symbol: switched } = reentry.value
  if (same.trades + switched.trades === 0) {
    return 'No trades entered after a closed loss in this period.'
  }
  if (same.trades < 3 || switched.trades < 3) {
    return 'Not enough trades to compare yet — each group needs at least 3 post-loss trades.'
  }

  const comparison = `${signed(same.avg_pnl)} per trade (${same.win_rate}% win rate, ${signed(same.total_pnl)} total) ` +
    `vs. ${signed(switched.avg_pnl)} per trade (${switched.win_rate}% win rate) when switching`
  // Rates arrive in tenths of a percentage point. Keep exact five-point gaps at the threshold.
  const winRateGap = Math.round((switched.win_rate - same.win_rate) * 10) / 10
  if (same.avg_pnl < switched.avg_pnl && (same.avg_pnl < 0 || winRateGap >= 5)) {
    return `Watch for revenge trading — same-ticker re-entries averaged ${comparison}.`
  }
  if (same.avg_pnl >= 0 && same.avg_pnl >= switched.avg_pnl) {
    return `You stayed composed on same-ticker re-entries, averaging ${comparison}.`
  }
  return `Same-ticker re-entries averaged ${comparison}.`
})

const focus = computed(() => diagnostics.value.ticker_focus)
const tickerGroups = computed(() => [
  { label: 'Core tickers (5+ trades each)', trades: focus.value.core_trades, rate: focus.value.core_win_rate, pnl: focus.value.core_pnl },
  { label: 'One-off tickers (1–2 trades each)', trades: focus.value.one_off_trades, rate: focus.value.one_off_win_rate, pnl: focus.value.one_off_pnl }
])

const tickerSummary = computed(() => {
  const f = focus.value
  if (f.one_off_trades && f.one_off_pnl < 0) {
    return `One-off tickers (1–2 trades each) cost you ${money(f.one_off_pnl)}, while your core tickers (5+ trades) made ${signed(f.core_pnl)}.`
  }
  if (f.core_trades) {
    return `Your repeat core tickers account for ${f.core_trades} trades (${signed(f.core_pnl)}) across ${f.core_symbols_count} symbols.`
  }
  return `Your trades are spread across ${f.unique_symbols} symbols with no symbol traded 5+ times yet.`
})

const tail = computed(() => diagnostics.value.tail_risk)
const riskRatio = computed(() => tail.value.worst_loss_to_best_win_ratio)
const riskTone = computed(() => riskRatio.value == null ? '' : riskRatio.value <= 1 ? gain
  : riskRatio.value <= 1.5 ? 'text-yellow-700 dark:text-yellow-400' : loss)

const tailSummary = computed(() => {
  if (riskRatio.value == null) return 'No losing trades to compare against your biggest winner.'
  if (riskRatio.value <= 1) return 'Healthy downside control — your worst single loss is smaller than your biggest win.'
  if (riskRatio.value <= 1.5) return 'Your worst single loss is slightly larger than your biggest win. Tightening max risk keeps this under 1.0×.'
  return `Your single worst loss is ${riskRatio.value}× larger than your biggest win — one bad trade can wipe out multiple winners.`
})

const notes = computed(() => diagnostics.value.journaling_balance)
const green = computed(() => diagnostics.value.green_to_red)
const funnel = computed(() => [
  { label: 'Reached any unrealized profit', count: green.value.went_green_count, pct: green.value.went_green_pct },
  { label: 'Up at least 50% of eventual loss', count: green.value.reached_half_loss_count, pct: green.value.reached_half_loss_pct },
  { label: 'Up at least 100% (+1R) before turning red', count: green.value.reached_full_r_count, pct: green.value.reached_full_r_pct }
])
</script>
