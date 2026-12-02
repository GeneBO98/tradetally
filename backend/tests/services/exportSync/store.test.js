process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(48);

jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));

const db = require('../../../src/config/database');
const store = require('../../../src/services/exportSync/store');

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockResolvedValue({ rows: [], rowCount: 1 });
});

describe('export sync lease fencing', () => {
  test('claimLock stores a fresh random token and returns it', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'c1', sync_lock_token: 'tok' }], rowCount: 1 });
    const connection = await store.claimLock('c1');
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/sync_lock_token = \$3::uuid/);
    expect(params[2]).toMatch(/^[0-9a-f-]{36}$/);
    expect(connection.lockToken).toBe('tok');
  });

  test('releaseLock only clears the lease the caller holds', async () => {
    await store.releaseLock('c1', 'tok');
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/WHERE id = \$1 AND sync_lock_token = \$2::uuid/);
    expect(sql).toMatch(/sync_lock_token = NULL/);
    expect(params).toEqual(['c1', 'tok']);
  });

  test('a reconnect clears the lease token so the previous run is fenced off', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'c1' }], rowCount: 1 }).mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await store.saveOAuthConnection('u1', 'notion', { accessToken: 'a', status: 'needs_setup' });
    expect(db.query.mock.calls[0][0]).toMatch(/sync_lock_until = NULL,\s+sync_lock_token = NULL/);
  });

  test('fenced writes throw LockLostError when the lease was taken over', async () => {
    db.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(store.updateTokens('c1', { accessToken: 'a' }, 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    await expect(store.recordSyncResult('c1', { syncStatus: 'success' }, 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    await expect(store.setTarget('c1', { targetId: 't' }, 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    await expect(store.setStatus('c1', 'broken', null, 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    await expect(store.upsertItems('c1', [{ tradeId: 't1' }], 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    await expect(store.renewLock('c1', 'tok')).rejects.toBeInstanceOf(store.LockLostError);
    for (const [sql] of db.query.mock.calls) expect(sql).toMatch(/sync_lock_token = \$\d+::uuid/);
  });

  test('unfenced writes (no token) still apply and never throw', async () => {
    db.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(store.setStatus('c1', 'broken', 'gone')).resolves.toBeUndefined();
    expect(db.query.mock.calls[0][1]).toEqual(['c1', 'broken', 'gone', null]);
  });

  test('item deletes are fenced through the connection row', async () => {
    await store.deleteItems('c1', ['t1'], 'tok');
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/EXISTS \(\s*SELECT 1 FROM export_sync_connections c\s+WHERE c.id = \$1 AND c.sync_lock_token = \$3::uuid\)/);
    expect(params).toEqual(['c1', ['t1'], 'tok']);
  });
});

describe('changed trades query', () => {
  test('selects the columns that decide the export currency (astra #1)', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    await store.findChangedTrades('c1', 'u1', 10);
    const [sql] = db.query.mock.calls[0];
    for (const column of ['original_currency', 'original_entry_price_currency', 'original_exit_price_currency', 'original_pnl_currency']) {
      expect(sql).toContain(`t.${column}`);
    }
  });
});
