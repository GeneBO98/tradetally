const { parseCSV, parseDate, parseDateTime } = require('../../src/utils/csvParser');

describe('date-only slash dates in parseDateTime', () => {
  test('reads a day-first date-only value the way parseDate does', () => {
    expect(parseDate('25/03/2026')).toBe('2026-03-25');
    expect(parseDateTime('25/03/2026')).toBe('2026-03-25T09:30:00');
  });

  test('honours an explicit day-first order without a time', () => {
    expect(parseDateTime('05/03/2026', { date_order: 'day_first' })).toBe('2026-03-05T09:30:00');
    expect(parseDateTime('05/03/2026')).toBe('2026-05-03T09:30:00');
  });

  test('rejects impossible date-only values', () => {
    expect(parseDateTime('13/13/2026')).toBeNull();
    expect(parseDateTime('02/30/2026')).toBeNull();
  });

  test('keeps generic Open Date/Close Date entry and exit times on the trade date', async () => {
    const csv = [
      'Symbol,Side,Quantity,Open Price,Close Price,Open Date,Close Date,PnL',
      'AAPL,Buy,10,100,105,05/03/2026,06/03/2026,50',
      'MSFT,Buy,5,200,210,24/03/2026,25/03/2026,50'
    ].join('\n');

    const result = await parseCSV(Buffer.from(csv), 'generic', {
      tradeGroupingSettings: { enabled: false }
    });

    expect(result.trades).toHaveLength(2);
    expect(result.trades[0]).toEqual(expect.objectContaining({
      symbol: 'AAPL',
      tradeDate: '2026-03-05',
      entryTime: '2026-03-05T09:30:00',
      exitTime: '2026-03-06T09:30:00'
    }));
    expect(result.trades[1]).toEqual(expect.objectContaining({
      symbol: 'MSFT',
      tradeDate: '2026-03-24',
      entryTime: '2026-03-24T09:30:00',
      exitTime: '2026-03-25T09:30:00'
    }));
  });
});
