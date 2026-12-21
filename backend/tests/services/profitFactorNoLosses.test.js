// Winning trades and no losing ones: profit factor has nothing to divide by.
// Analytics sends 999.99 for it, which must not reach text as a measured value.
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));

const AITraderContext = require('../../src/services/aiTraderContext');
const AIChatContext = require('../../src/services/aiChatContext');
const AISessionService = require('../../src/services/aiSessionService');
const EdgeReportService = require('../../src/services/edgeReportService');
const TradeQueries = require('../../src/services/tradeQueries');
const gemini = require('../../src/utils/gemini');
const commands = require('../../src/services/chatBots/commands');

const currency = { format: value => `$${value}`, fromUsd: value => value };
const week = profit_factor => ({ total_trades: 3, winning_trades: 3, losing_trades: 0, win_rate: 100, total_pnl: 60, profit_factor });

const geminiPrompt = profit_factor => gemini.buildAnalysisPrompt({ profit_factor }, []);

async function pnlText(profitFactor) {
  jest.spyOn(TradeQueries, 'getAnalytics').mockResolvedValue({
    summary: { totalTrades: 3, winningTrades: 3, losingTrades: 0, totalPnL: 60, winRate: 100, profitFactor }
  });
  return (await commands.executeCommand({ id: 'l', user_id: 'u', platform: 'telegram' }, 'pnl', 'today', 'telegram')).text;
}

const SITES = {
  'trader dossier': value => {
    const lines = [];
    AITraderContext.formatEdge({ period_start: 'a', period_end: 'b', week: week(value) }, lines, currency);
    return lines.join('\n');
  },
  'chat context': value => AIChatContext.formatStats('All time', { total_trades: 3, profit_factor: value }, currency),
  'analysis prompt': value => AISessionService.buildAnalysisPrompt({ metrics: { profit_factor: value.toFixed(2) }, patterns: {}, time_analysis: {}, sample_trades: {} }),
  'edge report prompt': value => EdgeReportService.buildNarrativePrompt({ week: week(value) }),
  'gemini prompt': geminiPrompt,
  'chat bot': pnlText
};

afterEach(() => jest.restoreAllMocks());

test.each(Object.entries(SITES))('%s says there were no losses', async (_, render) => {
  const text = await render(999.99);
  expect(text).toContain('N/A (no losses)');
  expect(text).not.toContain('999');
  expect(await render(1.5)).toMatch(/1\.50?\b/);
});

test('the analytics recommendation prompt keeps text it is given', () => {
  const text = geminiPrompt('not defined (no losing trades)');
  expect(text).toContain('- Profit Factor: not defined (no losing trades)');
});
