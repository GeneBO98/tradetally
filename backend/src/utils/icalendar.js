/**
 * Minimal RFC 5545 (iCalendar) serializer for read-only subscription feeds.
 *
 * Spec: https://www.rfc-editor.org/rfc/rfc5545
 *   - 3.1   content lines: CRLF line breaks, folded at 75 octets, a
 *           continuation line starts with one space (which counts toward
 *           the 75); a fold must not split a multi-octet UTF-8 sequence.
 *   - 3.3.11 TEXT escaping: backslash, semicolon, comma, newline.
 *   - 3.3.4 / 3.3.5 DATE and UTC DATE-TIME ("Z") forms.
 *   - 3.6.1 VEVENT: an all-day event's DTEND is the exclusive next day.
 * REFRESH-INTERVAL: https://www.rfc-editor.org/rfc/rfc7986#section-5.7
 *
 * Timed events are emitted in UTC only, so no VTIMEZONE is needed.
 */

const CRLF = '\r\n';
const MAX_LINE_OCTETS = 75;

/**
 * Escape a TEXT property value. Backslash first so the escapes added for
 * the other characters are not themselves doubled.
 */
function escapeText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    // Other control characters are not allowed in TEXT (HTAB is).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
}

/**
 * Fold one content line so that no physical line exceeds 75 octets of UTF-8.
 * Splits only between code points (never inside a surrogate pair or a
 * multi-byte sequence). Continuation lines start with a single space.
 */
function foldLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= MAX_LINE_OCTETS) {
    return line;
  }

  const parts = [];
  let current = '';
  let currentOctets = 0;
  let limit = MAX_LINE_OCTETS;

  for (const char of line) { // iterates by code point
    const octets = Buffer.byteLength(char, 'utf8');
    if (currentOctets + octets > limit) {
      parts.push(current);
      current = '';
      currentOctets = 0;
      limit = MAX_LINE_OCTETS - 1; // room for the leading space
    }
    current += char;
    currentOctets += octets;
  }
  parts.push(current);

  return parts.join(`${CRLF} `);
}

/** Reverse of foldLine, used by tests and for debugging. */
function unfold(text) {
  return String(text).replace(/\r\n[ \t]/g, '');
}

function pad(n) {
  return String(n).padStart(2, '0');
}

/** UTC DATE-TIME, e.g. 20261201T143000Z */
function formatUtcDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid date-time for iCalendar');
  }
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function parseIsoDate(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!match) {
    throw new Error(`Invalid date for iCalendar: ${isoDate}`);
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.getUTCFullYear() !== Number(match[1]) || date.getUTCMonth() !== Number(match[2]) - 1 || date.getUTCDate() !== Number(match[3])) {
    throw new Error(`Invalid date for iCalendar: ${isoDate}`);
  }
  return date;
}

/** DATE value from 'YYYY-MM-DD', e.g. 20261201 */
function formatDate(isoDate) {
  const date = parseIsoDate(isoDate);
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
}

/** 'YYYY-MM-DD' plus n days (handles month/year rollover). */
function addDays(isoDate, days) {
  const date = parseIsoDate(isoDate);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Strip anything that would break a URI or UID content line. */
function sanitizeRaw(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, '');
}

/**
 * Serialize one VEVENT to an array of unfolded content lines.
 *
 * event: {
 *   uid: string (stable across refreshes),
 *   summary: string,
 *   description?: string,
 *   url?: string,
 *   categories?: string[],
 *   allDay?: { date: 'YYYY-MM-DD' }            // one-day all-day event
 *   start?: Date, end?: Date                   // timed event, emitted in UTC
 * }
 */
function eventLines(event, dtstamp) {
  if (!event || !event.uid) {
    throw new Error('iCalendar event requires a uid');
  }

  const lines = ['BEGIN:VEVENT', `UID:${sanitizeRaw(event.uid)}`, `DTSTAMP:${dtstamp}`];

  if (event.allDay) {
    const startDate = event.allDay.date;
    lines.push(`DTSTART;VALUE=DATE:${formatDate(startDate)}`);
    lines.push(`DTEND;VALUE=DATE:${formatDate(addDays(startDate, 1))}`);
  } else {
    if (!event.start || !event.end) {
      throw new Error('Timed iCalendar event requires start and end');
    }
    lines.push(`DTSTART:${formatUtcDateTime(event.start)}`);
    lines.push(`DTEND:${formatUtcDateTime(event.end)}`);
  }

  lines.push(`SUMMARY:${escapeText(event.summary)}`);
  if (event.description) {
    lines.push(`DESCRIPTION:${escapeText(event.description)}`);
  }
  if (event.url) {
    lines.push(`URL:${sanitizeRaw(event.url)}`);
  }
  if (Array.isArray(event.categories) && event.categories.length > 0) {
    lines.push(`CATEGORIES:${event.categories.map(escapeText).join(',')}`);
  }
  // Informational entries should not block the user's free/busy time.
  lines.push(`TRANSP:${event.transparent === false ? 'OPAQUE' : 'TRANSPARENT'}`);
  lines.push('END:VEVENT');
  return lines;
}

/**
 * Build a complete VCALENDAR document.
 *
 * @param {object} options
 * @param {string} options.name          X-WR-CALNAME
 * @param {string} [options.description] X-WR-CALDESC
 * @param {string} [options.refreshInterval='PT6H'] ISO 8601 duration
 * @param {Array}  options.events
 * @param {Date}   [options.now]         DTSTAMP source (injectable for tests)
 * @returns {string} CRLF-delimited, folded iCalendar text ending in CRLF
 */
function buildCalendar({ name, description, refreshInterval = 'PT6H', events = [], now = new Date() }) {
  const dtstamp = formatUtcDateTime(now);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TradeTally//Calendar Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(name)}`
  ];
  if (description) {
    lines.push(`X-WR-CALDESC:${escapeText(description)}`);
  }
  lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${refreshInterval}`);
  lines.push(`X-PUBLISHED-TTL:${refreshInterval}`);

  for (const event of events) {
    lines.push(...eventLines(event, dtstamp));
  }
  lines.push('END:VCALENDAR');

  return lines.map(foldLine).join(CRLF) + CRLF;
}

module.exports = {
  CRLF,
  MAX_LINE_OCTETS,
  escapeText,
  foldLine,
  unfold,
  formatUtcDateTime,
  formatDate,
  addDays,
  buildCalendar
};
