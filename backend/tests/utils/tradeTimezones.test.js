jest.mock('../../src/config/database', () => ({}));

const { dateInTimezone } = require('../../src/services/pnlEngine');
const { getExecutionDateString, tradeExitEvents } = require('../../src/utils/executionPnlByDate');
const { getDateInTimezone, localToUTC } = require('../../src/utils/timezone');

afterEach(() => jest.restoreAllMocks());

test('trade dates and CSV conversions reuse formatters across daylight saving changes', () => {
  const formats = jest.spyOn(Intl, 'DateTimeFormat');
  const zone = 'America/New_York';
  for (const [month, hour, day] of [['01', '14', '14'], ['07', '13', '15']]) {
    const timestamp = `2026-${month}-15T04:30:00Z`;
    expect(dateInTimezone(timestamp, zone)).toBe(`2026-${month}-${day}`);
    expect(getDateInTimezone(timestamp, zone, false)).toBe(`2026-${month}-${day}`);
    expect(localToUTC(`2026-${month}-15T09:30:00`, zone)).toBe(`2026-${month}-15T${hour}:30:00Z`);
  }
  expect(formats).toHaveBeenCalledTimes(2);
  expect(dateInTimezone('2026-01-15T04:30:00Z', 'Asia/Tokyo')).toBe('2026-01-15');
});

test('legacy dates skip invalid candidates, preserve date-only values and pad short years', () => {
  expect(getExecutionDateString('America/Chicago', null, 'bad', '2026-01-01')).toBe('2026-01-01');
  expect(getExecutionDateString('UTC', '0024-03-12T14:00:00Z')).toBe('0024-03-12');
  expect(getExecutionDateString('Invalid/Zone', '2026-01-01T03:00:00Z')).toBe('2026-01-01');
});

test('stamped exits need no date formatting for their opening fills', () => {
  const formats = jest.spyOn(Intl, 'DateTimeFormat');
  const executions = [
    { action: 'buy', quantity: 1, price: 10, datetime: '2026-05-01T14:00:00Z' },
    { action: 'sell', quantity: 1, price: 10, realized_pnl: 0, gross_realized_pnl: 0, exit_date: '2026-05-02' }
  ];
  expect(tradeExitEvents({ executions }, 'Europe/Berlin')).toEqual([
    { date: '2026-05-02', pnl: 0, gross_pnl: 0 }
  ]);
  expect(formats).not.toHaveBeenCalled();
});
