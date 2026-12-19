import { describe, expect, it } from 'vitest'
import {
  addDays, addMonths, formatIsoDate, formatTime, inRange, localeDayFirst, localeUses24h, parseDateText,
  parseTimeText, todayIso
} from './dateInput'

describe('parseDateText', () => {
  it.each([
    ['2026-12-18', '2026-12-18'],
    ['2026-1-5', '2026-01-05'],
    ['12/18/2026', '2026-12-18'],
    ['1/5/2026', '2026-01-05'],
    ['Dec 18, 2026', '2026-12-18'],
    ['December 18 2026', '2026-12-18'],
    ['18 Dec 2026', '2026-12-18'],
    ['dec 8th, 2026', '2026-12-08'],
    ['', '']
  ])('reads %j', (text, iso) => {
    expect(parseDateText(text)).toBe(iso)
  })

  it.each(['2026-02-30', '13/01/2026', 'Smarch 3, 2026', 'tomorrow', '2026-12'])('rejects %j', text => {
    expect(parseDateText(text)).toBeNull()
  })
})

describe('date arithmetic', () => {
  it('formats like the app formats trade dates', () => {
    expect(formatIsoDate('2026-12-08')).toBe('Dec 08, 2026')
    expect(formatIsoDate('nonsense')).toBe('')
  })

  it('moves by days and months without timezone drift', () => {
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2026-01-15', -13)).toBe('2024-12-15')
  })

  it('treats an empty bound as no bound', () => {
    expect(inRange('2026-12-18', '', '')).toBe(true)
    expect(inRange('2026-12-18', '2026-12-19', '')).toBe(false)
    expect(inRange('2026-12-18', '', '2026-12-17')).toBe(false)
  })

  it('reads today from local parts', () => {
    expect(todayIso(new Date(2026, 11, 18, 23, 30))).toBe('2026-12-18')
  })
})

describe('times', () => {
  it.each([
    ['21:30', '21:30'], ['9:30 pm', '21:30'], ['9:30PM', '21:30'], ['9pm', '21:00'],
    ['12am', '00:00'], ['12:15 pm', '12:15'], ['930', '09:30'], ['0930', '09:30'], ['7', '07:00'], ['', '']
  ])('reads %j', (text, time) => {
    expect(parseTimeText(text)).toBe(time)
  })

  it.each(['25:00', '9:75', '13pm', 'noonish', '12345'])('rejects %j', text => {
    expect(parseTimeText(text)).toBeNull()
  })

  it('formats in 12-hour time', () => {
    expect(formatTime('00:05')).toBe('12:05 AM')
    expect(formatTime('13:30')).toBe('1:30 PM')
  })
})

describe('locale order', () => {
  it('reads numeric dates month-first or day-first as the locale writes them', () => {
    expect(localeDayFirst('en-US')).toBe(false)
    expect(localeDayFirst('en-GB')).toBe(true)
    expect(localeDayFirst('de-DE')).toBe(true)
    expect(parseDateText('3/4/2026')).toBe('2026-03-04')
    expect(parseDateText('3/4/2026', { dayFirst: true })).toBe('2026-04-03')
    expect(parseDateText('25/12/2026', { dayFirst: true })).toBe('2026-12-25')
    expect(parseDateText('25/12/2026')).toBeNull()
    // Unambiguous forms read the same either way.
    expect(parseDateText('2026-03-04', { dayFirst: true })).toBe('2026-03-04')
    expect(parseDateText('Mar 4 2026', { dayFirst: true })).toBe('2026-03-04')
  })

  it('shows 24-hour times where the locale uses them', () => {
    expect(localeUses24h('en-US')).toBe(false)
    expect(localeUses24h('en-GB')).toBe(true)
    expect(formatTime('21:05', { hour12: false })).toBe('21:05')
    expect(formatTime('21:05')).toBe('9:05 PM')
  })
})
