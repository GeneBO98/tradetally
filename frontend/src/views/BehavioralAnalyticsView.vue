<template>
    <div class="content-wrapper py-5">
        <StickyFilterBar
            v-if="hasAccess"
            v-model:overlay-open="filterOverlayOpen"
            :filters="filters"
            :anchor="filterCardRef"
            overlay
            keep-mounted
        >
            <TradeFilters :dialog-open="filterOverlayOpen" v-if="!initialLoading" @filter="handleFilter" />
        </StickyFilterBar>

        <!-- Back Button and Title -->
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
                <button type="button" @click="goBack" class="btn-icon" aria-label="Back" title="Back">
                    <ChevronLeftIcon class="h-5 w-5" aria-hidden="true" />
                </button>
                <h1 class="heading-page">Behavioral Analytics</h1>
            </div>
            <div v-if="hasAccess && !initialLoading" ref="filterCardRef" class="ml-auto flex items-center gap-2">
                <span class="text-data-secondary">{{ dateRangeLabel }}</span>
                <FilterButton class="btn-sm" :open="filterOverlayOpen" :filters="filters" @click="filterOverlayOpen = true" />
            </div>
        </div>

        <!-- Pro onboarding: step 1 -->
        <OnboardingCard
            v-if="authStore.proOnboardingStep === 1"
            :step="1"
            :total-steps="3"
            :next-step="2"
            tour-type="pro"
            title="Behavioral Analytics"
            description="Detect revenge trading, overtrading, and FOMO patterns. Understand your psychological edge."
            cta-label="Next: Watchlists"
            cta-route="markets"
        />

        <!-- Initial Loading State - only shows on first load -->
        <div v-if="initialLoading" class="flex justify-center py-12">
            <div
                class="spinner spinner-lg"
            ></div>
        </div>

        <!-- Main Content - stays mounted after initial load to prevent infinite loop -->
        <div v-else class="space-y-4 relative">
            <!-- Subtle refresh indicator -->
            <div v-if="loading" class="absolute top-0 right-0 z-10">
                <div
                    class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700"
                >
                    <div
                        class="spinner spinner-xs"
                    ></div>
                    <span class="text-xs text-gray-600 dark:text-gray-400"
                        >Updating...</span
                    >
                </div>
            </div>
            <!-- Section Tabs -->
            <div class="border-b border-gray-200 dark:border-gray-700">
                <nav class="-mb-px flex space-x-3 overflow-x-auto sm:space-x-8" aria-label="Behavioral analytics sections">
                    <button
                        v-for="tab in behavioralTabs"
                        :key="tab.id"
                        @click="router.replace({ query: { ...route.query, tab: tab.id } })"
                        :aria-current="activeBehavioralTab === tab.id ? 'page' : undefined"
                        :class="[ 'tab', activeBehavioralTab === tab.id ? 'tab-active' : 'tab-inactive' ]"
                    >
                        {{ tab.label }}
                    </button>
                </nav>
            </div>

            <ProUpgradePrompt
                v-if="!hasAccess"
                variant="card"
                feature="behavioral_analytics"
                feature-name="Behavioral Analytics"
                :description="activeBehavioralTab === 'simulator'
                    ? 'Upgrade to Pro to replay your trades with different risk rules in the What-If Discipline Simulator.'
                    : 'Spot emotional trading patterns like revenge trading, overtrading, and FOMO in your own trades.'"
            />
        </div>

        <div v-if="hasAccess && !initialLoading" class="mt-4 space-y-6">
            <DisciplineSimulator v-if="activeBehavioralTab === 'simulator'" :filters="filters" />

            <div v-if="activeBehavioralTab === 'overview'">
                <button
                    @click="analyzeHistoricalTrades"
                    :disabled="loadingHistorical"
                    class="btn-secondary btn-sm"
                >
                    <svg
                        class="w-4 h-4 mr-2 flex-shrink-0"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                    >
                        <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"
                        />
                    </svg>
                    <span
                        v-if="loadingHistorical"
                        class="flex items-center"
                    >
                        <div
                            class="spinner spinner-xs spinner-current mr-2"
                        ></div>
                        Analyzing Historical Trades...
                    </span>
                    <span v-else> Analyze Historical Trades </span>
                </button>
            </div>

            <!-- Active Alerts -->
            <div v-if="activeBehavioralTab === 'overview' && activeAlerts.length > 0" class="space-y-4">
                <h2 class="heading-section">Active Alerts</h2>
                <div class="grid gap-4">
                    <div
                        v-for="alert in activeAlerts"
                        :key="alert.id"
                        class="card"
                        :class="{ 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/10': alert.alert_type === 'warning', 'border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-900/10': alert.alert_type === 'recommendation', 'border-red-300 dark:border-red-700 bg-red-100 dark:bg-red-900/20': alert.alert_type === 'blocking', }"
                    >
                        <div class="card-body">
                            <div class="flex items-start justify-between">
                                <div class="flex-1">
                                    <h3 class="heading-card">
                                        {{ alert.title }}
                                    </h3>
                                    <p
                                        class="text-gray-600 dark:text-gray-400 mt-1"
                                    >
                                        {{ alert.message }}
                                    </p>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-500 mt-2"
                                    >
                                        {{ formatDate(alert.created_at) }}
                                    </p>
                                </div>
                                <button
                                    @click="acknowledgeAlert(alert.id)"
                                    class="btn-secondary btn-sm ml-4"
                                >
                                    Acknowledge
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div v-if="activeBehavioralTab === 'overview' && overview" class="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div v-for="metric in overviewMetrics" :key="metric.label" class="card">
                    <div class="card-body">
                        <p class="text-sm text-gray-600 dark:text-gray-400">{{ metric.label }}</p>
                        <p class="mt-2 text-2xl font-semibold tabular-nums">{{ metric.value }}</p>
                        <p v-if="metric.hint" class="mt-1 text-xs text-gray-500 dark:text-gray-400">{{ metric.hint }}</p>
                    </div>
                </div>
            </div>

            <div v-if="activeBehavioralTab === 'overview' && Number(revengeAnalysis?.statistics?.total_events) > 0" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                <!-- Revenge Trading Score -->
                <div class="card">
                    <div class="card-body">
                        <div class="flex items-center">
                            <div class="flex-shrink-0">
                                <div
                                    class="h-8 w-8 rounded-full bg-red-100 dark:bg-red-900/20 flex items-center justify-center"
                                >
                                    <svg
                                        class="h-5 w-5 text-red-600 dark:text-red-400"
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                    >
                                        <path
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                            stroke-width="2"
                                            d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
                                        />
                                    </svg>
                                </div>
                            </div>
                            <div class="ml-5 w-0 flex-1">
                                <dl>
                                    <dt
                                        class="text-sm font-medium text-gray-500 dark:text-gray-400"
                                    >
                                        Losses followed by revenge trades
                                    </dt>
                                    <dd
                                        class="text-lg font-medium text-gray-900 dark:text-white"
                                    >
                                        {{
                                            revengeAnalysis?.statistics
                                                ?.total_events || 0
                                        }}
                                    </dd>
                                </dl>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Loss Rate -->
                <div class="card">
                    <div class="card-body">
                        <div class="flex items-center">
                            <div class="flex-shrink-0">
                                <div
                                    class="h-8 w-8 rounded-full bg-yellow-100 dark:bg-yellow-900/20 flex items-center justify-center"
                                >
                                    <svg
                                        class="h-5 w-5 text-yellow-600 dark:text-yellow-400"
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                    >
                                        <path
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                            stroke-width="2"
                                            d="M13 17h8m0 0V9m0 8l-8-8-4 4-6-6"
                                        />
                                    </svg>
                                </div>
                            </div>
                            <div class="ml-5 w-0 flex-1">
                                <dl>
                                    <dt
                                        class="text-sm font-medium text-gray-500 dark:text-gray-400 truncate"
                                    >
                                        Revenge Trading Loss Rate
                                    </dt>
                                    <dd
                                        class="text-lg font-medium text-gray-900 dark:text-white"
                                    >
                                        {{
                                            revengeAnalysis?.statistics
                                                ?.loss_rate || 0
                                        }}%
                                    </dd>
                                </dl>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Average Duration -->
                <div class="card">
                    <div class="card-body">
                        <div class="flex items-center">
                            <div class="flex-shrink-0">
                                <div
                                    class="h-8 w-8 rounded-full bg-primary-100 dark:bg-primary-900/20 flex items-center justify-center"
                                >
                                    <svg
                                        class="h-5 w-5 text-primary-700 dark:text-primary-400"
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                    >
                                        <path
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                            stroke-width="2"
                                            d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                                        />
                                    </svg>
                                </div>
                            </div>
                            <div class="ml-5 w-0 flex-1">
                                <dl>
                                    <dt
                                        class="text-sm font-medium text-gray-500 dark:text-gray-400 truncate"
                                    >
                                        Avg Duration
                                    </dt>
                                    <dd
                                        class="text-lg font-medium text-gray-900 dark:text-white"
                                    >
                                        {{
                                            Math.round(
                                                revengeAnalysis?.statistics
                                                    ?.avg_duration_minutes || 0,
                                            )
                                        }}m
                                    </dd>
                                </dl>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Total P&L -->
                <div class="card">
                    <div class="card-body">
                        <div class="flex items-center">
                            <div class="flex-shrink-0">
                                <div
                                    class="h-8 w-8 rounded-full flex items-center justify-center"
                                    :class="{ 'bg-green-100 dark:bg-green-900/20': parseFloat( revengeAnalysis?.statistics ?.total_additional_loss || 0, ) < 0, 'bg-red-100 dark:bg-red-900/20': parseFloat( revengeAnalysis?.statistics ?.total_additional_loss || 0, ) > 0, 'bg-gray-100 dark:bg-gray-900/20': parseFloat( revengeAnalysis?.statistics ?.total_additional_loss || 0, ) === 0, }"
                                >
                                    <svg
                                        class="h-5 w-5"
                                        :class="{
                                            'text-green-700 dark:text-green-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) < 0,
                                            'text-red-600 dark:text-red-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) > 0,
                                            'text-gray-600 dark:text-gray-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) === 0,
                                        }"
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                    >
                                        <path
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                            stroke-width="2"
                                            d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1"
                                        />
                                    </svg>
                                </div>
                            </div>
                            <div class="ml-5 w-0 flex-1">
                                <dl>
                                    <dt
                                        class="text-sm font-medium text-gray-500 dark:text-gray-400 truncate"
                                    >
                                        <span
                                            v-if="
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) < 0
                                            "
                                            >Total Losses Recovered</span
                                        >
                                        <span
                                            v-else-if="
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) > 0
                                            "
                                            >Total Losses Increased</span
                                        >
                                        <span v-else>Total Revenge P&L</span>
                                    </dt>
                                    <dd
                                        class="text-lg font-medium"
                                        :class="{
                                            'text-green-700 dark:text-green-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) < 0,
                                            'text-red-600 dark:text-red-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) > 0,
                                            'text-gray-600 dark:text-gray-400':
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) === 0,
                                        }"
                                    >
                                        <span
                                            v-if="
                                                parseFloat(
                                                    revengeAnalysis?.statistics
                                                        ?.total_additional_loss ||
                                                        0,
                                                ) < 0
                                            "
                                        >
                                            {{ money(Math.abs( parseFloat( revengeAnalysis ?.statistics ?.total_additional_loss || 0))) }}
                                        </span>
                                        <span v-else>
                                            {{ money(parseFloat( revengeAnalysis?.statistics ?.total_additional_loss || 0)) }}
                                        </span>
                                    </dd>
                                </dl>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <BehaviorPatterns
                v-if="activeBehavioralTab === 'patterns'"
                :filters="behaviorScope"
                @open-settings="router.replace({ query: { ...route.query, tab: 'settings' } })"
                @open-simulator="router.replace({ query: { ...route.query, tab: 'simulator' } })"
            />

            <!-- Behavioral Insights -->
            <div v-if="activeBehavioralTab === 'overview' && insights" class="card">
                <div class="card-body">
                    <h3
                        class="heading-card mb-6"
                    >
                        Behavioral Insights
                    </h3>

                    <!-- Overall Risk Score -->
                    <div class="mb-6">
                        <div class="flex items-center justify-between mb-2">
                            <span
                                class="text-sm font-medium text-gray-700 dark:text-gray-300"
                                >Overall Risk Score</span
                            >
                            <span
                                class="text-lg font-bold text-gray-900 dark:text-white"
                                >{{ insights.overallRisk.score }}/100</span
                            >
                        </div>
                        <div
                            class="w-full bg-gray-200 rounded-full h-2 dark:bg-gray-700"
                        >
                            <div
                                class="h-2 rounded-full transition-all duration-300"
                                :class="{ 'bg-green-600': insights.overallRisk.level === 'low', 'bg-yellow-600': insights.overallRisk.level === 'medium', 'bg-red-600': insights.overallRisk.level === 'high', }"
                                :style="{
                                    width: `${insights.overallRisk.score}%`,
                                }"
                            ></div>
                        </div>
                        <p
                            class="text-sm text-gray-600 dark:text-gray-400 mt-2"
                        >
                            {{ insights.overallRisk.description }}
                        </p>
                        <div
                            v-if="insights.overallRisk.components"
                            class="mt-4 grid grid-cols-2 md:grid-cols-5 gap-2"
                        >
                            <div
                                v-for="component in riskComponentRows"
                                :key="component.key"
                                class="rounded-md border border-gray-200 dark:border-gray-700 px-3 py-2"
                            >
                                <p
                                    class="text-xs text-gray-500 dark:text-gray-400"
                                >
                                    {{ component.label }}
                                </p>
                                <p
                                    class="text-sm font-semibold text-gray-900 dark:text-white"
                                >
                                    {{ component.value }}
                                </p>
                            </div>
                        </div>
                    </div>

                    <!-- Insights List -->
                    <div class="space-y-4">
                        <div
                            v-for="insight in insights.insights"
                            :key="insight.title"
                            class="p-4 rounded-lg border"
                            :class="{ 'border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/10': insight.severity === 'high', 'border-yellow-200 bg-yellow-50 dark:border-yellow-800 dark:bg-yellow-900/10': insight.severity === 'medium', 'border-primary-200 bg-primary-50 dark:border-primary-800 dark:bg-primary-900/10': insight.severity === 'low', }"
                        >
                            <h4
                                class="heading-card"
                            >
                                {{ insight.title }}
                            </h4>
                            <p
                                class="text-sm text-gray-600 dark:text-gray-400 mt-1"
                            >
                                {{ insight.message }}
                            </p>
                            <p
                                class="text-sm font-medium text-gray-700 dark:text-gray-300 mt-2 flex items-start"
                            >
                                <MdiIcon
                                    :icon="mdiLightbulb"
                                    :size="16"
                                    class="mr-1.5 mt-0.5 flex-shrink-0"
                                />
                                <span>{{ insight.recommendation }}</span>
                            </p>
                        </div>
                    </div>

                    <!-- Recommendations -->
                    <div v-if="insights.recommendations?.length" class="mt-6">
                        <h4
                            class="heading-card mb-3"
                        >
                            Recommended Actions
                        </h4>
                        <div class="space-y-3">
                            <div
                                v-for="rec in insights.recommendations"
                                :key="rec.action"
                                class="flex items-start space-x-3"
                            >
                                <span
                                    class="inline-flex px-2 py-1 text-xs font-semibold rounded whitespace-nowrap mt-0.5 flex-shrink-0 w-16 justify-center"
                                    :class="{
                                        'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400':
                                            rec.priority === 'high',
                                        'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/20 dark:text-yellow-400':
                                            rec.priority === 'medium',
                                        'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300':
                                            rec.priority === 'low',
                                    }"
                                >
                                    {{ rec.priority.toUpperCase() }}
                                </span>
                                <div class="flex-1 min-w-0">
                                    <p
                                        class="text-sm font-medium text-gray-900 dark:text-white leading-relaxed"
                                    >
                                        {{ rec.action }}
                                    </p>
                                    <p
                                        class="text-xs text-gray-500 dark:text-gray-400 mt-1 leading-relaxed"
                                    >
                                        {{ rec.benefit }}
                                    </p>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Trading Personality Profiling -->
            <BehavioralPersonality
                v-if="activeBehavioralTab === 'overview'"
                :personality-data="personalityData"
                :loading-personality="loadingPersonality"
                @analyze="analyzePersonality"
                @view-strategy="viewTradesByStrategy"
            />

            <!-- Risk Level Legend -->
            <div v-if="activeBehavioralTab === 'settings'" class="card">
                <div class="card-body">
                    <h3
                        class="heading-card mb-4"
                    >
                        Risk Level Legend
                    </h3>
                    <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div class="flex items-center space-x-3">
                            <span
                                class="badge-danger"
                            >
                                HIGH RISK
                            </span>
                            <span
                                class="text-sm text-gray-600 dark:text-gray-400"
                            >
                                Poor trade quality indicators, large position
                                increases
                            </span>
                        </div>
                        <div class="flex items-center space-x-3">
                            <span
                                class="badge-warning"
                            >
                                MEDIUM RISK
                            </span>
                            <span
                                class="text-sm text-gray-600 dark:text-gray-400"
                            >
                                Some poor trade quality indicators, moderate
                                position changes
                            </span>
                        </div>
                        <div class="flex items-center space-x-3">
                            <span
                                class="badge-primary"
                            >
                                LOW RISK
                            </span>
                            <span
                                class="text-sm text-gray-600 dark:text-gray-400"
                            >
                                Good trade quality with minor behavioral
                                patterns
                            </span>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Settings -->
            <div v-if="activeBehavioralTab === 'settings'" class="card">
                <div class="card-body">
                    <h3
                        class="heading-card mb-6"
                    >
                        Behavioral Settings
                    </h3>
                    <div class="space-y-6">
                        <!-- Revenge Trading Detection -->
                        <div>
                            <div class="flex items-center justify-between">
                                <div>
                                    <h4
                                        class="heading-sub"
                                    >
                                        Revenge Trading Detection
                                    </h4>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-400"
                                    >
                                        Monitor for revenge trading patterns
                                    </p>
                                </div>
                                <button
                                    @click="
                                        toggleSetting(
                                            'revengeTrading',
                                            'enabled',
                                        )
                                    "
                                    class="switch"
                                    :class="settings.revengeTrading?.enabled ? 'switch-on' : ''"
                                >
                                    <span
                                        class="switch-knob"
                                        :class="settings.revengeTrading?.enabled ? 'translate-x-5' : 'translate-x-0'"
                                    ></span>
                                </button>
                            </div>

                            <div
                                v-if="settings.revengeTrading?.enabled"
                                class="mt-4"
                            >
                                <label
                                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
                                >
                                    Detection Sensitivity
                                </label>
                                <BaseSelect
                                    v-model="settings.revengeTrading.sensitivity"
                                    :options="sensitivityOptions"
                                    @change="onSensitivityChange"
                                />
                            </div>
                        </div>

                        <!-- Cooling Period -->
                        <div>
                            <div class="flex items-center justify-between">
                                <div>
                                    <h4
                                        class="heading-sub"
                                    >
                                        Cooling Period
                                    </h4>
                                    <p
                                        class="text-sm text-gray-500 dark:text-gray-400"
                                    >
                                        Recommended break time after losses
                                    </p>
                                </div>
                            </div>
                            <div class="mt-4">
                                <label
                                    class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2"
                                >
                                    Duration (minutes)
                                </label>
                                <input
                                    v-model.number="
                                        settings.coolingPeriod.minutes
                                    "
                                    @change="updateSettings"
                                    type="number"
                                    min="0"
                                    max="1440"
                                    class="input"
                                />
                            </div>
                        </div>

                        <!-- Trade Blocking -->
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup>
import { ChevronLeftIcon } from '@heroicons/vue/24/outline'
import { formatDateRange } from '@/utils/filterSummary'
import { resolveMonthlyFilterParams } from '@/utils/datePresets'
import { ref, onMounted, computed, watch } from "vue";
import { useRouter, useRoute } from "vue-router";
import api from "@/services/api";
import { useAnalytics } from "@/composables/useAnalytics";
import { useNotification } from "@/composables/useNotification";
import { useAuthStore } from "@/stores/auth";
import { useUiPreferencesStore } from "@/stores/uiPreferences";
import OnboardingCard from "@/components/onboarding/OnboardingCard.vue";
import { useGlobalAccountFilter } from "@/composables/useGlobalAccountFilter";
import ProUpgradePrompt from "@/components/ProUpgradePrompt.vue";
import MdiIcon from "@/components/MdiIcon.vue";
import TradeFilters from "@/components/trades/TradeFilters.vue";
import FilterButton from "@/components/common/FilterButton.vue";
import StickyFilterBar from "@/components/common/StickyFilterBar.vue";
import BaseSelect from "@/components/common/BaseSelect.vue";
import BehaviorPatterns from "@/components/behavioral/BehaviorPatterns.vue";
import DisciplineSimulator from "@/components/behavioral/DisciplineSimulator.vue";
import BehavioralPersonality from "@/components/behavioral/BehavioralPersonality.vue";
import { formatDate } from "@/utils/behavioralFormatters";
import { mdiLightbulb } from "@mdi/js";
import { useCurrencyFormatter } from '@/composables/useCurrencyFormatter'

const { formatCurrency: _fmtCurrency } = useCurrencyFormatter()
// Money follows the user's display currency (the API converts it).
const money = (v, o = {}) => _fmtCurrency(Number(v) || 0, o)

const { showSuccess, showError } = useNotification();
const { track } = useAnalytics();
const authStore = useAuthStore();
const uiPreferencesStore = useUiPreferencesStore();
const { selectedAccount } = useGlobalAccountFilter();
const router = useRouter();
const route = useRoute();

const behavioralTabs = [
    { id: "overview", label: "Overview" },
    { id: "simulator", label: "What-If Simulator" },
    { id: "patterns", label: "Patterns" },
    { id: "settings", label: "Settings" },
];
const activeBehavioralTab = ref("overview");
watch(
    () => route.query.tab,
    (tab) => {
        activeBehavioralTab.value = behavioralTabs.some(item => item.id === tab) ? tab : "overview";
    },
    { immediate: true },
);

const loading = ref(true);
const initialLoading = ref(true); // Track initial load separately to preserve scroll position and prevent TradeFilters remount
const initialLoadComplete = ref(false); // Prevents duplicate load from TradeFilters emit on mount
const loadingHistorical = ref(false);
const loadingPersonality = ref(false);
const hasAccess = ref(false);
// Wait for access resolution on direct links as well as in-page tab switches.
watch(
    () => !initialLoading.value && activeBehavioralTab.value === "simulator",
    (selected) => {
        if (selected) track("discipline_simulator_tab_selected", { has_access: Boolean(hasAccess.value) });
    },
);
const overview = ref(null);
const revengeAnalysis = ref(null);
const insights = ref(null);
const activeAlerts = ref([]);
const personalityData = ref(null);
const settings = ref({
    revengeTrading: { enabled: true, sensitivity: "medium" },
    coolingPeriod: { minutes: 30 },
    alertPreferences: { email: false, push: true, toast: true },
});

const filters = ref({
    symbol: "",
    startDate: "",
    endDate: "",
    strategies: [],
    sectors: [],
    tags: [],
    status: "",
    side: "",
    instrumentTypes: [],
    optionTypes: [],
    qualityGrades: [],
    daysOfWeek: [],
    brokers: [],
    hasNews: null,
    pnlType: "",
    minPrice: null,
    maxPrice: null,
    minQuantity: null,
    maxQuantity: null,
    minPnl: null,
    maxPnl: null,
});

const pagination = ref({
    page: 1,
    limit: 10,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
});

const overviewMetrics = computed(() => {
    const patterns = overview.value?.patterns || [];
    const total = (key) => patterns.reduce((sum, row) => sum + Number(row[key] || 0), 0);
    return [
        { label: "Behavioral signals", value: total("total_occurrences") },
        { label: "High severity", value: total("high_severity_count") },
        { label: "Revenge trades", value: overview.value?.revenge_trades?.count ?? "—", hint: overview.value?.revenge_trades?.rule || "" },
    ];
});

// Labels come from the backend rule table (revengeRule.js) so the picker
// describes exactly what each level counts.
const sensitivityOptions = computed(() => {
    const rules = settings.value?.revengeRules || {};
    return [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
    ].map(option => ({
        value: option.value,
        label: rules[option.value] ? `${option.label} - ${rules[option.value]}` : option.label,
    }));
});

const riskComponentRows = computed(() => {
    const components = insights.value?.overallRisk?.components || {};
    return [
        { key: "event_frequency", label: "Events", value: components.event_frequency ?? 0 },
        { key: "loss_rate", label: "Loss Rate", value: components.loss_rate ?? 0 },
        { key: "position_size_escalation", label: "Size Escalation", value: components.position_size_escalation ?? 0 },
        { key: "cooling_period_gap", label: "Cooling Gap", value: components.cooling_period_gap ?? 0 },
        { key: "pattern_severity", label: "Severity", value: components.pattern_severity ?? 0 },
    ];
});

// Check if user has access to behavioral analytics
const checkAccess = async () => {
    try {
        const response = await api.get("/features/check/behavioral_analytics");
        hasAccess.value = response.data.hasAccess;
    } catch (error) {
        hasAccess.value = false;
    }
};

const getAccountFilterParam = () => {
    if (selectedAccount.value) return selectedAccount.value;
    if (Array.isArray(filters.value.accounts)) {
        return filters.value.accounts.join(",");
    }
    return filters.value.accounts || "";
};

const buildBehavioralQueryParams = () => {
    const resolved_filters = resolveMonthlyFilterParams(filters.value);
    const queryParams = new URLSearchParams();
    if (resolved_filters.startDate)
        queryParams.append("startDate", resolved_filters.startDate);
    if (resolved_filters.endDate)
        queryParams.append("endDate", resolved_filters.endDate);

    const accounts = getAccountFilterParam();
    if (accounts) queryParams.append("accounts", accounts);

    return queryParams;
};

// Load behavioral analytics data
const loadData = async () => {
    if (!hasAccess.value) return;

    try {
        loading.value = true;

        const queryParams = buildBehavioralQueryParams();

        // Add pagination parameters for revenge trading
        const revengeQueryParams = new URLSearchParams(queryParams);
        revengeQueryParams.append("page", pagination.value.page);
        revengeQueryParams.append("limit", pagination.value.limit);

        const [overviewRes, revengeRes, insightsRes, alertsRes, settingsRes] =
            await Promise.all([
                api.get(`/behavioral-analytics/overview?${queryParams}`),
                api.get(
                    `/behavioral-analytics/revenge-trading?${revengeQueryParams}`,
                ),
                api.get(`/behavioral-analytics/insights?${queryParams}`),
                api.get("/behavioral-analytics/alerts"),
                api.get("/behavioral-analytics/settings"),
            ]);

        overview.value = overviewRes.data.data;
        revengeAnalysis.value = revengeRes.data.data;
        insights.value = insightsRes.data.data;
        activeAlerts.value = alertsRes.data.data;
        settings.value = { ...settings.value, ...settingsRes.data.data };

        // Update pagination info
        if (revengeRes.data.data.pagination) {
            pagination.value = revengeRes.data.data.pagination;
        }
    } catch (error) {
        if (error.response?.status === 403) {
            hasAccess.value = false;
        } else {
            showError("Error", "Failed to load behavioral analytics data");
        }
    } finally {
        loading.value = false;
        initialLoading.value = false;
    }
};

// Apply date filters
const applyFilters = async () => {
    // Reset pagination when applying filters
    pagination.value.page = 1;
    // Save filters to localStorage
    saveFilters();

    // Load main data and existing analysis data with new filters
    await loadData();

    await loadExistingPersonalityData();
};

// Handle filter changes from TradeFilters component
const filterOverlayOpen = ref(false);
const filterCardRef = ref(null);
// The Patterns tab loads its own data for this period and these accounts.
const behaviorScope = computed(() => {
    const { startDate, endDate } = resolveMonthlyFilterParams(filters.value);
    return { startDate: startDate || "", endDate: endDate || "", accounts: getAccountFilterParam() };
});
const dateRangeLabel = computed(() => {
    const { startDate, endDate } = resolveMonthlyFilterParams(filters.value);
    return formatDateRange(startDate, endDate) || "All time";
});

const handleFilter = (newFilters) => {
    filterOverlayOpen.value = false;
    // Directly apply the filters from TradeFilters component
    filters.value = { ...newFilters };

    // Save filters and reload data
    saveFilters();

    // Skip if this is the initial emit from TradeFilters on mount (we already loaded in onMounted)
    if (!initialLoadComplete.value) {
        console.log(
            "[BehavioralAnalytics] Skipping handleFilter - initial load not complete yet",
        );
        return;
    }

    applyFilters();
};

// Clear filters
const clearFilters = async () => {
    filters.value = {
        symbol: "",
        startDate: "",
        endDate: "",
        strategies: [],
        sectors: [],
        tags: [],
        status: "",
        side: "",
        instrumentTypes: [],
        optionTypes: [],
        qualityGrades: [],
        daysOfWeek: [],
        brokers: [],
        hasNews: null,
        pnlType: "",
        minPrice: null,
        maxPrice: null,
        minQuantity: null,
        maxQuantity: null,
        minPnl: null,
        maxPnl: null,
    };

    // Reset pagination
    pagination.value.page = 1;

    // Clear localStorage
    localStorage.removeItem("behavioralAnalyticsFilters");
    uiPreferencesStore.notifyChanged("behavioralAnalyticsFilters", null);

    // Apply the cleared filters
    await applyFilters();
};

// Save filters to localStorage
const saveFilters = () => {
    localStorage.setItem(
        "behavioralAnalyticsFilters",
        JSON.stringify(filters.value),
    );
    uiPreferencesStore.notifyChanged("behavioralAnalyticsFilters", filters.value);
};

// Load filters from localStorage
const loadFilters = () => {
    const savedFilters = localStorage.getItem("behavioralAnalyticsFilters");
    if (savedFilters) {
        try {
            const parsed = JSON.parse(savedFilters);
            filters.value = parsed;
        } catch (e) {
            console.error("Error loading saved filters:", e);
            setDefaultDateRange();
        }
    } else {
        setDefaultDateRange();
    }
};

// Set default date range
const setDefaultDateRange = () => {
    // Match the filter panel's All Time selection for accounts without saved dates.
    filters.value.endDate = "";
    filters.value.startDate = "";
};

// Analyze historical trades for revenge trading patterns
const analyzeHistoricalTrades = async () => {
    try {
        loadingHistorical.value = true;

        const queryParams = buildBehavioralQueryParams();
        const response = await api.post(
            `/behavioral-analytics/analyze-historical?${queryParams}`,
        );

        showSuccess(
            "Analysis Complete",
            `Analyzed historical trades. Found ${response.data.data?.revengeEventsCreated || response.data.patternsDetected || 0} revenge trading patterns.`,
        );

        // Reload data after analysis
        await loadData();
    } catch (error) {
        console.error("Error analyzing historical trades:", error);
        showError("Error", "Failed to analyze historical trades");
    } finally {
        loadingHistorical.value = false;
    }
};

// Acknowledge an alert
const acknowledgeAlert = async (alertId) => {
    try {
        await api.post(`/behavioral-analytics/alerts/${alertId}/acknowledge`);
        activeAlerts.value = activeAlerts.value.filter(
            (alert) => alert.id !== alertId,
        );
        showSuccess("Success", "Alert acknowledged");
    } catch (error) {
        showError("Error", "Failed to acknowledge alert");
    }
};

// Toggle a setting
const toggleSetting = (category, key) => {
    if (!settings.value[category]) {
        settings.value[category] = {};
    }
    settings.value[category][key] = !settings.value[category][key];
    updateSettings();
};

// Update settings
const updateSettings = async () => {
    try {
        await api.put("/behavioral-analytics/settings", settings.value);
        showSuccess("Success", "Settings updated");
    } catch (error) {
        showError("Error", "Failed to update settings");
    }
};

// Handle sensitivity change with immediate data reload
const onSensitivityChange = async () => {
    try {
        await updateSettings();
        // Reset pagination and reload data with new sensitivity
        pagination.value.page = 1;
        await loadData();
        showSuccess(
            "Updated",
            "Detection sensitivity updated and data refreshed",
        );
    } catch (error) {
        showError("Error", "Failed to update sensitivity");
    }
};

// Go back to previous page
const goBack = () => {
    // Use Vue Router's go method to go back one step in history
    if (window.history.length > 1) {
        router.go(-1);
    } else {
        // If no history, go to metrics page since this is a sub-page of metrics
        router.push("/metrics");
    }
};

// Analyze trading personality patterns
const analyzePersonality = async () => {
    try {
        loadingPersonality.value = true;

        const queryParams = buildBehavioralQueryParams();

        const response = await api.get(
            `/behavioral-analytics/personality?${queryParams}`,
        );

        if (response.data.data) {
            personalityData.value = response.data.data;

            // Cache the result
            const cacheKey = `personality_analysis_${authStore.user?.id}`;
            const cacheData = {
                data: response.data.data,
                timestamp: Date.now(),
            };
            localStorage.setItem(cacheKey, JSON.stringify(cacheData));

            if (response.data.data.error) {
                showError("Analysis Error", response.data.data.message);
            } else {
                showSuccess(
                    "Analysis Complete",
                    "Trading personality analyzed successfully",
                );
            }
        }
    } catch (error) {
        console.error("Error analyzing personality:", error);

        // Check if it's a 400 error with specific requirements message
        if (error.response?.status === 400 && error.response?.data?.message) {
            showError("Requirements Not Met", error.response.data.message);
        } else {
            showError("Error", "Failed to analyze trading personality");
        }
    } finally {
        loadingPersonality.value = false;
    }
};

// View trades by specific strategy pattern
const viewTradesByStrategy = (strategy) => {
    // Define strategy-specific filters based on trading patterns
    const strategyFilters = {
        scalper: {
            name: "Scalper Trades",
            description: "Very short-term trades (< 15 minutes)",
            filters: {
                maxHoldTime: 15, // minutes
                tradeTypes: ["scalp", "momentum"],
            },
        },
        momentum: {
            name: "Momentum Trades",
            description: "Trend-following trades (15 minutes - 4 hours)",
            filters: {
                minHoldTime: 15,
                maxHoldTime: 240, // 4 hours
                tradeTypes: ["momentum", "breakout"],
            },
        },
        mean_reversion: {
            name: "Mean Reversion Trades",
            description: "Counter-trend trades expecting price reversal",
            filters: {
                minHoldTime: 30,
                maxHoldTime: 480, // 8 hours
                tradeTypes: ["mean_reversion", "support_resistance"],
            },
        },
        swing: {
            name: "Swing Trades",
            description: "Multi-day position trades (> 1 day)",
            filters: {
                minHoldTime: 1440, // 1 day in minutes
                tradeTypes: ["swing", "position"],
            },
        },
        option_strategy: {
            name: "Option Strategy Trades",
            description: "Grouped multi-leg option structures and option strategy trades",
            filters: {
                instrumentTypes: ["option"],
            },
        },
    };

    const strategyConfig = strategyFilters[strategy];
    if (!strategyConfig) return;

    // Build query parameters for the trades page
    const queryParams = new URLSearchParams();

    // Add strategy-specific filters
    if (strategyConfig.filters.minHoldTime) {
        queryParams.set(
            "minHoldTime",
            strategyConfig.filters.minHoldTime.toString(),
        );
    }
    if (strategyConfig.filters.maxHoldTime) {
        queryParams.set(
            "maxHoldTime",
            strategyConfig.filters.maxHoldTime.toString(),
        );
    }
    if (strategyConfig.filters.instrumentTypes) {
        queryParams.set(
            "instrumentTypes",
            strategyConfig.filters.instrumentTypes.join(","),
        );
    }

    // Add strategy name for filtering where it maps to a stored strategy.
    if (strategy !== "option_strategy") {
        queryParams.set("strategy", strategy);
    }
    queryParams.set("strategyName", strategyConfig.name);
    queryParams.set("strategyDescription", strategyConfig.description);

    const accounts = getAccountFilterParam();
    if (accounts) queryParams.set("accounts", accounts);

    // Navigate to trades page with filters
    router.push({
        path: "/trades",
        query: Object.fromEntries(queryParams),
    });
};

watch(selectedAccount, async () => {
    filters.value.accounts = selectedAccount.value || "";
    pagination.value.page = 1;

    if (!initialLoadComplete.value || !hasAccess.value) return;

    console.log(
        "[BehavioralAnalytics] Global account filter changed to:",
        selectedAccount.value || "All Accounts",
    );
    await applyFilters();
});

onMounted(async () => {
    loadFilters();
    // Initialize account filter from global state
    if (selectedAccount.value) {
        filters.value.accounts = selectedAccount.value;
    }
    await checkAccess();
    if (hasAccess.value) {
        await loadData();

        await loadExistingPersonalityData();

        // Mark initial load as complete - future handleFilter calls will reload data
        initialLoadComplete.value = true;
    } else {
        loading.value = false;
        initialLoading.value = false;
        initialLoadComplete.value = true;
    }
});

// Load existing personality analysis data
const loadExistingPersonalityData = async () => {
    try {
        // First try to get the latest stored analysis from the database
        const response = await api.get(
            "/behavioral-analytics/personality/latest",
        );
        if (response.data.success && response.data.data) {
            personalityData.value = response.data.data;
            console.log("Loaded personality data from database");

            // Also cache it locally for quick access
            const cacheKey = `personality_analysis_${authStore.user?.id}`;
            const cacheData = {
                data: response.data.data,
                timestamp: Date.now(),
            };
            localStorage.setItem(cacheKey, JSON.stringify(cacheData));
            return;
        }

        // If no data from API, check localStorage cache as fallback
        const cacheKey = `personality_analysis_${authStore.user?.id}`;
        const cachedData = localStorage.getItem(cacheKey);

        if (cachedData) {
            try {
                const parsed = JSON.parse(cachedData);
                const cacheAge = Date.now() - parsed.timestamp;
                const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days (increased from 24 hours)

                if (cacheAge < maxAge && parsed.data) {
                    personalityData.value = parsed.data;
                    console.log(
                        "Loaded personality data from cache (API had no data)",
                    );
                    return;
                }
            } catch (e) {
                console.warn("Invalid cached personality data");
            }
        }
    } catch (error) {
        console.error("Failed to load existing personality data:", error);
    }
};

// Automatically analyze personality if conditions are met
const autoAnalyzePersonality = async () => {
    if (loadingPersonality.value) return;

    try {
        // Check if user has enough trades for analysis
        const tradeCountResponse = await api.get("/trades/count");
        if (tradeCountResponse.data.count >= 20) {
            console.log(
                "Auto-analyzing personality with sufficient trade data",
            );
            await analyzePersonality();
        }
    } catch (error) {
        console.log("Could not auto-analyze personality:", error.message);
    }
};
</script>
