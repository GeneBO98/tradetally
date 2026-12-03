jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));

const db = require('../../src/config/database');
const User = require('../../src/models/User');

describe('User.deleteUser', () => {
  beforeEach(() => jest.resetAllMocks());

  test('deletes all user-owned jobs before deleting trades', async () => {
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql: String(sql), params });
        if (String(sql).includes('SELECT id, username, email, tier')) {
          return {
            rows: [{
              id: 'user-1',
              username: 'trader',
              email: 'user@example.com',
              tier: 'pro',
              created_at: new Date('2025-01-01'),
              trade_count: '3'
            }]
          };
        }
        if (String(sql).includes('DELETE FROM users')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: jest.fn()
    };
    db.pool.connect.mockResolvedValue(client);

    await expect(User.deleteUser('user-1', { deletionType: 'self' })).resolves.toBe(true);

    const jobIndex = calls.findIndex(call => call.sql.includes('DELETE FROM job_queue'));
    const tradeIndex = calls.findIndex(call => call.sql.includes('DELETE FROM trades WHERE'));
    expect(jobIndex).toBeGreaterThan(-1);
    expect(tradeIndex).toBeGreaterThan(-1);
    expect(jobIndex).toBeLessThan(tradeIndex);

    const jobDelete = calls[jobIndex];
    expect(jobDelete.sql).toMatch(/user_id = \$1/);
    expect(jobDelete.sql).toMatch(/data->>'userId' = \$1/);
    expect(jobDelete.sql).toMatch(/data->>'tradeId'/);
    expect(jobDelete.sql).toMatch(/LOWER\(data->>'email'\)/);
    expect(jobDelete.params).toEqual([
      'user-1',
      ['verification_email', 'password_reset_email', 'account_lockout_email'],
      'user@example.com'
    ]);
    expect(client.release).toHaveBeenCalled();
  });

  function deletionClient(error) {
    return {
      query: jest.fn(async sql => {
        if (String(sql).includes('SELECT id, username, email, tier')) {
          return { rows: [{ username: 'trader', email: 'user@example.com', trade_count: '3' }] };
        }
        if (String(sql).includes('DELETE FROM users') && error) throw error;
        return { rows: [], rowCount: 1 };
      }),
      release: jest.fn()
    };
  }

  test('rolls back and retries the entire deletion after a deadlock', async () => {
    const first = deletionClient(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    const second = deletionClient();
    db.pool.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await expect(User.deleteUser('user-1')).resolves.toBe(true);

    expect(first.query).toHaveBeenCalledWith('ROLLBACK');
    expect(first.query).not.toHaveBeenCalledWith('COMMIT');
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(first.release.mock.invocationCallOrder[0]).toBeLessThan(second.query.mock.invocationCallOrder[0]);
    expect(second.query).toHaveBeenCalledWith('BEGIN');
    expect(second.query).toHaveBeenCalledWith('SELECT id FROM users WHERE id = $1 FOR UPDATE', ['user-1']);
    expect(second.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO account_deletions'))).toBe(true);
    expect(second.query).toHaveBeenCalledWith('COMMIT');
    expect(second.release).toHaveBeenCalledTimes(1);
  });

  test('stops after three deadlocked attempts', async () => {
    const error = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const clients = Array.from({ length: 3 }, () => deletionClient(error));
    clients.forEach(client => db.pool.connect.mockResolvedValueOnce(client));

    await expect(User.deleteUser('user-1')).rejects.toBe(error);

    expect(db.pool.connect).toHaveBeenCalledTimes(3);
    for (const client of clients) {
      expect(client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(client.query).not.toHaveBeenCalledWith('COMMIT');
      expect(client.release).toHaveBeenCalledTimes(1);
    }
  });

  test('does not retry unrelated database errors', async () => {
    const error = Object.assign(new Error('foreign key violation'), { code: '23503' });
    const client = deletionClient(error);
    db.pool.connect.mockResolvedValueOnce(client);

    await expect(User.deleteUser('user-1')).rejects.toBe(error);

    expect(db.pool.connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
