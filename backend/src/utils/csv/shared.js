const { normalizePositionQuantity, addQuantity, quantitiesMatch } = require('../tradeQuantity');
const { getFuturesPointValue, getFuturesOptionMultiplier, isPlausibleFuturesSymbol, extractUnderlyingFromFuturesSymbol, contractCode } = require('../futuresUtils');

const MONTH_NAME_NUMBERS = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

const TIMEZONE_ABBREVIATION_OFFSETS = {
  UTC: 'Z',
  GMT: 'Z',
  EST: '-05:00',
  EDT: '-04:00',
  CST: '-06:00',
  CDT: '-05:00',
  MST: '-07:00',
  MDT: '-06:00',
  PST: '-08:00',
  PDT: '-07:00',
  CET: '+01:00',
  CEST: '+02:00',
  EET: '+02:00',
  EEST: '+03:00',
  JST: '+09:00',
  KST: '+09:00',
  AEST: '+10:00',
  AEDT: '+11:00',
  ACST: '+09:30',
  ACDT: '+10:30',
  AWST: '+08:00',
  NZST: '+12:00',
  NZDT: '+13:00'
};

function formatValidatedDate(yearValue, monthValue, dayValue) {
  const year = Number(yearValue);
  const month = Number(monthValue);
  const day = Number(dayValue);

  if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// undefined means another format may match. null means a recognized date
// is invalid and must not fall through to the permissive JS Date parser.
function parseSeparatedNumericDate(value, options = {}) {
  const yearFirstMatch = value.match(/^(\d{4})([\/.\-])(\d{1,2})\2(\d{1,2})(?=\D|$)/);
  if (yearFirstMatch) {
    return formatValidatedDate(yearFirstMatch[1], yearFirstMatch[3], yearFirstMatch[4]);
  }

  const yearLastMatch = value.match(/^(\d{1,2})([\/.\-])(\d{1,2})\2(\d{4})(?=\D|$)/);
  if (!yearLastMatch) return undefined;

  const first = Number(yearLastMatch[1]);
  const separator = yearLastMatch[2];
  const second = Number(yearLastMatch[3]);
  const year = yearLastMatch[4];
  let month;
  let day;

  if (first > 12) {
    day = first;
    month = second;
  } else if (second > 12) {
    month = first;
    day = second;
  } else if (separator === '/' && options.date_order !== 'day_first') {
    // Preserve the existing US convention for ambiguous slash-separated dates.
    month = first;
    day = second;
  } else {
    // Dash- and dot-separated broker exports are conventionally day-first.
    day = first;
    month = second;
  }

  return formatValidatedDate(year, month, day);
}

function parseMonthNameDate(value) {
  const monthFirstMatch = value.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})(?=\D|$)/);
  if (monthFirstMatch) {
    const month = MONTH_NAME_NUMBERS[monthFirstMatch[1].toLowerCase()];
    return month ? formatValidatedDate(monthFirstMatch[3], month, monthFirstMatch[2]) : null;
  }

  const dayFirstMatch = value.match(/^(\d{1,2})[\s\-]+([A-Za-z]+)[\s\-]+(\d{4})(?=\D|$)/);
  if (dayFirstMatch) {
    const month = MONTH_NAME_NUMBERS[dayFirstMatch[2].toLowerCase()];
    return month ? formatValidatedDate(dayFirstMatch[3], month, dayFirstMatch[1]) : null;
  }

  return null;
}

function parseExcelSerial(value) {
  if (!/^\d{5}(?:\.\d+)?$/.test(value)) return null;

  const serial = Number(value);
  if (!Number.isFinite(serial) || serial <= 0 || serial >= 100000) return null;

  const milliseconds = Date.UTC(1899, 11, 30) + Math.round(serial * 24 * 60 * 60 * 1000);
  const date = new Date(milliseconds);
  const year = date.getUTCFullYear();
  if (year < 1900 || year > 2100) return null;

  return date;
}

function parseEpochTimestamp(value) {
  if (!/^\d{10}(?:\.\d+)?$/.test(value) && !/^\d{13}$/.test(value)) return null;

  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return null;
  const milliseconds = value.includes('.') || value.length === 10
    ? numericValue * 1000
    : numericValue;
  const date = new Date(milliseconds);
  const year = date.getUTCFullYear();
  return year >= 1900 && year <= 2100 ? date : null;
}

function normalizeNumericTimezoneOffset(value) {
  const match = String(value || '').replace(/\s+/g, '').match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!match) return null;

  const hours = Number(match[2]);
  const minutes = Number(match[3] || 0);
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;

  return `${match[1]}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function extractTimezoneSuffix(value) {
  const input = String(value || '').trim();

  const namedMatch = input.match(/^(.*?)(?:\s*,\s*|\s+)((?:GMT|UTC)(?:\s*[+-]\s*\d{1,2}(?::?\d{2})?)?|[A-Za-z]{2,5})$/i);
  if (namedMatch) {
    const token = namedMatch[2].replace(/\s+/g, '').toUpperCase();
    const fixedOffset = TIMEZONE_ABBREVIATION_OFFSETS[token];
    if (fixedOffset) return { body: namedMatch[1].trim(), offset: fixedOffset };

    const gmtOffsetMatch = token.match(/^(?:GMT|UTC)([+-].+)$/);
    const offset = gmtOffsetMatch ? normalizeNumericTimezoneOffset(gmtOffsetMatch[1]) : null;
    if (offset) return { body: namedMatch[1].trim(), offset };
  }

  const numericMatch = input.match(/^(.*?\d)(?:\s*)(Z|[+-]\d{2}:?\d{2})$/i);
  if (numericMatch) {
    const offset = numericMatch[2].toUpperCase() === 'Z'
      ? 'Z'
      : normalizeNumericTimezoneOffset(numericMatch[2]);
    if (offset) return { body: numericMatch[1].trim(), offset };
  }

  const separatedHourOffsetMatch = input.match(/^(.*?\d)\s+([+-]\d{1,2})$/);
  if (separatedHourOffsetMatch) {
    const offset = normalizeNumericTimezoneOffset(separatedHourOffsetMatch[2]);
    if (offset) return { body: separatedHourOffsetMatch[1].trim(), offset };
  }

  return { body: input, offset: null };
}


// Spreadsheet round-trips sometimes drop the space between an ISO date and
// its time ("2026-09-1603:49:58").
function separateGluedDateTime(value) {
  return value.replace(/^(\d{4}-\d{2}-\d{2})(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/, '$1 $2');
}

function parseDate(dateStr, options = {}) {
  if (!dateStr || dateStr.toString().trim() === '') return null;

  // Remove leading and trailing quotes/apostrophes (including Unicode curly quotes), then trim
  const cleanDateStr = dateStr.toString().replace(/^[\x27\x22\u2018\u2019\u201C\u201D]|[\x27\x22\u2018\u2019\u201C\u201D]$/g, '').trim();
  const normalizedDateStr = extractTimezoneSuffix(separateGluedDateTime(cleanDateStr)).body.replace(
    /^([A-Za-z]+ \d{1,2}, \d{4})(\d{1,2}:\d{2}(?::\d{2})?\s*[AP]M)$/i,
    '$1 $2'
  );

  const separatedDate = parseSeparatedNumericDate(normalizedDateStr, options);
  if (separatedDate !== undefined) return separatedDate;

  const namedDate = parseMonthNameDate(normalizedDateStr);
  if (namedDate) return namedDate;

  const epochDate = parseEpochTimestamp(normalizedDateStr);
  if (epochDate) return epochDate.toISOString().slice(0, 10);

  const excelDate = parseExcelSerial(normalizedDateStr);
  if (excelDate) return excelDate.toISOString().slice(0, 10);

  const ddmmyyyyMatch = normalizedDateStr.match(/^(\d{1,2})-(\d{1,2})-(\d{4})(?:\s|$)/);
  if (ddmmyyyyMatch) {
    const [_, day, month, year] = ddmmyyyyMatch;
    const dayNum = parseInt(day, 10);
    const monthNum = parseInt(month, 10);
    const yearNum = parseInt(year, 10);

    if (monthNum < 1 || monthNum > 12) return null;
    if (dayNum < 1 || dayNum > 31) return null;
    if (yearNum < 1900 || yearNum > 2100) return null;

    const date = new Date(yearNum, monthNum - 1, dayNum);
    if (date.getFullYear() !== yearNum || date.getMonth() !== monthNum - 1 || date.getDate() !== dayNum) {
      return null;
    }

    return `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
  }

  // Try to parse IBKR format XX-XX-YY (could be MM-DD-YY or DD-MM-YY)
  const xxyyMatch = normalizedDateStr.match(/^(\d{1,2})-(\d{1,2})-(\d{2})/);
  if (xxyyMatch) {
    const [_, first, second, shortYear] = xxyyMatch;
    const firstNum = parseInt(first);
    const secondNum = parseInt(second);
    const yearNum = 2000 + parseInt(shortYear);

    // Determine if this is MM-DD-YY or DD-MM-YY format
    // If first > 12, it must be DD-MM-YY (day first)
    // If second > 12, it must be MM-DD-YY (month first)
    // If both <= 12, assume DD-MM-YY (more common internationally and in IBKR Activity Statements)
    let monthNum, dayNum;
    if (firstNum > 12) {
      // First number is too large to be a month, so it's DD-MM-YY
      dayNum = firstNum;
      monthNum = secondNum;
    } else if (secondNum > 12) {
      // Second number is too large to be a month, so it's MM-DD-YY
      monthNum = firstNum;
      dayNum = secondNum;
    } else {
      // Ambiguous - default to DD-MM-YY (IBKR Activity Statement format)
      dayNum = firstNum;
      monthNum = secondNum;
    }

    // Validate the calendar date for PostgreSQL 16 compatibility (no 31-02)
    return formatValidatedDate(yearNum, monthNum, dayNum);
  }

  // Try to parse IBKR Flex Query format: YYYYMMDD or YYYYMMDD;HHMMSS
  // This format is used in IBKR Japan and other regional Flex Query exports
  const ibkrFlexMatch = normalizedDateStr.match(/^(\d{4})(\d{2})(\d{2})(;(\d{2})(\d{2})(\d{2}))?$/);
  if (ibkrFlexMatch) {
    const [, year, month, day] = ibkrFlexMatch;

    // Validate the calendar date for PostgreSQL 16 compatibility
    return formatValidatedDate(year, month, day);
  }

  // Try to parse slash-separated YYYY dates. Prefer MM/DD/YYYY for ambiguous
  // US-style dates, but accept DD/MM/YYYY when the first component cannot be a
  // month.
  const mmddyyyyMatch = normalizedDateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mmddyyyyMatch) {
    const [_, first, second, year] = mmddyyyyMatch;
    const firstNum = parseInt(first);
    const secondNum = parseInt(second);
    const monthNum = firstNum > 12 ? secondNum : firstNum;
    const dayNum = firstNum > 12 ? firstNum : secondNum;
    const yearNum = parseInt(year);

    // Validate date components for PostgreSQL 16 compatibility
    if (monthNum < 1 || monthNum > 12) return null;
    if (dayNum < 1 || dayNum > 31) return null;
    if (yearNum < 1900 || yearNum > 2100) return null;

    // Validate the date is actually valid (e.g., not Feb 30)
    const date = new Date(yearNum, monthNum - 1, dayNum);
    if (date.getFullYear() !== yearNum || date.getMonth() !== monthNum - 1 || date.getDate() !== dayNum) {
      return null; // Invalid date (e.g., Feb 30)
    }

    // Create date in YYYY-MM-DD format directly to avoid timezone issues
    const monthPadded = monthNum.toString().padStart(2, '0');
    const dayPadded = dayNum.toString().padStart(2, '0');
    return `${yearNum}-${monthPadded}-${dayPadded}`;
  }

  // Try to parse MM/DD/YY format (2-digit year with slashes, used in some IBKR Flex Query exports)
  // Also handles MM/DD/YY;HHMMSS by matching only the date portion. Use the
  // same day/month order as the four-digit form: DD/MM/YY when the first
  // component cannot be a month or the caller asked for day-first dates.
  const mmddyySlashMatch = normalizedDateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})(?:;|$|\s)/);
  if (mmddyySlashMatch) {
    const [_, first, second, shortYear] = mmddyySlashMatch;
    const firstNum = parseInt(first, 10);
    const secondNum = parseInt(second, 10);
    const dayFirst = firstNum > 12 || (secondNum <= 12 && options.date_order === 'day_first');
    const monthNum = dayFirst ? secondNum : firstNum;
    const dayNum = dayFirst ? firstNum : secondNum;
    const yearNum = 2000 + parseInt(shortYear);

    return formatValidatedDate(yearNum, monthNum, dayNum);
  }

  const monthNameMatch = normalizedDateStr.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (monthNameMatch) {
    const [, monthName, day, year] = monthNameMatch;
    const date = new Date(`${monthName} ${day}, ${year}`);
    if (isNaN(date.getTime())) return null;

    const yearNum = date.getFullYear();
    if (yearNum < 1900 || yearNum > 2100) return null;

    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yearNum}-${mm}-${dd}`;
  }

  // Fall back to default date parsing with validation
  try {
    const date = new Date(normalizedDateStr);
    if (isNaN(date.getTime())) return null;

    // Additional validation for PostgreSQL 16
    const year = date.getFullYear();
    if (year < 1900 || year > 2100) return null;

    // Use local date components to avoid timezone shifting
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  } catch (error) {
    console.warn(`Invalid date format: ${cleanDateStr}`);
    return null;
  }
}

function parseTimeOnly(timeStr) {
  if (!timeStr || timeStr.toString().trim() === '') return null;

  const cleanTimeStr = timeStr.toString().replace(/^[\x27\x22\u2018\u2019\u201C\u201D]|[\x27\x22\u2018\u2019\u201C\u201D]$/g, '').trim();
  // Match a leading clock time, tolerating a trailing timezone annotation such as
  // "04:47:39,GMT-04" (Tiger Brokers), "09:30:00 EST", or "13:05 GMT+0530".
  // The lookahead requires end-of-string or a non-time character after the time,
  // so this never grabs a partial time out of a full datetime (which starts with a date).
  // A 12-hour suffix ("1:45:30 PM", "12:05 a.m.") is applied to the hour.
  const timeOnlyMatch = cleanTimeStr.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s*([AP])\.?M\.?(?![A-Z]))?(?=$|[^\d:])/i);
  if (!timeOnlyMatch) return null;

  const [, hour, minute, second = '00', meridiem] = timeOnlyMatch;
  let hourNum = parseInt(hour, 10);
  const minuteNum = parseInt(minute, 10);
  const secondNum = parseInt(second, 10);

  if (meridiem) {
    if (hourNum < 1 || hourNum > 12) return null;
    hourNum = (hourNum % 12) + (meridiem.toUpperCase() === 'P' ? 12 : 0);
  }

  if (hourNum < 0 || hourNum > 23 || minuteNum < 0 || minuteNum > 59 || secondNum < 0 || secondNum > 59) {
    return null;
  }

  return `${String(hourNum).padStart(2, '0')}:${minute}:${second.padStart(2, '0')}`;
}

function extractDateFromFilename(fileName) {
  if (!fileName || typeof fileName !== 'string') return null;

  // Underscores delimit dates, but digits inside account IDs are not dates.
  const patterns = [
    /(?<![A-Za-z0-9])(20\d{2})[-_](\d{1,2})[-_](\d{1,2})(?![A-Za-z0-9])/g,
    /(?<![A-Za-z0-9])(\d{1,2})[-_](\d{1,2})[-_](20\d{2})(?![A-Za-z0-9])/g,
    /(?<![A-Za-z0-9])(20\d{2})(\d{2})(\d{2})(?![A-Za-z0-9])/g
  ];

  for (let index = 0; index < patterns.length; index++) {
    for (const [, first, second, third] of fileName.matchAll(patterns[index])) {
      const candidate = index === 1
        ? formatValidatedDate(third, first, second)
        : formatValidatedDate(first, second, third);
      if (candidate) return candidate;
    }
  }

  return null;
}

function parseDateTime(dateTimeStr, options = {}) {
  if (!dateTimeStr || dateTimeStr.toString().trim() === '') return null;

  // Remove leading and trailing quotes/apostrophes (including Unicode curly quotes), then trim
  const cleanDateTimeStr = dateTimeStr.toString().replace(/^[\x27\x22\u2018\u2019\u201C\u201D]|[\x27\x22\u2018\u2019\u201C\u201D]$/g, '').trim();
  const normalizedDateTimeStr = separateGluedDateTime(cleanDateTimeStr).replace(
    /^([A-Za-z]+ \d{1,2}, \d{4})(\d{1,2}:\d{2}(?::\d{2})?\s*[AP]M)$/i,
    '$1 $2'
  );
  const { body: dateTimeBody, offset: trailingTimezoneOffset } = extractTimezoneSuffix(normalizedDateTimeStr);

  const normalizeTimezoneOffset = (offset) => {
    if (!offset || offset === 'Z') return 'Z';
    return /^[+-]\d{4}$/.test(offset)
      ? `${offset.slice(0, 3)}:${offset.slice(3)}`
      : offset;
  };
  const withTrailingTimezone = (value) => {
    if (!value || !trailingTimezoneOffset) return value;
    return `${value}${normalizeTimezoneOffset(trailingTimezoneOffset)}`;
  };

  try {
    const epochDateTime = parseEpochTimestamp(dateTimeBody);
    if (epochDateTime) return epochDateTime.toISOString().replace('.000Z', 'Z');

    const excelDateTime = parseExcelSerial(dateTimeBody);
    if (excelDateTime) return excelDateTime.toISOString().slice(0, 19);

    // Reject impossible dates before specialized timestamp paths or JS Date
    // can silently roll them forward (e.g. February 30 becomes March 2).
    if (parseSeparatedNumericDate(dateTimeBody, options) === null) return null;
    const shortDate = dateTimeBody.match(/^(\d{1,2}([/-])\d{1,2}\2\d{2})(?=$|[\sT;])/);
    if (shortDate && !parseDate(shortDate[1], options)) return null;

    // Preserve ISO timestamps that already include timezone information.
    const isoWithTimezoneMatch = dateTimeBody.match(
      /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i
    );
    if (isoWithTimezoneMatch) {
      const [, datePart, hour, minute, second = '00', offset] = isoWithTimezoneMatch;
      return `${datePart}T${hour}:${minute}:${second}${normalizeTimezoneOffset(offset.toUpperCase())}`;
    }

    // Shared parser for separated numeric dates and month-name dates. Broker
    // exports vary widely in separators, component order, AM/PM usage, and
    // timezone suffixes, so normalize those dimensions before broker logic.
    const separatedDateTimeMatch = dateTimeBody.match(
      /^(.+?)[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?$/i
    );
    if (separatedDateTimeMatch) {
      const [, datePart, rawHour, minute, second = '00', ampm] = separatedDateTimeMatch;
      const parsedDate = parseDate(datePart, options);
      let hour = Number(rawHour);
      const minuteNumber = Number(minute);
      const secondNumber = Number(second);

      if (ampm) {
        if (hour < 1 || hour > 12) return null;
        if (ampm.toUpperCase() === 'PM' && hour !== 12) hour += 12;
        if (ampm.toUpperCase() === 'AM' && hour === 12) hour = 0;
      }

      if (parsedDate) {
        if (hour < 0 || hour > 23 || minuteNumber > 59 || secondNumber > 59) return null;
        return withTrailingTimezone(
          `${parsedDate}T${String(hour).padStart(2, '0')}:${minute}:${String(second).padStart(2, '0')}`
        );
      }
    }

    // Check for MM/DD/YYYY HH:MM:SS +TZ format (ProjectX with timezone)
    const mmddyyyyTimeWithTzMatch = dateTimeBody.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s+([+-]\d{2}:?\d{2})$/);
    if (mmddyyyyTimeWithTzMatch) {
      const [, month, day, year, hour, minute, second, offset] = mmddyyyyTimeWithTzMatch;
      const monthPadded = month.padStart(2, '0');
      const dayPadded = day.padStart(2, '0');
      const hourPadded = hour.padStart(2, '0');
      return `${year}-${monthPadded}-${dayPadded}T${hourPadded}:${minute}:${second}${normalizeTimezoneOffset(offset)}`;
    }

    // Check for slash-separated YYYY datetime. Prefer MM/DD/YYYY for
    // ambiguous US-style dates, but accept DD/MM/YYYY when the first component
    // cannot be a month. Fractional seconds are ignored.
    const mmddyyyyTimeMatch = dateTimeBody.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
    if (mmddyyyyTimeMatch) {
      const [, first, secondDatePart, year, hour, minute, second] = mmddyyyyTimeMatch;
      const firstNum = parseInt(first);
      const secondNum = parseInt(secondDatePart);
      const month = firstNum > 12 ? secondDatePart : first;
      const day = firstNum > 12 ? first : secondDatePart;
      const monthPadded = month.padStart(2, '0');
      const dayPadded = day.padStart(2, '0');
      const hourPadded = hour.padStart(2, '0');
      return withTrailingTimezone(`${year}-${monthPadded}-${dayPadded}T${hourPadded}:${minute}:${second}`);
    }

    // Check for MM/DD/YYYY HH:MM format (without seconds)
    const mmddyyyyTimeNoSecMatch = dateTimeBody.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})$/);
    if (mmddyyyyTimeNoSecMatch) {
      const [, month, day, year, hour, minute] = mmddyyyyTimeNoSecMatch;
      const monthPadded = month.padStart(2, '0');
      const dayPadded = day.padStart(2, '0');
      const hourPadded = hour.padStart(2, '0');
      return withTrailingTimezone(`${year}-${monthPadded}-${dayPadded}T${hourPadded}:${minute}:00`);
    }

    const ddmmyyyyTimeMatch = dateTimeBody.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
    if (ddmmyyyyTimeMatch) {
      const [, day, month, year, hour, minute, second] = ddmmyyyyTimeMatch;
      const dayNum = parseInt(day, 10);
      const monthNum = parseInt(month, 10);
      const yearNum = parseInt(year, 10);

      if (monthNum < 1 || monthNum > 12) return null;
      if (dayNum < 1 || dayNum > 31) return null;
      if (yearNum < 1900 || yearNum > 2100) return null;

      const date = new Date(yearNum, monthNum - 1, dayNum);
      if (date.getFullYear() !== yearNum || date.getMonth() !== monthNum - 1 || date.getDate() !== dayNum) {
        return null;
      }

      return withTrailingTimezone(
        `${year}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}T${hour.padStart(2, '0')}:${minute}:${second}`
      );
    }

    // Check for IBKR Flex Query format: YYYYMMDD;HHMMSS (used in IBKR Japan and other regional exports)
    const ibkrFlexDateTimeMatch = dateTimeBody.match(/^(\d{4})(\d{2})(\d{2});(\d{2})(\d{2})(\d{2})$/);
    if (ibkrFlexDateTimeMatch) {
      const [, year, month, day, hour, minute, second] = ibkrFlexDateTimeMatch;
      const flexDate = formatValidatedDate(year, month, day);
      if (!flexDate) return null;

      return withTrailingTimezone(`${flexDate}T${hour}:${minute}:${second}`);
    }

    // Check for MM/DD/YY;HHMMSS format (IBKR Flex Query with slash-separated dates)
    const mmddyyFlexMatch = dateTimeBody.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2});(\d{2})(\d{2})(\d{2})$/);
    if (mmddyyFlexMatch) {
      const [, , , , hour, minute, second] = mmddyyFlexMatch;
      const flexDate = parseDate(dateTimeBody.slice(0, dateTimeBody.indexOf(';')), options);
      if (!flexDate) return null;

      return withTrailingTimezone(`${flexDate}T${hour}:${minute}:${second}`);
    }

    // Check for IBKR format "XX-XX-YY H:MM" or "XX-XX-YY HH:MM" (could be MM-DD-YY or DD-MM-YY)
    const ibkrDateTimeMatch = dateTimeBody.match(/^(\d{1,2})-(\d{1,2})-(\d{2})\s+(\d{1,2}):(\d{2})$/);
    if (ibkrDateTimeMatch) {
      const [, first, second, shortYear, hour, minute] = ibkrDateTimeMatch;
      const year = 2000 + parseInt(shortYear); // Convert YY to YYYY
      const firstNum = parseInt(first);
      const secondNum = parseInt(second);

      // Determine if this is MM-DD-YY or DD-MM-YY format
      // If first > 12, it must be DD-MM-YY (day first)
      // If second > 12, it must be MM-DD-YY (month first)
      // If both <= 12, assume DD-MM-YY (IBKR Activity Statement format)
      let monthNum, dayNum;
      if (firstNum > 12) {
        dayNum = firstNum;
        monthNum = secondNum;
      } else if (secondNum > 12) {
        monthNum = firstNum;
        dayNum = secondNum;
      } else {
        // Ambiguous - default to DD-MM-YY
        dayNum = firstNum;
        monthNum = secondNum;
      }

      const ibkrDate = formatValidatedDate(year, monthNum, dayNum);
      if (!ibkrDate) return null;

      const hourPadded = hour.padStart(2, '0');
      return withTrailingTimezone(`${ibkrDate}T${hourPadded}:${minute}:00`);
    }

    // Check if the string is in format "YYYY-MM-DD HH:MM:SS" (local time without timezone)
    const localDateTimeMatch = dateTimeBody.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
    if (localDateTimeMatch) {
      const [, year, month, day, hour, minute, second] = localDateTimeMatch;
      // Return as-is without timezone conversion
      return withTrailingTimezone(`${year}-${month}-${day}T${hour}:${minute}:${second}`);
    }

    // Check if just a date is provided (no time component)
    const dateOnlyMatch = dateTimeBody.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dateOnlyMatch) {
      // Same day/month order and calendar check as parseDate, so the entry
      // time agrees with the trade date (25/03/2026 is not month 25).
      const parsedDateOnly = parseDate(dateTimeBody, options);
      // Default to 09:30 (market open) if no time provided
      return parsedDateOnly ? withTrailingTimezone(`${parsedDateOnly}T09:30:00`) : null;
    }

    // ISO date-only YYYY-MM-DD (CapTrader Transaction History exports a Date column without time)
    const isoDateOnlyMatch = dateTimeBody.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoDateOnlyMatch) {
      const [, year, month, day] = isoDateOnlyMatch;
      // Default to 09:30 (market open) when no time is provided
      return withTrailingTimezone(`${year}-${month}-${day}T09:30:00`);
    }

    if (!dateTimeBody.includes(':')) {
      const parsedDateOnly = parseDate(dateTimeBody, options);
      if (parsedDateOnly) return withTrailingTimezone(`${parsedDateOnly}T09:30:00`);
    }

    const monthNameDateTimeMatch = dateTimeBody.match(
      /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i
    );
    if (monthNameDateTimeMatch) {
      let [, monthName, day, year, hour, minute, second = '00', ampm] = monthNameDateTimeMatch;
      let hourNum = parseInt(hour, 10);
      if (ampm.toUpperCase() === 'PM' && hourNum !== 12) hourNum += 12;
      if (ampm.toUpperCase() === 'AM' && hourNum === 12) hourNum = 0;

      const date = new Date(`${monthName} ${day}, ${year}`);
      if (isNaN(date.getTime())) return null;

      const month = String(date.getMonth() + 1).padStart(2, '0');
      const normalizedDay = String(date.getDate()).padStart(2, '0');
      const normalizedHour = String(hourNum).padStart(2, '0');
      return withTrailingTimezone(`${year}-${month}-${normalizedDay}T${normalizedHour}:${minute}:${second}`);
    }

    // Otherwise, parse manually to avoid timezone issues
    // Try to extract date and time components without Date object conversion
    const spaceSplit = dateTimeBody.split(' ');
    if (spaceSplit.length >= 2) {
      const datePart = spaceSplit[0];
      const timePart = spaceSplit[1];

      // Parse date part
      let year, month, day;
      if (datePart.includes('/')) {
        const dateMatch = datePart.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (dateMatch) {
          const [, first, second, parsedYear] = dateMatch;
          const firstNum = parseInt(first);
          year = parsedYear;
          month = firstNum > 12 ? second : first;
          day = firstNum > 12 ? first : second;
        }
      } else if (datePart.includes('-')) {
        const dateMatch = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (dateMatch) {
          [, year, month, day] = dateMatch;
        }
      }

      // Parse time part
      const timeMatch = timePart.match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
      if (year && month && day && timeMatch) {
        const [, hour, minute, second = '00'] = timeMatch;
        const monthPadded = month.padStart(2, '0');
        const dayPadded = day.padStart(2, '0');
        const hourPadded = hour.padStart(2, '0');
        return withTrailingTimezone(`${year}-${monthPadded}-${dayPadded}T${hourPadded}:${minute}:${second}`);
      }
    }

    // Last resort: use Date parsing but extract components carefully
    const date = new Date(dateTimeBody);
    if (isNaN(date.getTime())) return null;

    // Additional validation for PostgreSQL 16
    const year = date.getFullYear();
    if (year < 1900 || year > 2100) return null;

    // Format as ISO string in local time to avoid timezone shifting
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return withTrailingTimezone(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}`);
  } catch (error) {
    console.warn(`Invalid datetime format: ${cleanDateTimeStr}`);
    return null;
  }
}

function hasExplicitTimezone(dateTimeStr) {
  return typeof dateTimeStr === 'string' &&
    (dateTimeStr.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(dateTimeStr));
}

function compareCanonicalDateTimes(left, right) {
  if (left === right) return 0;

  const leftHasTimezone = hasExplicitTimezone(left);
  const rightHasTimezone = hasExplicitTimezone(right);

  if (leftHasTimezone || rightHasTimezone) {
    const leftTime = new Date(left).getTime();
    const rightTime = new Date(right).getTime();

    if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
  }

  return left.localeCompare(right);
}

function getExecutionTimeBounds(executions = []) {
  const datetimes = executions
    .map((execution) => execution?.datetime)
    .filter((value) => typeof value === 'string' && value.trim() !== '');

  if (datetimes.length === 0) {
    return { entryTime: null, exitTime: null };
  }

  const sortedTimes = [...datetimes].sort(compareCanonicalDateTimes);
  return {
    entryTime: sortedTimes[0],
    exitTime: sortedTimes[sortedTimes.length - 1]
  };
}

function parseSide(sideStr) {
  if (!sideStr) return 'long';
  const normalized = sideStr.toString().trim().toLowerCase();
  if (
    normalized === 's' ||
    normalized === 'ss' ||
    normalized === 'sld' ||
    normalized === 'short' ||
    normalized === 'sell' ||
    normalized === 'sold' ||
    normalized === 'sto' ||
    normalized === 'stc' ||
    normalized.includes('short') ||
    normalized.includes('sell')
  ) return 'short';
  return 'long';
}

function parseQuantity(value) {
  return normalizePositionQuantity(parseNumeric(value));
}

function parseTradervueSide(sideStr) {
  const normalized = cleanString(sideStr).toUpperCase();
  if (normalized === 'S') return 'short';
  if (normalized === 'L') return 'long';
  return parseSide(sideStr);
}

function cleanString(str) {
  if (!str) return '';
  return str.toString().trim();
}

function parseTagList(tagValue) {
  const raw = cleanString(tagValue);
  if (!raw) return [];
  return raw
    .split(/[;,|]/)
    .map(tag => cleanString(tag))
    .filter(Boolean);
}

/**
 * Creates a case-insensitive proxy around a CSV record object.
 * Exact key matches are tried first (preserving existing behavior),
 * then a case-insensitive + trimmed fallback is used.
 * This handles CSVs where header casing differs from what parsers expect
 * (e.g. "symbol" vs "Symbol", "DATE" vs "Date").
 */
function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const lowerMap = new Map();
  for (const key of Object.keys(record)) {
    const normalized = key.toLowerCase().trim();
    // First key wins for a given normalized form, preserving original casing priority
    if (!lowerMap.has(normalized)) {
      lowerMap.set(normalized, key);
    }
  }
  return new Proxy(record, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        // Exact match first (fast path, preserves existing behavior)
        if (prop in target) return target[prop];
        // Case-insensitive fallback
        const originalKey = lowerMap.get(prop.toLowerCase().trim());
        if (originalKey) return target[originalKey];
      }
      return Reflect.get(target, prop, receiver);
    },
    // Support `prop in record` checks
    has(target, prop) {
      if (prop in target) return true;
      if (typeof prop === 'string') {
        return lowerMap.has(prop.toLowerCase().trim());
      }
      return false;
    },
    // Preserve Object.keys() behavior (returns original keys)
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      // For original keys, return real descriptor
      if (prop in target) return Object.getOwnPropertyDescriptor(target, prop);
      // For case-insensitive matches, synthesize a descriptor
      if (typeof prop === 'string') {
        const originalKey = lowerMap.get(prop.toLowerCase().trim());
        if (originalKey) {
          return { value: target[originalKey], writable: true, enumerable: true, configurable: true };
        }
      }
      return undefined;
    }
  });
}

const MONTH_NUMBERS = {
  JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
  JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12'
};

// Contracts written out in words: "AAPL 03/20/2026 200.00 C" (Schwab),
// "SPY 20 DEC 2026 $600 CALL" (Webull), "AAPL DEC 19, 2026 250.00 CALL",
// "AAPL_2026-03-20_C200", "AAPL 260320C200" (TradeStation), "PG251017C160" (no space, plain-dollar strike).
function parseSpelledOutOption(symbol) {
  const tail = String.raw`\s+\$?(\d[\d,]*(?:\.\d+)?)\s*(PUT|CALL|P|C)$`;
  const root = String.raw`^(\d?[A-Z][A-Z0-9./]{0,9})\s+`;
  let underlying, month, day, year, strike, type;
  let match = symbol.match(new RegExp(`${root}(\\d{1,2})/(\\d{1,2})/(\\d{4}|\\d{2})${tail}`));
  if (match) {
    [, underlying, month, day, year, strike, type] = match;
  } else if ((match = symbol.match(new RegExp(`${root}(\\d{1,2}) ([A-Z]{3}) (\\d{4})${tail}`)))) {
    [, underlying, day, month, year, strike, type] = match;
    month = MONTH_NUMBERS[month];
  } else if ((match = symbol.match(new RegExp(`${root}([A-Z]{3}) (\\d{1,2}),? (\\d{4})${tail}`)))) {
    [, underlying, month, day, year, strike, type] = match;
    month = MONTH_NUMBERS[month];
  } else if ((match = symbol.match(/^([A-Z][A-Z0-9./]{0,9})_(\d{4})-(\d{2})-(\d{2})_(C|P)(\d+(?:\.\d+)?)$/))) {
    [, underlying, year, month, day, type, strike] = match;
  } else if ((match = symbol.match(/^(\d?[A-Z][A-Z0-9./]{0,9}) (\d{2})(\d{2})(\d{2})(C|P)(\d{1,6}(?:\.\d+)?)$/) ||
    symbol.match(/^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})(C|P)(\d{1,6}(?:\.\d+)?)$/))) {
    [, underlying, year, month, day, type, strike] = match;
  }
  if (!match || !month) return null;

  const expirationDate = formatValidatedDate(year.length === 2 ? `20${year}` : year, month, day);
  if (!expirationDate) return null;
  return {
    instrumentType: 'option',
    underlyingSymbol: underlying,
    strikePrice: parseFloat(strike.replace(/,/g, '')),
    expirationDate,
    optionType: type.startsWith('P') ? 'put' : 'call',
    contractSize: 100
  };
}

// Option contract a symbol spells out, or null. Sizes are for 100 shares;
// parseInstrumentData corrects options on futures.
function parseOptionSymbol(symbol) {
  // Some exports mark options with a leading minus: "-EBAY240419P50".
  const normalizedSymbol = symbol.replace(/^-(?=[A-Z])/, '');

  // Compact options with space: "Cl 251024C00322500" -> "CL251024C00322500" for pattern matching
  const symbolNoSpaces = normalizedSymbol.replace(/\s+/g, '');

  // Readable IBKR options format: "DIA 10OCT25 466 PUT" (underlying + date + strike + type)
  const readableOptionMatch = normalizedSymbol.match(/^([A-Z]+)\s+(\d{1,2})([A-Z]{3})(\d{2})\s+(\d+(?:\.\d+)?)\s+(PUT|CALL|P|C)$/i);
  if (readableOptionMatch) {
    const [, underlying, day, monthStr, year, strike, type] = readableOptionMatch;

    // Convert month abbreviation to number
    const months = {
      'JAN': '01', 'FEB': '02', 'MAR': '03', 'APR': '04', 'MAY': '05', 'JUN': '06',
      'JUL': '07', 'AUG': '08', 'SEP': '09', 'OCT': '10', 'NOV': '11', 'DEC': '12'
    };
    const month = months[monthStr.toUpperCase()];
    const fullYear = 2000 + parseInt(year);

    return {
      instrumentType: 'option',
      underlyingSymbol: underlying,
      strikePrice: parseFloat(strike),
      expirationDate: `${fullYear}-${month}-${day.padStart(2, '0')}`,
      optionType: type.toUpperCase().startsWith('P') ? 'put' : 'call',
      contractSize: 100
    };
  }

  // Compact IBKR options format: "DIA10OCT25466PUT" (underlying + date + strike + type, no spaces)
  const compactReadableOptionMatch = symbolNoSpaces.match(/^([A-Z]+)(\d{1,2})([A-Z]{3})(\d{2})(\d+(?:\.\d+)?)(PUT|CALL)$/i);
  if (compactReadableOptionMatch) {
    const [, underlying, day, monthStr, year, strike, type] = compactReadableOptionMatch;

    // Convert month abbreviation to number
    const months = {
      'JAN': '01', 'FEB': '02', 'MAR': '03', 'APR': '04', 'MAY': '05', 'JUN': '06',
      'JUL': '07', 'AUG': '08', 'SEP': '09', 'OCT': '10', 'NOV': '11', 'DEC': '12'
    };
    const month = months[monthStr.toUpperCase()];
    const fullYear = 2000 + parseInt(year);

    return {
      instrumentType: 'option',
      underlyingSymbol: underlying,
      strikePrice: parseFloat(strike),
      expirationDate: `${fullYear}-${month}-${day.padStart(2, '0')}`,
      optionType: type.toLowerCase(),
      contractSize: 100
    };
  }

  // IBKR Options format: "SEDG  250801P00025000" or "AMD   251010C00240000" (underlying + spaces + YYMMDD + C/P + strike)
  // This format has the underlying padded with spaces, then date, call/put indicator, and strike*1000
  // Try with spaces first (original format), then without spaces (e.g., "Cl 251024C00322500" -> "Cl251024C00322500")
  const ibkrOptionMatch = normalizedSymbol.match(/^([A-Z]+)\s+(\d{6})([CP])(\d{8})$/) ||
                          symbolNoSpaces.match(/^([A-Z]+)(\d{6})([CP])(\d{8})$/);
  if (ibkrOptionMatch) {
    const [, underlying, expiry, type, strikeStr] = ibkrOptionMatch;
    const year = 2000 + parseInt(expiry.substr(0, 2));
    const month = parseInt(expiry.substr(2, 2));
    const day = parseInt(expiry.substr(4, 2));
    const strike = parseInt(strikeStr) / 1000;

    return {
      instrumentType: 'option',
      underlyingSymbol: underlying,
      strikePrice: strike,
      expirationDate: `${year}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`,
      optionType: type.toLowerCase() === 'c' ? 'call' : 'put',
      contractSize: 100
    };
  }

  return parseSpelledOutOption(normalizedSymbol);
}

/**
 * Parse options/futures instrument data from symbol.
 * Pass { is_future: true } when the broker itself calls the row a future or an
 * option on one, so a contract that shares its name with a listed stock is
 * still read.
 */
function parseInstrumentData(symbol, { is_future = false } = {}) {
  if (!symbol) {
    return { instrumentType: 'stock' };
  }

  // Normalize: uppercase and standardize spaces
  const normalizedSymbol = contractCode(symbol.toString().toUpperCase().replace(/\s+/g, ' ').trim());

  const option = parseOptionSymbol(normalizedSymbol);
  // The date digits must be a real day; "AAA 99JAN26 99 C" is no contract.
  if (option && formatValidatedDate(...option.expirationDate.split('-'))) {
    const multiplier = getFuturesOptionMultiplier(option.underlyingSymbol, {
      is_future, expiration_date: option.expirationDate
    });
    return multiplier ? { ...option, contractSize: multiplier } : option;
  }

  if (!is_future && !isPlausibleFuturesSymbol(normalizedSymbol)) {
    return { instrumentType: 'stock' };
  }

  // Futures format detection: "ESM4", "NQU24", "CLZ23", "NYMEX_MINI:QG1!", etc.
  // Base symbol may contain digits (e.g. M2K = Micro Russell 2000), so allow
  // alphanumerics after a required leading letter rather than letters only.
  const futuresPatterns = [
    /^([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{1,2})$/,  // Standard: ESM4, NQU24, CLZ23, M2KM6
    // TradingView futures: NYMEX_MINI:QG1!, CME:ESH2026. The lookahead requires the
    // contract part to contain a digit or end with "!" so plain exchange-prefixed
    // stock tickers (e.g. NASDAQ:HUBC, NASDAQ:LASE) are NOT misclassified as futures.
    /^((?:CME|CBOT|NYMEX|COMEX)(?:_MINI|_MICRO)?|EUREX|ICEUS|ICEEUR|SGX|OSE|TOCOM):(?=[A-Z0-9]*\d|[A-Z0-9]+!)([A-Z0-9]+)!?$/,
    /^\/([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{1,2})$/,   // Slash notation: /ESM24, tastytrade /MNQZ6
    /^F\.[A-Z]{2,}\.([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{1,2})$/  // AvaTrade: F.US.MESM26
  ];

  for (const pattern of futuresPatterns) {
    const match = normalizedSymbol.match(pattern);
    if (match) {
      let underlying, monthCode, year;

      if (pattern.source.includes(':')) {
        // TradingView format
        const [, , contractSymbol] = match;
        // A trailing "!" marks a continuous contract (MNQ1!, 6E1!). Its root may end
        // in a month-code letter (MNQ, ZN, YM) or hold digits (6E, M2K), so read it
        // before trying the dated-contract pattern.
        const isContinuous = normalizedSymbol.endsWith('!');
        const standardTvMatch = isContinuous ? null : contractSymbol.match(/^([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{1,4})$/);
        const continuousTvMatch = contractSymbol.match(isContinuous ? /^([A-Z0-9]*[A-Z])\d+$/ : /^([A-Z]+)\d+$/);

        if (standardTvMatch) {
          [, underlying, monthCode, year] = standardTvMatch;
          year = parseInt(year, 10);
          if (year < 10) {
            const currentYear = new Date().getFullYear();
            const currentDecade = Math.floor(currentYear / 10) * 10;
            year = currentDecade + year;
          } else if (year < 100) {
            year += 2000;
          }
        } else if (continuousTvMatch) {
          underlying = continuousTvMatch[1];
          monthCode = null;
          year = 9999;
        } else {
          const tvMatch = contractSymbol.match(/([A-Z]+)(\d+)/);
          if (tvMatch) {
            underlying = tvMatch[1];
            year = parseInt(tvMatch[2], 10);
            if (year < 100) year += 2000;
          }
        }
      } else {
        [, underlying, monthCode, year] = match;
        year = parseInt(year);
        if (year < 10) {
          // Single digit year: interpret as last digit of current decade (e.g., 5 = 2025, 9 = 2029, 0 = 2020)
          const currentYear = new Date().getFullYear();
          const currentDecade = Math.floor(currentYear / 10) * 10;
          year = currentDecade + year;
        } else if (year < 100) {
          // Two digit year: use standard logic (00-49 = 2000s, 50-99 = 1900s)
          year += year < 50 ? 2000 : 1900;
        }
      }

      // If the symbol matched a futures-shaped pattern but we couldn't extract a
      // product code (e.g. an exchange-prefixed stock ticker that slipped through),
      // do not claim it's a future. A future with a null underlying/month/year would
      // violate the check_futures_fields DB constraint and fail the whole import.
      if (!underlying) {
        continue;
      }

      const monthCodes = { F: '01', G: '02', H: '03', J: '04', K: '05', M: '06', N: '07', Q: '08', U: '09', V: '10', X: '11', Z: '12' };
      const month = monthCode ? monthCodes[monthCode] : (year === 9999 ? 'CONT' : null);

      return {
        instrumentType: 'future',
        underlyingAsset: underlying,
        contractMonth: month,
        contractYear: year || null,
        pointValue: getFuturesPointValue(underlying)
      };
    }
  }

  // NinjaTrader-style futures display names: underlying + space + month + year.
  // NinjaTrader 8 exports the instrument as e.g. "ES JUN26" (3-letter month
  // abbreviation) or "ES 06-26" (numeric month, dash, year), neither of which
  // matches the compact "ESM26" patterns above. Without this, "ES JUN26" falls
  // through to 'stock' and a 1-point move is valued at $1 instead of $50.
  // The underlying may contain digits (e.g. "M2K"), so allow a leading letter
  // then alphanumerics. These run after the option patterns above, which also
  // begin with "<letters> <space>" but always carry a strike + PUT/CALL.
  const ninjaMonthAbbr = {
    JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
    JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12'
  };
  const ninjaNamedMonth = normalizedSymbol.match(/^([A-Z0-9]{1,4})\s+([A-Z]{3})\s?(\d{2})$/);
  const ninjaNumericMonth = normalizedSymbol.match(/^([A-Z0-9]{1,4})\s+(0[1-9]|1[0-2])-(\d{2})$/);
  if (ninjaNamedMonth || ninjaNumericMonth) {
    const underlying = (ninjaNamedMonth || ninjaNumericMonth)[1];
    const month = ninjaNamedMonth
      ? ninjaMonthAbbr[ninjaNamedMonth[2]]
      : ninjaNumericMonth[2];
    const yearStr = (ninjaNamedMonth || ninjaNumericMonth)[3];
    // Only treat as a future if the month resolved to a valid code (guards
    // against random 3-letter words that aren't month abbreviations).
    if (month) {
      return {
        instrumentType: 'future',
        underlyingAsset: underlying,
        contractMonth: month,
        contractYear: 2000 + parseInt(yearStr, 10),
        pointValue: getFuturesPointValue(underlying)
      };
    }
  }

  return { instrumentType: 'stock' };
}

// The broker says this row is a listed security, so later instrument
// normalization must not promote its ticker to a future. Non-enumerable so it
// never reaches the database.
function markAsListedSecurity(trade) {
  return Object.defineProperty(trade, 'securityIdentifiedByBroker', { value: true, enumerable: false });
}

// getFuturesPointValue is now imported from futuresUtils

// PostgreSQL 16 compatible numeric parsing
function parseNumeric(value, defaultValue = 0) {
  if (value === null || value === undefined || value === '') return defaultValue;

  // Swedish, Norwegian, Finnish and other locales write negatives with
  // U+2212 MINUS SIGN ("−1 234,50"); read it as "-" before stripping symbols.
  let cleanValue = value.toString().trim().replace(/\u2212/g, '-');
  if (cleanValue === '') return defaultValue;

  // Strip currency symbols/codes, units and price prefixes (USD$3.20, €12,50,
  // 205,51 EUR, @11.56, 0.1 Lots, 12.5%) while keeping scientific notation.
  if (!/^[-+]?\d+(\.\d+)?e[-+]?\d+$/i.test(cleanValue)) {
    cleanValue = cleanValue
      .replace(/[^\d.,()\-+\s]/g, '')
      .replace(/(\d)[ \u00a0\u202f](?=\d{3}(?!\d))/g, '$1')
      .replace(/([-+(])\s+/g, '$1')
      .trim();
  }
  if (cleanValue === '') return defaultValue;

  const lastComma = cleanValue.lastIndexOf(',');
  const lastDot = cleanValue.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    // Both separators present: whichever comes last is the decimal mark
    // (1.496,29 vs 1,496.29).
    cleanValue = lastComma > lastDot
      ? cleanValue.replace(/\./g, '').replace(',', '.')
      : cleanValue.replace(/,/g, '');
  } else if (lastComma !== -1) {
    const unsigned = cleanValue.replace(/^[-+(]+/, '');
    const looksLikeThousands = /^[1-9]\d{0,2}(,\d{3})+\)?$/.test(unsigned);
    const singleComma = cleanValue.indexOf(',') === lastComma;
    // European decimal comma (NinjaTrader 7200,75, 0,1028) — US thousands
    // grouping like 1,234 keeps its existing meaning.
    cleanValue = !looksLikeThousands && singleComma
      ? cleanValue.replace(',', '.')
      : cleanValue.replace(/,/g, '');
  } else if ((cleanValue.match(/\./g) || []).length > 1) {
    // 1.234.567 — dots used as thousands separators
    cleanValue = cleanValue.replace(/\./g, '');
  }

  // Handle accounting-style negative: (123.45) -> -123.45
  const parenMatch = cleanValue.match(/^\((.+)\)$/);
  if (parenMatch) {
    cleanValue = '-' + parenMatch[1];
  }

  const parsed = parseFloat(cleanValue);
  if (isNaN(parsed) || !isFinite(parsed)) return defaultValue;

  // PostgreSQL 16 has stricter limits on numeric precision
  if (Math.abs(parsed) > 1e15) return defaultValue;

  return parsed;
}

function parseInteger(value, defaultValue = 0) {
  if (value === null || value === undefined || value === '') return defaultValue;

  const cleanValue = value.toString().trim().replace(/[,]/g, '');
  if (cleanValue === '') return defaultValue;

  const parsed = parseInt(cleanValue);
  if (isNaN(parsed) || !isFinite(parsed)) return defaultValue;

  // PostgreSQL 16 integer limits
  if (parsed < -2147483648 || parsed > 2147483647) return defaultValue;

  return Math.abs(parsed); // Ensure positive for quantities
}

function isValidTrade(trade) {
  return trade.symbol &&
         trade.tradeDate &&
         trade.entryTime &&
         trade.entryPrice > 0 &&
         trade.quantity > 0;
}

/**
 * Read a mapped commission or fee column as a positive cost. Files that write
 * costs as negative cash amounts are flipped as a whole, so a rebate in an
 * otherwise positive column (or the reverse) keeps reducing the cost.
 */
function createCostReader(records, column) {
  if (!column) return () => 0;
  const total = records.reduce((sum, record) => sum + parseNumeric(record[column]), 0);
  return record => (parseNumeric(record[column]) * (total < 0 ? -1 : 1)) || 0;
}

module.exports = {
  createCostReader,
  markAsListedSecurity,
  parseDate,
  parseTimeOnly,
  extractDateFromFilename,
  parseDateTime,
  hasExplicitTimezone,
  compareCanonicalDateTimes,
  getExecutionTimeBounds,
  parseSide,
  parseQuantity,
  normalizePositionQuantity,
  addQuantity,
  quantitiesMatch,
  parseTradervueSide,
  cleanString,
  parseTagList,
  normalizeRecord,
  parseInstrumentData,
  parseNumeric,
  parseInteger,
  isValidTrade
};
