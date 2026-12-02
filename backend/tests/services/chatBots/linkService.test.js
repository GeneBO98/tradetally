jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));

const db = require('../../../src/config/database');
const linkService = require('../../../src/services/chatBots/linkService');

function clientWith(responses) {
  const client = { query: jest.fn() };
  responses.forEach(r => client.query.mockResolvedValueOnce(r));
  db.withTransaction.mockImplementation(fn => fn(client));
  return client;
}

describe('chat bot link codes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    linkService.resetAttemptLimiter();
    db.query.mockResolvedValue({ rows: [] });
  });

  test('issues a 43-char base64url code, storing only its SHA-256 hash with a 10-minute expiry', async () => {
    const client = clientWith([{ rows: [] }, { rows: [] }, { rows: [] }]);
    const before = Date.now();
    const { code, expiresAt } = await linkService.issueLinkCode('user-1', 'telegram');
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime() - before).toBeGreaterThanOrEqual(10 * 60 * 1000 - 50);
    expect(expiresAt.getTime() - before).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);

    // Earlier unused codes for the platform are dropped first, under a
    // per-user/platform lock in the same transaction as the insert.
    const calls = client.query.mock.calls;
    expect(calls[0][0]).toMatch(/pg_advisory_xact_lock/);
    expect(calls[1][0]).toMatch(/DELETE FROM chat_bot_link_codes/);
    expect(calls[2][1]).toEqual(['user-1', 'telegram', linkService.hashCode(code), expiresAt]);
    expect(JSON.stringify(calls)).not.toContain(code);
  });

  test('concurrent code issuance leaves only the newest code usable', async () => {
    // Shared fake table plus a real per-key advisory lock, on both the pool
    // and transaction clients, with a tick between statements.
    let codes = [];
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const held = new Map();
    const run = async (sql, params) => {
      await tick();
      if (/DELETE FROM chat_bot_link_codes/.test(sql)) codes = codes.filter(c => !(c.user_id === params[0] && c.platform === params[1]));
      if (/INSERT INTO chat_bot_link_codes/.test(sql)) codes.push({ user_id: params[0], platform: params[1], code_hash: params[2] });
      return { rows: [] };
    };
    db.query.mockImplementation(run);
    db.withTransaction.mockImplementation(async (fn) => {
      const release = [];
      const client = {
        query: async (sql, params) => {
          if (/pg_advisory_xact_lock/.test(sql)) {
            while (held.has(params[0])) await held.get(params[0]);
            let unlock;
            held.set(params[0], new Promise((resolve) => { unlock = resolve; }));
            release.push(() => { held.delete(params[0]); unlock(); });
            return { rows: [] };
          }
          return run(sql, params);
        }
      };
      try { return await fn(client); } finally { release.forEach(r => r()); }
    });

    const [a, b] = await Promise.all([
      linkService.issueLinkCode('user-1', 'discord'),
      linkService.issueLinkCode('user-1', 'discord')
    ]);
    expect(codes).toHaveLength(1);
    expect([linkService.hashCode(a.code), linkService.hashCode(b.code)]).toContain(codes[0].code_hash);
    db.query.mockReset();
  });

  test('a DM channel is stored only while the link still points at the same chat account', async () => {
    db.query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    expect(await linkService.setChatId('link-1', 'dm-a', 'account-a')).toBe(false);
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/WHERE id = \$1 AND external_user_id = \$3/);
    expect(params).toEqual(['link-1', 'dm-a', 'account-a']);

    db.query.mockResolvedValueOnce({ rowCount: 1, rows: [] });
    expect(await linkService.setChatId('link-1', 'dm-a', 'account-a')).toBe(true);
  });

  test('rejects unknown platforms', async () => {
    await expect(linkService.issueLinkCode('user-1', 'slack')).rejects.toThrow('Unknown platform');
  });

  test('rejects malformed codes without touching the database', async () => {
    const result = await linkService.consumeLinkCode({ platform: 'telegram', code: 'short', externalUserId: '42' });
    expect(result).toEqual({ ok: false, reason: 'invalid_code' });
    expect(db.withTransaction).not.toHaveBeenCalled();
  });

  test('treats expired or already-used codes as invalid (query requires unused and unexpired)', async () => {
    const client = clientWith([{ rows: [] }]);
    const code = 'a'.repeat(43);
    const result = await linkService.consumeLinkCode({ platform: 'telegram', code, externalUserId: '42' });
    expect(result).toEqual({ ok: false, reason: 'invalid_code' });
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).toMatch(/used_at IS NULL AND c\.expires_at > NOW\(\)/);
    expect(params).toEqual([linkService.hashCode(code), 'telegram']);
  });

  test('consumes a valid code once and links the sender', async () => {
    const code = 'b'.repeat(43);
    const client = clientWith([
      { rows: [{ id: 'code-1', user_id: 'user-1', code_hash: linkService.hashCode(code) }] },
      { rows: [] },
      { rows: [] },
      { rows: [{ id: 'link-1', user_id: 'user-1', platform: 'telegram', external_user_id: '42' }] }
    ]);
    const result = await linkService.consumeLinkCode({ platform: 'telegram', code, externalUserId: 42, externalChatId: 42, externalUsername: 'trader' });
    expect(result.ok).toBe(true);
    expect(result.link.user_id).toBe('user-1');
    expect(client.query.mock.calls[2][0]).toMatch(/SET used_at = NOW\(\)/);
    expect(client.query.mock.calls[3][1]).toEqual(['user-1', 'telegram', '42', '42', 'trader']);
  });

  test('refuses to move a chat account that is linked to another user', async () => {
    const code = 'c'.repeat(43);
    const client = clientWith([
      { rows: [{ id: 'code-1', user_id: 'user-1', code_hash: linkService.hashCode(code) }] },
      { rows: [{ user_id: 'user-2' }] }
    ]);
    const result = await linkService.consumeLinkCode({ platform: 'discord', code, externalUserId: '99' });
    expect(result).toEqual({ ok: false, reason: 'linked_elsewhere' });
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  test('a code issued to a deactivated account cannot link it', async () => {
    const client = clientWith([{ rows: [] }]);
    await linkService.consumeLinkCode({ platform: 'telegram', code: 'e'.repeat(43), externalUserId: '42' });
    const [sql] = client.query.mock.calls[0];
    expect(sql).toMatch(/JOIN users u ON u\.id = c\.user_id/);
    expect(sql).toMatch(/COALESCE\(u\.is_active, TRUE\) = TRUE/);
    expect(sql).toMatch(/FOR UPDATE OF c/);
  });

  test('a concurrent link of the same chat account to another user reports linked_elsewhere', async () => {
    db.withTransaction.mockRejectedValue(Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'chat_bot_links_platform_external_user_id_key'
    }));
    await expect(linkService.consumeLinkCode({ platform: 'discord', code: 'f'.repeat(43), externalUserId: '99' }))
      .resolves.toEqual({ ok: false, reason: 'linked_elsewhere' });

    db.withTransaction.mockRejectedValue(Object.assign(new Error('other'), { code: '23505', constraint: 'something_else' }));
    await expect(linkService.consumeLinkCode({ platform: 'discord', code: 'f'.repeat(43), externalUserId: '98' }))
      .rejects.toThrow('other');
  });

  test('links of deactivated accounts do not resolve', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    expect(await linkService.findLinkByExternal('telegram', 42)).toBeNull();
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/JOIN users u ON u\.id = l\.user_id/);
    expect(sql).toMatch(/COALESCE\(u\.is_active, TRUE\) = TRUE/);
    expect(params).toEqual(['telegram', '42']);
  });

  test('rate-limits link attempts per sender', async () => {
    clientWith([]);
    db.withTransaction.mockResolvedValue({ ok: false, reason: 'invalid_code' });
    const code = 'd'.repeat(43);
    for (let i = 0; i < 10; i += 1) {
      await linkService.consumeLinkCode({ platform: 'telegram', code, externalUserId: '7' });
    }
    await expect(linkService.consumeLinkCode({ platform: 'telegram', code, externalUserId: '7' }))
      .resolves.toEqual({ ok: false, reason: 'rate_limited' });
    // Another sender is unaffected.
    await expect(linkService.consumeLinkCode({ platform: 'telegram', code, externalUserId: '8' }))
      .resolves.toEqual({ ok: false, reason: 'invalid_code' });
  });

  test('validates recap time format on settings update', async () => {
    await expect(linkService.updateSettings('user-1', 'telegram', { recapTime: '25:00' })).rejects.toThrow('HH:MM');
    // String(['16:15']) is '16:15'; a non-string must not reach the TIME column.
    await expect(linkService.updateSettings('user-1', 'telegram', { recapTime: ['16:15'] })).rejects.toMatchObject({ status: 400 });
    expect(db.query).not.toHaveBeenCalled();
    db.query.mockResolvedValueOnce({ rows: [{ id: 'link-1' }] });
    await linkService.updateSettings('user-1', 'telegram', { recapEnabled: true, recapTime: '17:30', tradeAlertsEnabled: true });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/recap_enabled = \$1, recap_time = \$2, trade_alerts_enabled = \$3, trade_alerts_enabled_at = /);
    expect(params).toEqual([true, '17:30', true, 'user-1', 'telegram']);
  });
});
