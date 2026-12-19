import { h } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useRegistrationMode } from '@/composables/useRegistrationMode'
import { useAnalytics } from '@/composables/useAnalytics'
import { hasProAccess } from '@/composables/useProAccess'
import { getProRouteGate } from '@/constants/proRouteGates'

/**
 * Lazy route component for a Pro-only page. Resolves to a wrapper that renders
 * the real view for Pro users (and on billing-disabled instances) and an
 * in-page lock (page title, what the feature does, upgrade CTA) for free
 * users, so the URL stays put and the view's API calls never fire. Pair it
 * with `meta.proFeature` set to the same key so the guard waits for the user
 * and billing mode before the route resolves. The server gates stay in place.
 */
export function proGated(featureKey, loadView) {
  const gate = getProRouteGate(featureKey)
  if (!gate) throw new Error(`Unknown Pro route gate: ${featureKey}`)
  return () => Promise.all([
    loadView(),
    import('@/components/common/ProRouteGate.vue')
  ]).then(([viewModule, gateModule]) => {
    const View = viewModule.default || viewModule
    const Gate = gateModule.default || gateModule
    return {
      name: `ProGated${View.name || View.__name || ''}`,
      inheritAttrs: false,
      setup(_, { attrs }) {
        return () => h(Gate, { gate }, { default: () => h(View, attrs) })
      }
    }
  })
}

// Kebab route name -> snake feature key, for routes that still use requiresTier.
function featureKeyForRoute(to) {
  return to.meta.proFeature || String(to.name || '').replace(/-/g, '_') || null
}

const router = createRouter({
  history: createWebHistory(),
  scrollBehavior(to, from, savedPosition) {
    if (savedPosition) {
      return savedPosition
    }
    return { top: 0 }
  },
  routes: [
    {
      path: '/',
      redirect: { name: 'login' }
    },
    {
      path: '/open-app',
      redirect: { name: 'login' }
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/auth/LoginView.vue'),
      meta: { guest: true }
    },
    {
      path: '/register',
      name: 'register',
      component: () => import('@/views/auth/RegisterView.vue'),
      meta: { guest: true }
    },
    {
      path: '/verify-email/:token',
      name: 'verify-email',
      component: () => import('@/views/auth/EmailVerificationView.vue'),
      meta: { guest: true }
    },
    {
      path: '/forgot-password',
      name: 'forgot-password',
      component: () => import('@/views/auth/ForgotPasswordView.vue'),
      meta: { guest: true }
    },
    {
      path: '/reset-password/:token',
      name: 'reset-password',
      component: () => import('@/views/auth/ResetPasswordView.vue'),
      meta: { guest: true }
    },
    {
      path: '/unlock-account/:token',
      name: 'unlock-account',
      component: () => import('@/views/auth/UnlockAccountView.vue'),
      meta: { guest: true }
    },
    {
      path: '/unsubscribe',
      name: 'unsubscribe',
      component: () => import('@/views/auth/UnsubscribeView.vue'),
      meta: { public: true }
    },
    {
      path: '/dashboard',
      name: 'dashboard',
      component: () => import('@/views/DashboardView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/trades',
      name: 'trades',
      component: () => import('@/views/trades/TradeListView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/trades/new',
      name: 'trade-create',
      component: () => import('@/views/trades/TradeFormView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/trades/:id',
      name: 'trade-detail',
      // Public trades are viewable without login (shared links). The view loads
      // the trade and, if it's private/not found for a guest, redirects to login.
      component: () => import('@/views/trades/TradeDetailView.vue'),
      meta: { publicViewable: true }
    },
    {
      path: '/trades/:id/edit',
      name: 'trade-edit',
      component: () => import('@/views/trades/TradeFormView.vue'),
      meta: { requiresAuth: true }
    },
    {
      // Free users get a limited number of replays (quota enforced by the
      // API); the view renders the upgrade prompt in place, so no
      // requiresTier guard here.
      path: '/replay/:id',
      name: 'trade-replay',
      component: () => import('@/views/replay/TradeReplayView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics',
      name: 'metrics',
      component: () => import('@/views/AnalyticsView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/ai-chat',
      name: 'ai-chat',
      component: () => import('@/views/AIChatView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics/monthly',
      name: 'monthly-performance',
      component: () => import('@/views/MonthlyPerformanceView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics/edge-report',
      name: 'edge-report',
      component: proGated('edge_report', () => import('@/views/EdgeReportView.vue')),
      // /api/edge-reports/* is Pro-only; free users see the in-page lock.
      meta: { requiresAuth: true, proFeature: 'edge_report' }
    },
    {
      path: '/metrics/tax-report',
      name: 'tax-report',
      component: () => import('@/views/TaxReportView.vue'),
      // The report is open to every plan; only its file exports are Pro.
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics/allocations',
      name: 'allocation-report',
      component: () => import('@/views/AllocationReportView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/analysis/prop-firm',
      name: 'prop-firm',
      component: () => import('@/views/PropFirmView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/year-wrapped/:year?',
      name: 'year-wrapped',
      component: () => import('@/views/YearWrappedView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics/partial-exits',
      name: 'partial-exit-analytics',
      component: proGated('partial_exit_analytics', () => import('@/views/PartialExitAnalyticsView.vue')),
      meta: { requiresAuth: true, proFeature: 'partial_exit_analytics' }
    },
    {
      path: '/metrics/behavioral',
      name: 'behavioral-analytics',
      component: () => import('@/views/BehavioralAnalyticsView.vue'),
      // The view shows section tabs and an upgrade prompt to free users. Data stays Pro-only.
      meta: { requiresAuth: true }
    },
    {
      path: '/metrics/health',
      name: 'health-analytics',
      component: proGated('health_analytics', () => import('@/views/HealthAnalyticsView.vue')),
      meta: { requiresAuth: true, proFeature: 'health_analytics' }
    },
    {
      path: '/diary',
      name: 'diary',
      component: () => import('@/views/DiaryView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/diary/new',
      name: 'diary-create',
      component: () => import('@/views/DiaryFormView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/diary/:id/edit',
      name: 'diary-edit',
      component: () => import('@/views/DiaryFormView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/calendar',
      name: 'calendar',
      component: () => import('@/views/CalendarView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/import',
      name: 'import',
      component: () => import('@/views/ImportView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/broker-sync',
      name: 'broker-sync',
      component: () => import('@/views/BrokerSyncView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/integrations',
      name: 'integrations',
      component: () => import('@/views/IntegrationsView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/settings/broker-sync',
      name: 'settings-broker-sync',
      component: () => import('@/views/BrokerSyncView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/SettingsView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/billing',
      name: 'billing',
      component: () => import('@/views/BillingView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/profile',
      name: 'profile',
      component: () => import('@/views/ProfileView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/equity-history',
      name: 'equity-history',
      component: () => import('@/views/EquityHistoryView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/cashflow',
      name: 'cashflow',
      component: () => import('@/views/CashflowView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/accounts',
      name: 'accounts',
      component: () => import('@/views/AccountsView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/admin/users',
      name: 'admin-users',
      component: () => import('@/views/admin/UserManagementView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true }
    },
    {
      path: '/admin/oauth',
      name: 'oauth-clients',
      component: () => import('@/views/OAuth/ClientManagementView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true }
    },
    {
      path: '/admin/backups',
      name: 'admin-backups',
      component: () => import('@/views/admin/BackupManagementView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true }
    },
    {
      path: '/admin/testimonials',
      name: 'admin-testimonials',
      component: () => import('@/views/admin/TestimonialManagementView.vue'),
      meta: { requiresAuth: true, requiresAdmin: true }
    },
    {
      path: '/review',
      name: 'review',
      component: () => import('@/views/ReviewView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/oauth/authorize',
      name: 'oauth-authorize',
      component: () => import('@/views/OAuth/AuthorizeView.vue')
    },
    {
      path: '/public',
      name: 'public-trades',
      component: () => import('@/views/PublicTradesView.vue')
    },
    {
      path: '/market-risk',
      name: 'market-risk',
      component: () => import('@/views/MarketRiskView.vue')
    },
    {
      path: '/u/:username',
      name: 'user-profile',
      component: () => import('@/views/UserProfileView.vue')
    },
    {
      path: '/privacy',
      name: 'privacy-policy',
      component: () => import('@/views/PrivacyPolicyView.vue')
    },
    {
      path: '/leaderboard',
      name: 'leaderboard',
      component: () => import('@/views/GamificationView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/gamification',
      redirect: '/leaderboard'
    },
    {
      path: '/markets',
      name: 'markets',
      component: proGated('markets', () => import('@/views/MarketsView.vue')),
      meta: { requiresAuth: true, proFeature: 'markets' }
    },
    {
      path: '/watchlists',
      redirect: '/markets'
    },
    {
      path: '/watchlists/:id',
      name: 'watchlist-detail',
      component: proGated('watchlist_detail', () => import('@/views/WatchlistDetailView.vue')),
      meta: { requiresAuth: true, proFeature: 'watchlist_detail' }
    },
    {
      path: '/analysis',
      name: 'analysis',
      component: proGated('analysis', () => import('@/views/InvestmentsView.vue')),
      meta: { requiresAuth: true, proFeature: 'analysis' }
    },
    {
      path: '/analysis/retirement',
      name: 'retirement-planner',
      component: proGated('retirement_planner', () => import('@/views/RetirementPlannerView.vue')),
      meta: { requiresAuth: true, proFeature: 'retirement_planner' }
    },
    {
      path: '/analysis/compare',
      name: 'analysis-compare',
      component: proGated('analysis_compare', () => import('@/views/InvestmentsCompareView.vue')),
      meta: { requiresAuth: true, proFeature: 'analysis_compare' }
    },
    {
      path: '/analysis/analyze/:symbol',
      name: 'stock-analysis',
      component: proGated('stock_analysis', () => import('@/views/StockAnalysisView.vue')),
      meta: { requiresAuth: true, proFeature: 'stock_analysis' }
    },
    {
      path: '/analysis/holdings/:id',
      name: 'holding-detail',
      component: proGated('holding_detail', () => import('@/views/HoldingDetailView.vue')),
      meta: { requiresAuth: true, proFeature: 'holding_detail' }
    },
    {
      path: '/analysis/trade-management',
      name: 'trade-management',
      component: proGated('trade_management', () => import('@/views/TradeManagementView.vue')),
      meta: { requiresAuth: true, proFeature: 'trade_management' }
    },
    {
      path: '/analysis/playbooks',
      name: 'playbooks',
      component: proGated('playbooks', () => import('@/views/PlaybooksView.vue')),
      meta: { requiresAuth: true, proFeature: 'playbooks' }
    },
    {
      // Free users get a limited number of backtest sessions (quota enforced
      // by the API); the view renders the upgrade prompt in place, so no
      // requiresTier guard here.
      path: '/analysis/backtest',
      name: 'backtest',
      component: () => import('@/views/backtest/BacktestSandboxView.vue'),
      meta: { requiresAuth: true }
    },
    {
      path: '/price-alerts',
      name: 'price-alerts',
      component: proGated('price_alerts', () => import('@/views/PriceAlertsView.vue')),
      meta: { requiresAuth: true, proFeature: 'price_alerts' }
    },
    {
      path: '/web-mentions',
      name: 'web-mentions',
      component: proGated('web_mentions', () => import('@/views/WebMentionsView.vue')),
      meta: { requiresAuth: true, proFeature: 'web_mentions' }
    },
    {
      path: '/notifications',
      name: 'notifications',
      component: proGated('notifications', () => import('@/views/NotificationsView.vue')),
      meta: { requiresAuth: true, proFeature: 'notifications' }
    },
    // Backwards-compatible redirects for renamed routes
    {
      path: '/analytics',
      redirect: '/metrics'
    },
    {
      path: '/analytics/monthly',
      redirect: '/metrics/monthly'
    },
    {
      path: '/analytics/behavioral',
      redirect: '/metrics/behavioral'
    },
    {
      path: '/analytics/health',
      redirect: '/metrics/health'
    },
    {
      path: '/investments',
      redirect: '/analysis'
    },
    {
      path: '/investments/analyze/:symbol',
      redirect: to => `/analysis/analyze/${to.params.symbol}`
    },
    {
      path: '/investments/holdings/:id',
      redirect: to => `/analysis/holdings/${to.params.id}`
    },
    {
      path: '/playbooks',
      redirect: '/analysis/playbooks'
    },
    // Catch-all: unmatched URLs used to render a blank layout shell.
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue')
    }
  ]
})

router.beforeEach(async (to, from, next) => {
  const authStore = useAuthStore()
  const { registrationConfig, fetchRegistrationConfig, isBillingEnabled } = useRegistrationMode()

  // First paint is no longer gated on the /auth/me probe (see main.js). For
  // routes whose decision depends on auth state we still wait for the probe to
  // settle, but ONLY when a session-hint cookie was present at boot (token was
  // optimistically seeded). That keeps logged-in users from flashing the login
  // page, while anonymous visitors (no cookie) skip the wait entirely so public
  // and guest pages render at bundle-load speed.
  const authDependent = to.meta.requiresAuth || to.meta.guest ||
    to.meta.requiresAdmin || to.meta.requiresTier || to.meta.proFeature
  if (authDependent && authStore.isAuthenticated && router.authReady) {
    await router.authReady
  }

  // Block navigation when the route depends on registration/billing mode.
  // Tier-gated and admin routes must wait too, otherwise the guard can briefly
  // assume billing is disabled and let the user reach a page the backend 403s.
  // Pro-gated routes wait so ProRouteGate knows the billing mode on first paint.
  const requiresRegistrationMode = to.meta.requiresTier || to.meta.requiresAdmin || to.meta.proFeature
  if (requiresRegistrationMode && !registrationConfig.value) {
    await fetchRegistrationConfig()
  } else if (!registrationConfig.value) {
    fetchRegistrationConfig().catch(() => {})
  }

  // Hide cloud-only admin pages when billing is disabled (private instance)
  if (!isBillingEnabled.value) {
    if (to.name === 'oauth-clients' || to.name === 'admin-testimonials') {
      next({ name: 'dashboard' })
      return
    }
  }

  if (to.meta.requiresAuth && !authStore.isAuthenticated) {
    next({ name: 'login', query: { redirect: to.fullPath } })
  } else if (to.meta.guest && authStore.isAuthenticated) {
    next({ name: 'dashboard' })
  } else if (to.meta.requiresAdmin) {
    // Ensure user data is loaded for admin check
    if (authStore.isAuthenticated && !authStore.user) {
      try {
        await authStore.fetchUser()
      } catch (error) {
        console.error('Failed to fetch user data:', error)
        next({ name: 'login' })
        return
      }
    }

    if (authStore.user?.role !== 'admin' && authStore.user?.role !== 'owner') {
      next({ name: 'dashboard' })
    } else {
      if (!isBillingEnabled.value && (to.name === 'oauth-clients' || to.name === 'admin-testimonials')) {
        next({ name: 'dashboard' })
        return
      }
      next()
    }
  } else if (to.meta.requiresTier) {
    // CRITICAL: Skip tier check if billing is disabled (self-hosted mode)
    if (!isBillingEnabled.value) {
      console.log('[ROUTER] Billing disabled - skipping tier check for', to.name)
      next()
      return
    }

    // Ensure user data is loaded for tier check
    if (authStore.isAuthenticated && !authStore.user) {
      try {
        await authStore.fetchUser()
      } catch (error) {
        console.error('Failed to fetch user data:', error)
        next({ name: 'login' })
        return
      }
    }

    const requiredTier = to.meta.requiresTier

    // Check if user has required tier (pro is higher than free). Admins and
    // owners are granted Pro by the backend, so hasProAccess covers them.
    if (requiredTier === 'pro' && !hasProAccess(authStore.user)) {
      // Send free users to the upgrade page instead of silently bouncing them
      // to the dashboard; the redirect param returns them after upgrading.
      // Prefer proGated + meta.proFeature for pages, which locks in place.
      const feature = featureKeyForRoute(to)
      next({ path: '/pricing', query: { ...(feature ? { feature } : {}), redirect: to.fullPath } })
    } else {
      next()
    }
  } else if (to.meta.proFeature) {
    // The page itself renders the lock for free users (see proGated). Load the
    // user first so ProRouteGate decides on first paint instead of flashing.
    if (isBillingEnabled.value && authStore.isAuthenticated && !authStore.user) {
      try {
        await authStore.fetchUser()
      } catch (error) {
        console.error('Failed to fetch user data:', error)
        next({ name: 'login' })
        return
      }
    }
    next()
  } else {
    next()
  }
})

// PostHog: identify user and track navigation for both public and authenticated routes
router.afterEach((to) => {
  const authStore = useAuthStore()
  const { identifyUser, trackPageView, trackFeatureUsage } = useAnalytics()

  if (authStore.isAuthenticated && authStore.user?.id) {
    identifyUser(authStore.user.id, {
      email: authStore.user.email,
      tier: authStore.user.tier || 'free'
    })
  }

  if (to.name) {
    trackPageView(to.name, {
      path: to.path,
      requires_auth: to.meta.requiresAuth === true
    })
  }

  // A free user looking at a Pro page's lock is not using the feature; the
  // lock reports upgrade_prompt_shown instead.
  const { isBillingEnabled } = useRegistrationMode()
  const lockedProPage = !!to.meta.proFeature && isBillingEnabled.value &&
    !hasProAccess(authStore.user)

  if (to.name && to.meta.requiresAuth && !lockedProPage) {
    trackFeatureUsage(to.name, { path: to.path })
  }
})

// Track prefetched async route loaders so each chunk is warmed at most once
const prefetchedRouteLoaders = new WeakSet()

export function prefetchRoute(to) {
  if (!to) return
  try {
    const resolved = router.resolve(to)
    for (const record of resolved.matched) {
      const loader = record.components?.default
      if (typeof loader === 'function' && !prefetchedRouteLoaders.has(loader)) {
        prefetchedRouteLoaders.add(loader)
        Promise.resolve(loader()).catch(() => {
          prefetchedRouteLoaders.delete(loader)
        })
      }
    }
  } catch {
    // Ignore invalid route targets during prefetch
  }
}

const CORE_AUTHENTICATED_ROUTES = ['/dashboard', '/trades', '/diary', '/calendar', '/metrics']

export function prefetchCoreRoutes() {
  for (const path of CORE_AUTHENTICATED_ROUTES) {
    prefetchRoute(path)
  }
}

export default router
