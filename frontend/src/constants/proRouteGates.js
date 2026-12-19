// Copy for Pro-only pages. When a free user opens one of these routes on a
// billing-enabled instance, ProRouteGate renders the page title and summary
// with a lock card in place of the view, so the view's API calls never fire.
//
// `feature` is the key sent to /pricing?feature= and on upgrade_prompt_*
// analytics events. Keys are the snake_case route names so the hosted pricing
// page can resolve them.

export const PRO_ROUTE_GATES = {
  edge_report: {
    feature: 'edge_report',
    title: 'Edge Report',
    summary: "A weekly read on what's working and what's costing you.",
    description: 'Every Monday you get your numbers against the prior week, your best result, your biggest drag, and one thing to check next week, here and by email.'
  },
  partial_exit_analytics: {
    feature: 'partial_exit_analytics',
    title: 'Partial Exit Analytics',
    summary: 'Analyze how each partial exit level performs across your trades.',
    description: 'See what scaling out at each exit level did to your results, so you can tell whether taking partials helps or costs you.'
  },
  health_analytics: {
    feature: 'health_analytics',
    title: 'Health Analytics',
    summary: 'Analyze how your health metrics correlate with trading performance.',
    description: 'Line up sleep, heart rate and stress data with your trades to see which conditions you trade best and worst in.'
  },
  trade_management: {
    feature: 'trade_management',
    title: 'Trade Management',
    summary: 'Analyze trade execution quality with R-Multiple analysis.',
    description: 'Measure every trade in R against its stop and target to see how well you manage risk once you are in a position.'
  },
  playbooks: {
    feature: 'playbooks',
    title: 'Playbooks & Grading Profiles',
    summary: 'Define structured setups, self-grade trades, and measure plan adherence.',
    description: 'Write down the setups you trade, grade each trade against them, and track how often you follow your own plan.'
  },
  analysis: {
    feature: 'analysis',
    title: 'Investments',
    summary: 'Analyze stocks and track your portfolio.',
    description: 'Screen and scan stocks, track your long-term holdings and income, and analyze any symbol in depth.'
  },
  analysis_compare: {
    feature: 'analysis_compare',
    title: 'Compare Accounts',
    summary: 'Compare the performance of your investment accounts side by side.',
    description: 'Pick two or more accounts and compare their returns over the same period.'
  },
  retirement_planner: {
    feature: 'retirement_planner',
    title: 'Retirement Planner',
    summary: 'Turn your tracked portfolios, future contributions, and retirement goals into a practical range of outcomes.',
    description: 'Project your tracked portfolios forward with contributions, withdrawals and Social Security to see whether your plan holds up.'
  },
  stock_analysis: {
    feature: 'stock_analysis',
    title: 'Stock Analysis',
    summary: 'Quality and valuation analysis for a single stock.',
    description: 'Look up any symbol for its 8 Pillars score and valuation.'
  },
  holding_detail: {
    feature: 'holding_detail',
    title: 'Holding Detail',
    summary: 'Detail for one of your long-term holdings.',
    description: 'Track the lots, cost basis and performance of each long-term holding.'
  },
  markets: {
    feature: 'markets',
    title: 'Watchlists',
    summary: 'Track stocks, monitor market data, and create price alerts.',
    description: 'Build watchlists with live prices and set price alerts on the symbols you follow.'
  },
  watchlist_detail: {
    feature: 'watchlist_detail',
    title: 'Watchlist',
    summary: 'Track stocks, monitor market data, and create price alerts.',
    description: 'Build watchlists with live prices and set price alerts on the symbols you follow.'
  },
  price_alerts: {
    feature: 'price_alerts',
    title: 'Price Alerts',
    summary: 'Get notified when your stocks reach target prices.',
    description: 'Set a target price or percent move on any symbol and get notified when it hits.'
  },
  web_mentions: {
    feature: 'web_mentions',
    title: 'Web Mentions',
    summary: 'Alerts for financial news feeds, holdings, watchlists, sectors, and custom terms.',
    description: 'Get alerted when the symbols you hold or watch, or terms you choose, show up in the financial news feeds TradeTally follows.'
  },
  notifications: {
    feature: 'notifications',
    title: 'Notifications',
    summary: 'Every alert TradeTally has sent you.',
    description: 'Keep the full history of your price alerts and other notifications in one place, and mark or clear them in bulk.'
  }
}

export function getProRouteGate(key) {
  return PRO_ROUTE_GATES[key] || null
}
