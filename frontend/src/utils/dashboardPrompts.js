/**
 * The dashboard shows at most one promotional or guidance banner above the
 * stats. Each candidate names its kind; the first visible candidate of the
 * highest-priority kind wins. Hosted builds can add their own candidates
 * (trial progress, product announcements) with one of these kinds.
 */
export const DASHBOARD_PROMPT_PRIORITY = Object.freeze([
  'billing', // trial countdown, trial ended
  'onboarding', // getting-started steps and tours
  'review-focus', // five-session review setup
  'year-wrapped', // year in review
  'announcement' // product announcements
])

/**
 * @param {Array<{ id: string, kind: string, visible: boolean }>} candidates
 * @returns {string|null} id of the banner to show
 */
export function pickDashboardPrompt(candidates) {
  let best = null
  let bestRank = Infinity
  for (const candidate of candidates || []) {
    if (!candidate?.visible) continue
    const rank = DASHBOARD_PROMPT_PRIORITY.indexOf(candidate.kind)
    if (rank === -1) continue
    if (rank < bestRank) {
      best = candidate
      bestRank = rank
    }
  }
  return best ? best.id : null
}

const SNAPSHOT_PREFIX = 'tt-dashboard-status:'
// Older answers are not trusted for first paint; the page waits instead.
export const DASHBOARD_STATUS_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Last known onboarding, sample-data and billing status for a user. The
 * dashboard renders its banners from this on first paint and revalidates in
 * the background, so a banner is not inserted above the stats after load.
 * Only fields that were actually fetched are present.
 */
export function readDashboardStatusSnapshot(userId, now = Date.now()) {
  if (!userId) return null
  try {
    const saved = JSON.parse(localStorage.getItem(SNAPSHOT_PREFIX + userId) || 'null')
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null
    if (!(now - Number(saved.saved_at) < DASHBOARD_STATUS_SNAPSHOT_MAX_AGE_MS)) return null
    return saved
  } catch {
    return null
  }
}

export function writeDashboardStatusSnapshot(userId, patch, now = Date.now()) {
  if (!userId || !patch) return
  try {
    const next = { ...(readDashboardStatusSnapshot(userId, now) || {}), ...patch, saved_at: now }
    localStorage.setItem(SNAPSHOT_PREFIX + userId, JSON.stringify(next))
  } catch {
    // Storage unavailable or full: banners wait for their requests instead.
  }
}
