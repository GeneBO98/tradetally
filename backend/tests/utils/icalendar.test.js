const {
  escapeText,
  foldLine,
  unfold,
  formatUtcDateTime,
  formatDate,
  addDays,
  buildCalendar
} = require('../../src/utils/icalendar');

function physicalLines(text) {
  expect(text.endsWith('\r\n')).toBe(true);
  return text.slice(0, -2).split('\r\n');
}

describe('icalendar escapeText', () => {
  test('escapes backslash, semicolon, comma and newlines', () => {
    expect(escapeText('a\\b;c,d\ne\r\nf\rg')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ng');
  });

  test('escapes backslash first so added escapes are not doubled', () => {
    expect(escapeText('\\;')).toBe('\\\\\\;');
    expect(escapeText('\\n')).toBe('\\\\n');
  });

  test('leaves colons and quotes alone and drops control characters', () => {
    expect(escapeText('Q4: "beat"\u0007\u0000')).toBe('Q4: "beat"');
    expect(escapeText('tab\there')).toBe('tab\there');
  });

  test('handles null and numbers', () => {
    expect(escapeText(null)).toBe('');
    expect(escapeText(42)).toBe('42');
  });
});

describe('icalendar foldLine', () => {
  test('does not fold lines of exactly 75 octets', () => {
    const line = 'X'.repeat(75);
    expect(foldLine(line)).toBe(line);
  });

  test('folds ASCII at 75 octets and continuation lines at 74 + leading space', () => {
    const line = 'A'.repeat(200);
    const folded = foldLine(line);
    const parts = folded.split('\r\n');
    expect(parts[0]).toHaveLength(75);
    for (const part of parts.slice(1)) {
      expect(part.startsWith(' ')).toBe(true);
      expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(75);
    }
    expect(unfold(folded)).toBe(line);
  });

  test.each([
    ['2-byte characters', 'é'],
    ['3-byte characters', '€'],
    ['4-byte emoji (surrogate pairs)', '📈'],
    ['mixed widths', 'aé€📈']
  ])('never splits %s and every physical line stays within 75 octets', (_label, unit) => {
    for (let prefix = 0; prefix < 8; prefix += 1) {
      const line = `DESCRIPTION:${'x'.repeat(prefix)}${unit.repeat(60)}`;
      const folded = foldLine(line);
      const parts = folded.split('\r\n');
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(75);
        // A lone surrogate would mean a code point was split.
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(part)).toBe(false);
        // Round-trip through a UTF-8 buffer is lossless only for whole code points.
        expect(Buffer.from(part, 'utf8').toString('utf8')).toBe(part);
      }
      expect(unfold(folded)).toBe(line);
    }
  });

  test('a line of 4-byte characters fills the first line to at most 75 octets', () => {
    const folded = foldLine('📈'.repeat(40)); // 160 octets
    const [first, second] = folded.split('\r\n');
    expect(Buffer.byteLength(first, 'utf8')).toBe(72); // 18 emoji; a 19th would be 76
    expect(Buffer.byteLength(second, 'utf8')).toBe(73); // space + 18 emoji
  });
});

describe('icalendar dates', () => {
  test('formats UTC date-times with a Z suffix', () => {
    expect(formatUtcDateTime(new Date('2026-12-01T14:05:09.999Z'))).toBe('20261201T140509Z');
    expect(formatUtcDateTime('2027-01-02T03:04:05Z')).toBe('20270102T030405Z');
  });

  test('formats DATE values and rejects invalid dates', () => {
    expect(formatDate('2026-02-28')).toBe('20260228');
    expect(() => formatDate('2026-02-30')).toThrow();
    expect(() => formatDate('20260228')).toThrow();
    expect(() => formatUtcDateTime('not a date')).toThrow();
  });

  test('addDays rolls over months, years and leap days', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2026-12-01', 60)).toBe('2027-01-30');
  });
});

describe('icalendar buildCalendar', () => {
  const now = new Date('2026-12-01T12:00:00Z');

  test('emits calendar headers, CRLF line endings and a trailing CRLF', () => {
    const ics = buildCalendar({ name: 'TradeTally', description: 'Earnings, reviews', events: [], now });
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const lines = physicalLines(ics);
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(lines).toContain('VERSION:2.0');
    expect(lines).toContain('PRODID:-//TradeTally//Calendar Feed//EN');
    expect(lines).toContain('X-WR-CALNAME:TradeTally');
    expect(lines).toContain('X-WR-CALDESC:Earnings\\, reviews');
    expect(lines).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT6H');
    expect(lines).toContain('X-PUBLISHED-TTL:PT6H');
    expect(lines[lines.length - 1]).toBe('END:VCALENDAR');
    expect(ics).not.toContain('VTIMEZONE');
  });

  test('all-day events end on the exclusive next day, across a year boundary', () => {
    const ics = buildCalendar({
      name: 'TradeTally',
      now,
      events: [{ uid: 'earnings-aapl-1@x', summary: 'AAPL earnings', allDay: { date: '2026-12-31' } }]
    });
    const lines = physicalLines(ics);
    expect(lines).toContain('DTSTART;VALUE=DATE:20261231');
    expect(lines).toContain('DTEND;VALUE=DATE:20270101');
    expect(lines).toContain('DTSTAMP:20261201T120000Z');
    expect(lines).toContain('UID:earnings-aapl-1@x');
    expect(lines).toContain('TRANSP:TRANSPARENT');
  });

  test('timed events are emitted in UTC', () => {
    const ics = buildCalendar({
      name: 'TradeTally',
      now,
      events: [{
        uid: 'review@x',
        summary: 'Weekly review',
        start: new Date('2026-12-06T22:00:00Z'),
        end: new Date('2026-12-06T22:30:00Z'),
        transparent: false
      }]
    });
    const lines = physicalLines(ics);
    expect(lines).toContain('DTSTART:20261206T220000Z');
    expect(lines).toContain('DTEND:20261206T223000Z');
    expect(lines).toContain('TRANSP:OPAQUE');
  });

  test('escapes text properties, keeps URL raw and folds long multibyte descriptions', () => {
    const description = `Line one; with, punctuation\nLine two \\ ${'Ünïcödé 📈 '.repeat(20)}`;
    const ics = buildCalendar({
      name: 'Trade;Tally',
      now,
      events: [{
        uid: 'e@x',
        summary: 'BRK.B earnings, Q4',
        description,
        url: 'https://app.example.com/trades?symbol=BRK.B&symbolExact=true',
        categories: ['Earnings', 'A,B'],
        allDay: { date: '2026-12-10' }
      }]
    });

    for (const line of physicalLines(ics)) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    }
    const logical = unfold(ics).split('\r\n');
    expect(logical).toContain('X-WR-CALNAME:Trade\\;Tally');
    expect(logical).toContain('SUMMARY:BRK.B earnings\\, Q4');
    expect(logical).toContain('URL:https://app.example.com/trades?symbol=BRK.B&symbolExact=true');
    expect(logical).toContain('CATEGORIES:Earnings,A\\,B');
    const descLine = logical.find(l => l.startsWith('DESCRIPTION:'));
    expect(descLine).toBe(`DESCRIPTION:${escapeText(description)}`);
  });

  test('requires a uid and a complete time range', () => {
    expect(() => buildCalendar({ name: 'x', now, events: [{ summary: 'no uid', allDay: { date: '2026-12-01' } }] })).toThrow();
    expect(() => buildCalendar({ name: 'x', now, events: [{ uid: 'u', summary: 'no end', start: now }] })).toThrow();
  });
});
