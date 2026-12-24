/**
 * New-feature tours ("What's new").
 *
 * Every time a user-facing feature ships, add a tour here so existing AND new
 * users find it. FeatureTourHost (mounted in App.vue) shows a small
 * "What's new" prompt; "Show me" walks the user page by page and spotlights
 * each feature. Completing or dismissing a tour is saved per user on the
 * server (user_feature_tours), so it never shows to that user again on any
 * device.
 *
 * HOW TO ADD A TOUR
 * 1. Put `data-tour="<target>"` on the element that shows the feature (a
 *    component root works too: `<MyCard data-tour="my-card" />`).
 * 2. Append an entry to FEATURE_TOURS with a NEW id. Never reuse or rename an
 *    id: anyone who finished the old tour would be treated as having seen the
 *    new one, and renaming re-shows a tour to everyone who dismissed it.
 * 3. Each step needs a title and body, plus either:
 *      route:        a router location ({ name: 'dashboard' } or '/metrics'), or
 *      resolveRoute: async ({ api, tradesStore }) => location | null, for pages
 *                    that need data (e.g. "open the user's latest trade").
 *                    Return null when there is nothing to open; the step then
 *                    shows without a spotlight and uses `fallbackBody` if given.
 *    and optionally:
 *      target:       the data-tour value to spotlight. If it never appears
 *                    (hidden card, empty account, phone layout) the step shows
 *                    unanchored after a short wait instead of blocking.
 *      targetRequiresInteraction:
 *                    true when the target only becomes visible after a user
 *                    action (opening a modal, expanding advanced filters,
 *                    scrolling down). Avoids a blocking wait on entry while
 *                    still spotlighting the target live if the user reveals it.
 *      audience:     'all' (default) | 'pro' | 'free'
 * 4. Run `npx vitest run src/constants/featureTours.test.js`; it checks ids,
 *    dates and that every target exists somewhere in src/.
 *
 * WHO SEES A TOUR
 * - Signed-in users who have not completed or dismissed it and whose account
 *   existed before the tour's releasedAt day. Anyone who signed up on or after
 *   that day already got the current product, so it is not news to them.
 * - Not during an account's first NEW_ACCOUNT_TOUR_GRACE_DAYS days, so new
 *   traders finish getting started first.
 * - Not the shared demo account (demo@example.com).
 * - Not while the onboarding tour (steps 3-5) is in progress; it waits until
 *   that tour is finished or skipped.
 * - Several unseen tours queue oldest first, one at a time.
 * - Optional `showUntil: 'YYYY-MM-DD'` stops prompting after that date. Leave
 *   it out unless the tour should stop reaching people who sign up later.
 *
 * TESTING
 * - Add `?tour=<id>` to any app URL to clear your own record and replay a tour.
 */

async function resolveLatestTradeRoute({ api, tradesStore }) {
  const cachedTrade = Array.isArray(tradesStore?.trades) ? tradesStore.trades[0] : null
  if (cachedTrade?.id) {
    return { name: 'trade-detail', params: { id: cachedTrade.id } }
  }
  const response = await api.get('/trades', { params: { limit: 1 } })
  const trade = response?.data?.trades?.[0]
  return trade?.id ? { name: 'trade-detail', params: { id: trade.id } } : null
}

export const FEATURE_TOURS = [
  {
    id: '2026-11-new-features',
    releasedAt: '2026-11-25',
    title: 'New in TradeTally',
    summary: 'A one-number Performance Score, a 60-second session wrap-up, a What-If simulator, smarter CSV imports and real-time replay.',
    steps: [
      {
        id: 'performance-score',
        route: { name: 'dashboard' },
        target: 'performance-score',
        title: 'Your Performance Score',
        body: 'One 0-100 score for the selected date range. Click it to see the six factors behind it: profit factor, expectancy, drawdown control, consistency, win rate and risk-adjusted return.',
        fallbackBody: 'The top row of your dashboard now has a 0-100 Performance Score built from six factors. It appears once you have closed trades in the selected range.'
      },
      {
        id: 'session-wrap-up',
        route: { name: 'dashboard' },
        target: 'session-wrap-up',
        title: 'Wrap up your day in a minute',
        body: "Click Wrap up after the close. Today's trades are summarized for you, you answer two quick questions, pick a few tags and it saves straight to your journal."
      },
      {
        id: 'what-if-simulator',
        route: { name: 'behavioral-analytics', query: { tab: 'simulator' } },
        target: 'what-if-simulator',
        audience: 'pro',
        title: 'What-If Simulator',
        body: 'Replay your closed trades with rules like a daily loss lockout, a max number of trades per day, an entry cutoff time or skipping one of your tags, and compare your equity curve with and without them.',
        fallbackBody: 'On the Behavioral page, the What-If Simulator tab replays your closed trades with rules like a daily loss lockout or an entry cutoff time. It needs at least 5 closed trades in the selected period.'
      },
      {
        id: 'csv-ai-mapping',
        route: { name: 'import' },
        target: 'import-dropzone',
        title: 'Smarter CSV imports',
        body: "If TradeTally doesn't recognize your broker's CSV, AI can now suggest how its columns map. You review the suggestion and confirm before anything is imported. After each import you also get a first look at what cost you or made you the most."
      },
      {
        id: 'real-time-replay',
        resolveRoute: resolveLatestTradeRoute,
        target: 'trade-replay',
        title: 'Replay trades in real time',
        body: 'Press Replay on any trade. At 1x the chart now plays at real market speed, so one second on screen is one second of the session, with your fills marked as they happen.',
        fallbackBody: 'Open any trade and press Replay. At 1x the chart now plays at real market speed, with your fills marked as they happen.'
      }
    ]
  },
  {
    // Integrations that need no server credentials. Bots, Sheets/Notion and
    // wearables stay hidden until an operator configures them, so they get
    // their own tour once they are switched on in production.
    id: '2026-12-integrations',
    releasedAt: '2026-12-01',
    title: 'New integrations',
    summary: 'Ask Claude or ChatGPT about your journal, subscribe to an earnings calendar, push trades from TradingView, and sync ProjectX, TradeLocker, tastytrade and crypto exchanges.',
    steps: [
      {
        id: 'mcp-connector',
        route: { name: 'integrations' },
        target: 'integration-mcp',
        audience: 'pro',
        title: 'Ask your AI assistant about your trades',
        body: 'Add TradeTally as a connector in Claude, ChatGPT or Cursor, then ask things like "what is my win rate on gap-ups this month?" Access is read-only.'
      },
      {
        id: 'calendar-feed',
        route: { name: 'integrations' },
        target: 'integration-calendar-feed',
        title: 'Earnings in your calendar',
        body: 'Create a calendar link and subscribe in Google, Apple or Outlook to see earnings dates for your open positions and watchlists, plus an optional weekly review reminder.'
      },
      {
        id: 'trade-intake',
        route: { name: 'integrations' },
        target: 'integration-trade-intake',
        audience: 'pro',
        title: 'Send trades from TradingView or a script',
        body: 'Create a private webhook URL and paste it into a TradingView alert, Zapier, n8n or your own script. Fills are grouped into trades automatically.'
      },
      {
        id: 'new-broker-syncs',
        route: { name: 'broker-sync' },
        target: 'broker-sync-add-broker',
        title: 'More brokers and exchanges',
        body: 'Broker Sync now connects ProjectX (TopstepX), TradeLocker, tastytrade, Coinbase, Kraken and Hyperliquid with an API key.',
        fallbackBody: 'Broker Sync now connects ProjectX (TopstepX), TradeLocker, tastytrade, Coinbase, Kraken and Hyperliquid. Look for them in the list of brokers you can add.'
      }
    ]
  },
  {
    id: '2026-12-release-2-18-0',
    releasedAt: '2026-12-11',
    title: 'New in TradeTally 2.18',
    summary: 'Explore risk simulations, enhanced backtest charts, DCA reminders, playbook review filters and vision-capable AI providers.',
    steps: [
      {
        id: 'monte-carlo-risk',
        route: { name: 'metrics' },
        target: 'monte-carlo-risk',
        audience: 'pro',
        title: 'See the range of outcomes for your edge',
        body: 'Monte Carlo reshuffles your closed trades to project equity ranges and estimate risk of ruin. Adjust position size to see how it changes drawdown risk. The simulation uses your current trade and account filters.',
        fallbackBody: 'On the analytics Overview tab, open Monte Carlo & Risk of Ruin. If you have hidden the card, enable it in layout settings. Choose a date range with closed trades to run a simulation.'
      },
      {
        id: 'prop-challenge-simulator',
        route: { name: 'prop-firm' },
        target: 'prop-challenge-simulator',
        audience: 'pro',
        title: 'Test a challenge before paying for it',
        body: "Enter an evaluation's profit target and loss limits, or copy a saved rule profile. Hypothetical Challenge tests those rules against your trading history and simulated sequences of daily results.",
        fallbackBody: 'Open Hypothetical Challenge below your rule profiles to test evaluation rules against your own trading days. You can enter rules without first creating a profile.'
      },
      {
        id: 'backtest-chart-tools',
        route: { name: 'backtest' },
        target: 'backtest-chart-tools',
        title: 'Study and annotate your backtests',
        body: 'Start or reopen a session to change chart timeframes, add indicator studies and draw on the chart. Chart settings and drawings are saved with the session.',
        fallbackBody: 'In Backtest Sandbox, start or reopen a session to use chart timeframes, indicator studies and drawing tools. Your chart state is saved with the session.'
      },
      {
        id: 'dca-reminder',
        route: { name: 'analysis', query: { tab: 'holdings' } },
        target: 'dca-reminder',
        audience: 'pro',
        title: 'Keep recurring investments on schedule',
        body: 'Set a weekly, biweekly or monthly contribution reminder, with an optional amount and symbols. Mark it completed after logging your purchase. Upcoming dates can also appear in your calendar subscription from Integrations.',
        fallbackBody: 'On Investments, open the Holdings tab and find DCA Reminder. Set a schedule and, in Integrations, enable DCA investment reminders for your calendar feed.'
      },
      {
        id: 'playbook-review-filter',
        route: { name: 'trades' },
        target: 'playbook-review-filter',
        targetRequiresInteraction: true,
        title: 'Find trades that still need a review',
        body: 'Use Playbook Review in the advanced filters to separate unreviewed trades from completed reviews. You can also add the review-status column to your trade list.',
        fallbackBody: 'Open the trade filters and expand advanced filters to find Playbook Review. Filter for unreviewed trades, or add the review-status column from the column settings.'
      },
      {
        id: 'sticky-trade-filters',
        route: { name: 'trades' },
        target: 'sticky-trade-filters',
        targetRequiresInteraction: true,
        title: 'Keep filters within reach',
        body: 'As you scroll past the main filters, a compact filter bar keeps your active selections and filter controls within reach. You can also collapse cards on supported dashboard, analytics and integration sections.',
        fallbackBody: 'Scroll below the main trade filters to see the compact filter bar. Collapse controls on supported dashboard, analytics and integration cards let you keep frequently used sections in view.'
      },
      {
        id: 'screenshot-trade-analysis',
        resolveRoute: resolveLatestTradeRoute,
        target: 'screenshot-trade-analysis',
        audience: 'pro',
        title: 'Analyze screenshots with your chosen AI provider',
        body: 'Attach screenshots to a trade and choose Analyze Trade. Vision-capable Ollama, LM Studio, Local and Custom providers now support screenshot analysis alongside Gemini, OpenAI and Claude. Choose a model that accepts image input.',
        fallbackBody: 'Open a trade, attach screenshots and choose Analyze Trade. Vision-capable Ollama, LM Studio, Local and Custom providers now support images. Configure your provider in Settings under AI & Integrations.'
      }
    ]
  },
  {
    id: '2026-12-simulator-ai-summary',
    releasedAt: '2026-12-19',
    title: 'Pattern checks and an AI summary',
    summary: 'The What-If Simulator now checks each pattern against chance before stating it, and AI can explain the ones that pass.',
    steps: [
      {
        id: 'simulator-ai-summary',
        route: { name: 'behavioral-analytics', query: { tab: 'simulator' } },
        target: 'simulator-patterns',
        audience: 'pro',
        title: 'AI summaries for trade patterns',
        body: 'Open “Patterns in your actual trades” to see which patterns passed the evidence check. When available, “Summarize with AI” explains them and suggests what to test.',
        fallbackBody: 'Select at least five closed trades to see “Patterns in your actual trades” in the What-If Simulator. When available, “Summarize with AI” explains patterns that passed the evidence check.'
      }
    ]
  },
  {
    id: '2026-12-trade-conditions',
    releasedAt: '2026-12-24',
    title: 'Stops from your orders, results by conditions',
    summary: 'TradingView and Tradovate imports now read your stops and targets, and Analytics shows how you do in different market conditions.',
    steps: [
      {
        id: 'order-levels',
        route: { name: 'import' },
        target: 'import-dropzone',
        title: 'Stops and targets come in with your orders',
        body: 'Import order history from TradingView or Tradovate, and the stop and target you placed with an entry are added to the trade. If you moved a stop later, your broker may only show its last price, so check those trades.',
        fallbackBody: 'On the Import page, upload order history from TradingView or Tradovate. The stop and target you placed with an entry are added to the trade.'
      },
      {
        id: 'trade-conditions',
        route: { name: 'metrics' },
        target: 'trade-conditions',
        targetRequiresInteraction: true,
        audience: 'pro',
        title: 'See which conditions suit you',
        body: 'Results by Trade Conditions compares your trades by stock move, volume, days to expiration and strike distance.',
        fallbackBody: 'In Analytics, open the By Symbol & Strategy tab and find Results by Trade Conditions. It compares your trades by stock move, volume, days to expiration and strike distance.'
      }
    ]
  }
]

/** YYYY-MM-DD for a Date in the user's local calendar. */
export function localDateKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function findFeatureTour(id) {
  return FEATURE_TOURS.find(tour => tour.id === id) || null
}

/** Steps this user should see, given their plan. */
export function stepsForUser(tour, { isPro = false } = {}) {
  return (tour?.steps || []).filter(step => {
    const audience = step.audience || 'all'
    if (audience === 'pro') return isPro
    if (audience === 'free') return !isPro
    return true
  })
}

export const NEW_ACCOUNT_TOUR_GRACE_DAYS = 3

/**
 * Whether a release announcement is news to an account created at
 * `createdAt`. An unknown creation date counts as an older account.
 */
export function isTourForAccount(tour, createdAt, now = new Date()) {
  if (!tour) return false
  if (!createdAt) return true
  const created = new Date(createdAt)
  if (Number.isNaN(created.getTime())) return true
  if (tour.releasedAt && localDateKey(created) >= tour.releasedAt) return false
  return now.getTime() - created.getTime() >= NEW_ACCOUNT_TOUR_GRACE_DAYS * 86400000
}

/** Whether a tour is live on a given day (released and not past showUntil). */
export function isTourLive(tour, today = localDateKey()) {
  if (!tour) return false
  if (tour.releasedAt && today < tour.releasedAt) return false
  if (tour.showUntil && today > tour.showUntil) return false
  return true
}
