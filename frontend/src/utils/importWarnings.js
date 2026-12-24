/**
 * Trade-level import warnings, as stored in trades.import_warnings and sent
 * in import diagnostics as trade_warnings. Each has a code, a short message,
 * an optional longer detail, and a verdict telling the user whether it needs
 * their attention.
 */
export const IMPORT_WARNING_VERDICTS = Object.freeze({
  safe_to_ignore: {
    label: 'Safe to ignore',
    tone: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  },
  review: {
    label: 'Worth checking',
    tone: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
  },
})

export function getTradeImportWarnings(trade) {
  const raw = trade?.import_warnings ?? trade?.importWarnings
  if (!raw) return []
  if (Array.isArray(raw)) return raw.filter(Boolean)
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter(Boolean) : []
    } catch {
      return []
    }
  }
  return []
}

// Notes added by a later check of stored trades, not by the importer.
const TRADE_REVIEW_CODES = ['split_unclear', 'expired_in_the_money', 'import_misread', 'profit_unclear']

export function needsTradeReview(warnings) {
  return warnings.some((warning) => TRADE_REVIEW_CODES.includes(warning.code))
}

export function importWarningsHeading(warnings) {
  return needsTradeReview(warnings) ? 'Check this trade' : 'Flagged during import'
}

export function verdictLabel(verdict) {
  return IMPORT_WARNING_VERDICTS[verdict]?.label || IMPORT_WARNING_VERDICTS.review.label
}

export function verdictTone(verdict) {
  return IMPORT_WARNING_VERDICTS[verdict]?.tone || IMPORT_WARNING_VERDICTS.review.tone
}

/**
 * Hover text for the badge: one line per warning, each with its verdict, so
 * the user learns what happened and whether to act without leaving the list.
 */
export function importWarningsTitle(warnings) {
  return warnings
    .map((warning) => `${warning.message} (${verdictLabel(warning.verdict)})`)
    .join('\n')
}
