jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({}));

const service = require('../../src/services/newsCorrelationService');

// trade_count / profitable_trades per sentiment and side.
const rows = ({ withTrades, withWins, againstTrades, againstWins }) => [
  { news_sentiment: 'positive', side: 'long', trade_count: withTrades, profitable_trades: withWins, win_rate: 0, avg_pnl: 0 },
  { news_sentiment: 'positive', side: 'short', trade_count: againstTrades, profitable_trades: againstWins, win_rate: 0, avg_pnl: 0 }
];
const alignment = insights => insights.find(i => i.type === 'alignment').description;

describe('news correlation with vs against', () => {
  it('does not name a winner from a handful of trades', () => {
    const text = alignment(service.generateInsights(rows({ withTrades: 6, withWins: 4, againstTrades: 6, againstWins: 2 }), []));
    expect(text).toContain('No clear difference either way yet.');
    expect(text).not.toMatch(/You do better/);
  });

  it('says which side has won more often when the gap clears the bar', () => {
    const text = alignment(service.generateInsights(rows({ withTrades: 80, withWins: 56, againstTrades: 80, againstWins: 24 }), []));
    expect(text).toContain('Trading with the news has won more often so far.');
    expect(text).not.toContain('could be chance');
  });
});
