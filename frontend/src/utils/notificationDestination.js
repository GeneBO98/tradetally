export function notificationDestination({ type, metadata }) {
  switch (type) {
    case 'sync_failed':
    case 'sync_recovered': return '/broker-sync'
    case 'import_review':
    case 'import_partial':
    case 'import_done': return metadata?.importId && !metadata.resolved
      ? { path: '/import', query: { result: metadata.importId } } : '/import'
    case 'trade_review':
      if (metadata?.area === 'imports') return '/import'
      if (metadata?.trade_id && !metadata.resolved) return `/trades/${metadata.trade_id}`
      return metadata?.resolved ? '/trades' : { path: '/trades', query: { needs_review: 'true' } }
    // Other portfolio alerts open the holdings tab where they are handled.
    case 'portfolio_alert':
      if (metadata?.category !== 'thesis' || metadata.resolved) return undefined
      return { path: '/analysis', query: { tab: 'holdings', thesis: metadata.symbol, ...(metadata.is_contract && { contracts: 'true' }) } }
    case 'trades_updated': return metadata?.trade_id ? `/trades/${metadata.trade_id}` : '/trades'
    case 'symbols_pending': return { path: '/import', query: { symbols: 'unmapped' } }
    case 'feature_available':
      if (metadata?.area === 'broker_sync') return '/broker-sync'
      if (metadata?.area === 'diary') return '/diary'
      if (metadata?.area === 'metrics') return '/metrics'
      return '/import'
    case 'payment_failed': return '/billing'
    case 'report_ready': return '/metrics/edge-report'
    case 'pattern_detected': return '/metrics/behavioral'
    case 'journal_prompt': return metadata?.resolved ? '/diary' : { path: '/diary/new', query: { date: metadata?.date } }
    case 'trade_milestone': return '/metrics'
  }
}
