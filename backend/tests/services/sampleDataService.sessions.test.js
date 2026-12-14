jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/models/Trade', () => ({ create: jest.fn() }));
jest.mock('../../src/models/Diary', () => ({ create: jest.fn() }));
jest.mock('../../src/models/Account', () => ({ create: jest.fn() }));

const samples = require('../../src/services/sampleDataService');
const Trade = require('../../src/models/Trade');
const Diary = require('../../src/models/Diary');

test.each([['2026-01-12', '15:15'], ['2026-07-13', '14:15']])(
  'sample sessions respect New York daylight time on %s', async (date, utc) => {
    jest.clearAllMocks();
    jest.spyOn(samples, 'getTradingDays').mockReturnValue(Array(10).fill(new Date(date)));
    Trade.create.mockImplementation(async (_, trade) => ({ id: trade.symbol }));
    await samples.createForUser('test');
    expect(Trade.create.mock.calls[0][1].entryTime).toBe(date + 'T' + utc + ':00Z');
    const journal = Diary.create.mock.calls[0][1];
    expect(journal.linkedTrades).toContain('AAPL');
    expect(journal.keyLevels).toContain('AAPL entry $217.50');
  }
);
