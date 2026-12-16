let mockNow = 0;
let mockDecodeCost = 0;
let mockMatchCost = 0;
let mockDecoded = 0;
let mockMatched = 0;

jest.mock('../../src/utils/csv/shared', () => {
  const actual = jest.requireActual('../../src/utils/csv/shared');
  return {
    ...actual,
    parseDateTime: (...args) => {
      mockDecoded++;
      mockNow += mockDecodeCost;
      return actual.parseDateTime(...args);
    }
  };
});

jest.mock('../../src/utils/csv/dedup', () => ({
  isExecutionDuplicateMultiKey: () => {
    mockMatched++;
    mockNow += mockMatchCost;
    return false;
  },
  isReversalSplitDuplicate: () => false
}));

const { parseThinkorswimTransactions } = require('../../src/utils/csv/parsers/thinkorswim');

const records = Array.from({ length: 8 }, (_, index) => ({
  TYPE: 'TRD', DATE: '12/01/2026', TIME: `10:00:0${index}`,
  DESCRIPTION: index % 2 ? 'SOLD -1 AAPL @101' : 'BOT +1 AAPL @100',
  'REF #': String(index + 1)
}));

describe('Thinkorswim import responsiveness', () => {
  beforeEach(() => {
    mockNow = 0;
    mockDecodeCost = 0;
    mockMatchCost = 0;
    mockDecoded = 0;
    mockMatched = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
  });

  afterEach(() => jest.restoreAllMocks());

  test.each(['decoding', 'matching'])('lets API work run while %s a large import', async (phase) => {
    // Advance a synthetic clock to exercise time slicing without depending
    // on machine speed. The callback represents another ready API request.
    mockDecodeCost = phase === 'decoding' ? 20 : 0;
    mockMatchCost = phase === 'matching' ? 20 : 0;
    let progressAtHeartbeat;
    const heartbeat = new Promise(resolve => setImmediate(() => {
      progressAtHeartbeat = phase === 'decoding' ? mockDecoded : mockMatched;
      resolve();
    }));

    const trades = await parseThinkorswimTransactions(records);
    await heartbeat;

    expect(progressAtHeartbeat).toBeGreaterThan(0);
    expect(progressAtHeartbeat).toBeLessThan(records.length);
    expect(trades).toHaveLength(4);
    expect(trades.map(trade => trade.pnl)).toEqual([1, 1, 1, 1]);
  });
});
