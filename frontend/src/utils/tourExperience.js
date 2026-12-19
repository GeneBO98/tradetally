// The trading-experience answer from the dashboard metric walkthrough. Saved
// per user so later tours (including the hosted Pro trial tour) reuse it
// instead of asking again.
const LEVELS = new Set(['beginner', 'intermediate', 'advanced'])
const key = userId => `tt_tour_experience_${userId}`

export function readTourExperience(userId) {
  if (!userId) return null
  try {
    const level = localStorage.getItem(key(userId))
    return LEVELS.has(level) ? level : null
  } catch {
    return null
  }
}

export function saveTourExperience(userId, level) {
  if (!userId || (level !== null && !LEVELS.has(level))) return
  try {
    if (level === null) localStorage.removeItem(key(userId))
    else localStorage.setItem(key(userId), level)
  } catch {
    // Storage disabled: the walkthrough still works, it just asks again.
  }
}
