// Parsing and formatting for the app's own date and time fields
// (BaseDatePicker, BaseTimePicker). Values stay in the native input formats,
// YYYY-MM-DD and HH:MM (24-hour), so forms and the API see no change.
// Dates are built from their parts and never through `new Date('YYYY-MM-DD')`,
// which reads the string as UTC midnight and can land on the previous day.

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']
export const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']

const pad = n => String(n).padStart(2, '0')

export function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate()
}

// YYYY-MM-DD for a real calendar date, or null.
export function isoFromParts(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 1000 || year > 9999 || month < 1 || month > 12) return null
  if (day < 1 || day > daysInMonth(year, month)) return null
  return `${year}-${pad(month)}-${pad(day)}`
}

export function partsOfIso(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''))
  if (!match) return null
  const [year, month, day] = match.slice(1).map(Number)
  return isoFromParts(year, month, day) ? { year, month, day } : null
}

export function isIsoDate(value) {
  return partsOfIso(value) !== null
}

export function todayIso(now = new Date()) {
  return isoFromParts(now.getFullYear(), now.getMonth() + 1, now.getDate())
}

// "Dec 08, 2026", matching formatTradeDate's default pattern.
export function formatIsoDate(iso) {
  const parts = partsOfIso(iso)
  return parts ? `${MONTHS[parts.month - 1]} ${pad(parts.day)}, ${parts.year}` : ''
}

// Whether the browser's locale writes numeric dates day first (18/12/2026),
// as a native date input would read them.
export function localeDayFirst(locale) {
  try {
    const order = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'numeric', year: 'numeric' })
      .formatToParts(new Date(2026, 11, 18))
      .map(part => part.type)
      .filter(type => type === 'day' || type === 'month')
    return order[0] === 'day'
  } catch {
    return false
  }
}

// Whether the browser's locale shows times on a 24-hour clock.
export function localeUses24h(locale) {
  try {
    const cycle = new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hourCycle
    return cycle === 'h23' || cycle === 'h24'
  } catch {
    return false
  }
}

function monthFromName(name) {
  const key = String(name).slice(0, 3).toLowerCase()
  const index = MONTHS.findIndex(m => m.toLowerCase() === key)
  return index >= 0 ? index + 1 : null
}

/**
 * Reads what a trader types into a date field: 2026-12-18, 12/18/2026 (or
 * 18/12/2026 when `dayFirst`), Dec 18, 2026, December 18 2026 or 18 Dec 2026.
 * Returns YYYY-MM-DD, '' for an empty field, or null when the text is not a
 * real date.
 */
export function parseDateText(text, { dayFirst = false } = {}) {
  const value = String(text ?? '').trim()
  if (!value) return ''
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value)
  if (match) return isoFromParts(Number(match[1]), Number(match[2]), Number(match[3]))
  match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value)
  if (match) {
    const [first, second, year] = [Number(match[1]), Number(match[2]), Number(match[3])]
    return dayFirst ? isoFromParts(year, second, first) : isoFromParts(year, first, second)
  }
  match = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i.exec(value)
  if (match) {
    const month = monthFromName(match[1])
    return month ? isoFromParts(Number(match[3]), month, Number(match[2])) : null
  }
  match = /^(\d{1,2})\s+([a-z]{3,9})\.?,?\s+(\d{4})$/i.exec(value)
  if (match) {
    const month = monthFromName(match[2])
    return month ? isoFromParts(Number(match[3]), month, Number(match[1])) : null
  }
  return null
}

// Whole-day arithmetic on YYYY-MM-DD values.
export function addDays(iso, days) {
  const parts = partsOfIso(iso)
  if (!parts) return iso
  const d = new Date(parts.year, parts.month - 1, parts.day + days)
  return isoFromParts(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

// Same day in another month, clamped to that month's last day.
export function addMonths(iso, months) {
  const parts = partsOfIso(iso)
  if (!parts) return iso
  const index = parts.year * 12 + (parts.month - 1) + months
  const year = Math.floor(index / 12)
  const month = (index % 12) + 1
  return isoFromParts(year, month, Math.min(parts.day, daysInMonth(year, month)))
}

export function weekdayOf(iso) {
  const parts = partsOfIso(iso)
  return parts ? new Date(parts.year, parts.month - 1, parts.day).getDay() : 0
}

// An empty bound means no bound. ISO strings compare correctly as text.
export function inRange(iso, min, max) {
  if (!isIsoDate(iso)) return false
  if (isIsoDate(min) && iso < min) return false
  if (isIsoDate(max) && iso > max) return false
  return true
}

// ---- Times ----

export function isTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''))
}

// "9:30 AM" for "09:30", or "09:30" on a 24-hour clock.
export function formatTime(value, { hour12 = true } = {}) {
  if (!isTime(value)) return ''
  if (!hour12) return value
  const [h, m] = value.split(':').map(Number)
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`
}

/**
 * Reads a typed time: 21:30, 9:30 pm, 9:30PM, 9pm, 930 or 0930. Returns
 * HH:MM, '' for an empty field, or null when it is not a time.
 */
export function parseTimeText(text) {
  const value = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!value) return ''
  const match = /^(\d{1,2})(?::?(\d{2}))?\s?(a|p|am|pm|a\.m\.|p\.m\.)?$/.exec(value)
  if (!match) return null
  let hour = Number(match[1])
  const minute = match[2] === undefined ? 0 : Number(match[2])
  const meridiem = match[3]?.[0]
  if (minute > 59) return null
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (meridiem === 'p' ? 12 : 0)
  } else if (hour > 23 || (match[2] === undefined && match[1].length > 2)) {
    return null
  }
  return `${pad(hour)}:${pad(minute)}`
}
