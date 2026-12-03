jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  withTransaction: jest.fn()
}));

const db = require('../../src/config/database');
const LeaderboardService = require('../../src/services/leaderboardService');

describe('leaderboard refresh during account deletion', () => {
  let client;
  const scores = [
    { user_id: 'user-1', score: 100, metadata: {} },
    { user_id: 'user-2', score: 90, metadata: {} }
  ];

  beforeEach(() => {
    jest.resetAllMocks();
    db.query.mockResolvedValue({ rows: scores.map(score => ({ user_id: score.user_id, name: 'Trader' })) });
    client = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    db.withTransaction.mockImplementation(fn => fn(client));
  });

  test('locks user rows before replacing entries to avoid deadlock with deletion', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id: 'user-1' }, { id: 'user-2' }] });

    await LeaderboardService.saveLeaderboardEntries('board-1', scores);

    expect(client.query.mock.calls[0]).toEqual([
      'SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',
      [['user-1', 'user-2']]
    ]);
    expect(client.query.mock.calls[1][0]).toContain('DELETE FROM leaderboard_entries');
    expect(client.query.mock.calls[2][1]).toEqual([
      'board-1', 'user-1', 'Trader', 100, 1, {},
      'board-1', 'user-2', 'Trader', 90, 2, {}
    ]);
  });

  test('skips users deleted after scoring and keeps ranks consecutive', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ id: 'user-2' }] });

    await LeaderboardService.saveLeaderboardEntries('board-1', scores);

    expect(client.query.mock.calls[2][1]).toEqual(['board-1', 'user-2', 'Trader', 90, 1, {}]);
  });

  test.each([{ input: [] }, { input: scores }])('clears entries without inserting when no scored users remain: %j', async ({ input }) => {
    await LeaderboardService.saveLeaderboardEntries('board-1', input);

    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.query.mock.calls[1][0]).toContain('DELETE FROM leaderboard_entries');
  });
});
