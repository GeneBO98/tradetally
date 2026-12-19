const { parseTimeOnly } = require('../../src/utils/csv/shared');
const { parseCSV } = require('../../src/utils/csvParser');

describe('time-only cells with AM/PM', () => {
  test.each([
    ['1:45:30 PM', '13:45:30'],
    ['1:45:30.123 PM', '13:45:30'],
    ['12:05:00,500 a.m. EST', '00:05:00'],
    ['3:10 pm', '15:10:00'],
    ['12:05 AM', '00:05:00'],
    ['12:10 PM', '12:10:00'],
    ['9:30:00 AM', '09:30:00'],
    ['11:59:59 P.M.', '23:59:59']
  ])('parseTimeOnly(%p) -> %p', (input, expected) => {
    expect(parseTimeOnly(input)).toBe(expected);
  });

  test('keeps 24-hour times and timezone annotations unchanged', () => {
    expect(parseTimeOnly('13:05')).toBe('13:05:00');
    expect(parseTimeOnly('04:47:39,GMT-04')).toBe('04:47:39');
    expect(parseTimeOnly('09:30:00 EST')).toBe('09:30:00');
  });

  test('rejects an hour that cannot be a 12-hour clock value', () => {
    expect(parseTimeOnly('13:05 PM')).toBeNull();
    expect(parseTimeOnly('0:15 AM')).toBeNull();
  });

  test.each(['13:30 PM', "'13:30 PM'"])('generic import skips invalid time %s even with a date', async (time) => {
    const csv = 'Symbol,Date,Time,Side,Quantity,Price\nAAPL,2024-03-15,' + time + ',Buy,10,170.00';
    const result = await parseCSV(Buffer.from(csv), 'generic', {});
    expect(result.trades).toHaveLength(0);
    expect(result.diagnostics.invalidRows).toBe(1);
    expect(result.diagnostics.skippedReasons[0].reason).toContain('entry time');
  });

  test('generic import with separate Date and Time columns keeps afternoon fills in the afternoon', async () => {
    const csv = [
      'Symbol,Date,Time,Side,Quantity,Price',
      'AAPL,2024-03-15,1:45:30 PM,Buy,10,170.00',
      'AAPL,2024-03-15,3:10:00 PM,Sell,10,171.00'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {});
    const trades = result.trades || result;

    expect(trades).toHaveLength(1);
    expect(trades[0].entryTime).toBe('2024-03-15T13:45:30');
    expect(trades[0].exitTime).toBe('2024-03-15T15:10:00');
  });
});
