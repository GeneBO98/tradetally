// uiPreferences key that records the answer to the "switch from UTC" prompt.
// Synced through user_settings.ui_preferences so one answer covers every device.
export const TIMEZONE_PROMPT_DISMISSED_KEY = 'timezone_prompt_dismissed'

// Names that all mean UTC/GMT+0 all year. Europe/London is deliberately not
// here: it moves to BST in summer.
const UTC_ALIASES = new Set([
  'UTC', 'UCT', 'GMT', 'GMT0', 'GMT+0', 'GMT-0', 'GREENWICH', 'UNIVERSAL', 'ZULU',
  'ETC/UTC', 'ETC/UCT', 'ETC/GMT', 'ETC/GMT0', 'ETC/GMT+0', 'ETC/GMT-0',
  'ETC/GREENWICH', 'ETC/UNIVERSAL', 'ETC/ZULU'
])

/**
 * The browser's IANA timezone (e.g. "America/Chicago"), or null when the
 * runtime does not report one.
 * @returns {string|null}
 */
export function getBrowserTimezone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone.trim() ? zone.trim() : null
  } catch {
    return null
  }
}

/**
 * True when the zone is empty or any spelling of UTC.
 * @param {string|null|undefined} zone
 * @returns {boolean}
 */
export function isUtcTimezone(zone) {
  if (typeof zone !== 'string' || !zone.trim()) return true
  return UTC_ALIASES.has(zone.trim().toUpperCase())
}
