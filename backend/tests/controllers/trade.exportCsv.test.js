jest.mock('../../src/services/tradeQueries', () => ({ findByUser: jest.fn() }));
jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/utils/imageProcessor', () => ({}));

const { parse } = require('csv-parse/sync');
const TradeQueries = require('../../src/services/tradeQueries');
const controller = require('../../src/controllers/trade.controller');

test('trade export keeps gains and losses numeric while escaping notes', async () => {
  TradeQueries.findByUser.mockResolvedValue([
    { symbol: 'AMD', pnl: '-125.50000000', notes: '-1+2' },
    { symbol: 'AAPL', pnl: 200 },
    { symbol: 'MSFT', pnl: -0.25 }
  ]);
  const res = { setHeader: jest.fn(), send: jest.fn() };
  await controller.exportTradesToCSV({ user: { id: 'test' }, query: {} }, res, error => { throw error; });

  const rows = parse(res.send.mock.calls[0][0], { columns: true });
  expect(rows.map(row => row['P&L'])).toEqual(['-125.50000000', '200', '-0.25']);
  expect(rows.reduce((sum, row) => sum + Number(row['P&L']), 0)).toBe(74.25);
  expect(rows[0].Notes).toBe("'-1+2");
});
