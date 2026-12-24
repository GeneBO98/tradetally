const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const history = require('../../src/services/importHistory');

const user = randomUUID();
const other = randomUUID();
async function list(query, id = user) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await history({ user: { id }, query }, res, error => { throw error; });
  return { status: res.status.mock.calls[0]?.[0] || 200, ...res.json.mock.calls[0][0] };
}

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id IN ($1, $2)', [user, other]);
  await db.pool.end();
});

test('history is bounded, user scoped and stable across ties, insertions and deletions', async () => {
  for (const id of [user, other]) {
    await db.query("INSERT INTO users (id,email,username,password_hash) VALUES ($1,$2,$3,'test')",
      [id, id + '@example.com', 'test_' + id.slice(0, 8)]);
  }
  expect((await list({})).pagination).toMatchObject({ total: 0, totalPages: 0, hasMore: false });
  await db.query(`INSERT INTO import_logs(user_id,broker,file_name,status,created_at,error_details)
     SELECT $1,'csv','file-'||n,CASE n%3 WHEN 0 THEN 'completed' WHEN 1 THEN 'processing' ELSE 'failed' END,
       now() - interval '1 hour', jsonb_build_object('error',repeat('x',10000)) FROM generate_series(1,50) n`, [user]);
  const legacy = await list({});
  expect(legacy.imports).toHaveLength(20);
  expect(legacy.imports[0].error_details.error).toHaveLength(10000);
  const query = { limit: '5', summary: 'true' };
  const page = await list(query);
  expect(page.pagination).toEqual({ page: 1, total: 50, totalPages: 10, limit: 5, hasMore: true });
  expect(page.imports[0]).not.toHaveProperty('error_details');
  expect((await list({ ...query, page: '2' })).imports.map(r => r.id)).toEqual(legacy.imports.slice(5, 10).map(r => r.id));
  const ids = page.imports.map(r => r.id);
  await db.query("INSERT INTO import_logs(user_id,broker,file_name,status) VALUES ($1,'csv','new','pending')", [user]);
  for (let i = 1; i < 10; i++) {
    const next = await list({ ...query, before: ids.at(-1) });
    expect(next.pagination.hasMore).toBe(i < 9);
    ids.push(...next.imports.map(r => r.id));
  }
  expect(new Set(ids).size).toBe(50);
  expect((await list({ before: ids[0] }, other)).status).toBe(409);
  expect((await list({}, other)).imports).toEqual([]);
  await db.query('DELETE FROM import_logs WHERE id=$1', [ids[0]]);
  expect((await list({ before: ids[0] })).status).toBe(409);
  for (const invalid of [{ limit: '0' }, { limit: '101' }, { page: '-1' }, { before: 'bad' }, { page: ['1'] }]) {
    expect((await list(invalid)).status).toBe(400);
  }
});
