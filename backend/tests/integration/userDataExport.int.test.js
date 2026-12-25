const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const settings = require('../../src/controllers/settings.controller');

const users = [];

async function createUser() {
  const id = randomUUID();
  users.push(id);
  await db.query("INSERT INTO users (id,email,username,password_hash) VALUES ($1,$2,$3,'test')",
    [id, `${id}@example.com`, `test_${id.slice(0, 8)}`]);
  return id;
}

async function call(handler, req) {
  const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn() };
  await handler.call(settings, { headers: {}, query: {}, body: {}, ...req }, res, error => { throw error; });
  const body = res.json.mock.calls[0]?.[0] ?? res.send.mock.calls[0]?.[0];
  return { status: res.status.mock.calls[0]?.[0] || 200, body: typeof body === 'string' ? JSON.parse(body) : body };
}

const exportFor = async id => JSON.parse(JSON.stringify((await call(settings.exportUserData, { user: { id, role: 'user' } })).body));
const importFor = (id, data) => call(settings.importUserData, {
  user: { id, role: 'user' },
  file: { originalname: 'export.json', mimetype: 'application/json', size: 1, buffer: Buffer.from(JSON.stringify(data)) }
});

async function addList(userId, name, items) {
  const { rows } = await db.query('INSERT INTO watchlists (user_id,name) VALUES ($1,$2) RETURNING id', [userId, name]);
  for (const [symbol, notes, day] of items) {
    await db.query('INSERT INTO watchlist_items (watchlist_id,symbol,notes,added_at) VALUES ($1,$2,$3,$4)',
      [rows[0].id, symbol, notes, `2026-01-0${day}`]);
  }
}

const symbols = async userId => (await db.query(`SELECT w.name, wi.symbol, wi.notes FROM watchlist_items wi
  JOIN watchlists w ON w.id = wi.watchlist_id WHERE w.user_id = $1 ORDER BY w.name, wi.symbol`, [userId])).rows;

let warn;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => warn.mockRestore());
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await db.pool.end();
});

test('watchlist symbols survive an export and import, and no table is skipped', async () => {
  const source = await createUser();
  await addList(source, 'Swing', [['MSFT', null, 2], ['AAPL', 'earnings', 1]]);
  await addList(source, 'Empty', []);
  const other = await createUser();
  await addList(other, 'Private', [['TSLA', null, 1]]);

  const data = await exportFor(source);
  expect(data.watchlistItems.map(item => item.symbol)).toEqual(['AAPL', 'MSFT']);
  expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[EXPORT]'))).toEqual([]);

  const target = await createUser();
  const result = await importFor(target, data);
  expect(result.status).toBe(200);
  expect(result.body.additionalTablesImported).toMatchObject({ watchlists: 2, watchlistItems: 2 });
  expect(await symbols(target)).toEqual(await symbols(source));
});

test('importing into an account that already has some of the data keeps everything else', async () => {
  const source = await createUser();
  await addList(source, 'Swing', [['AAPL', 'from backup', 1], ['MSFT', null, 2]]);
  await db.query("INSERT INTO tags (user_id,name,color) VALUES ($1,'breakout','#fff')", [source]);
  await db.query('INSERT INTO behavioral_settings (user_id) VALUES ($1)', [source]);
  await db.query("INSERT INTO general_notes (user_id,title,content) VALUES ($1,'Plan','Wait')", [source]);
  const data = await exportFor(source);

  const target = await createUser();
  await addList(target, 'Swing', [['AAPL', 'my note', 1]]);
  await db.query('INSERT INTO behavioral_settings (user_id) VALUES ($1)', [target]);

  const result = await importFor(target, data);
  expect(result.status).toBe(200);
  expect(result.body.additionalTablesImported).toMatchObject({ watchlistItems: 1, behavioralSettings: 0 });
  expect(await symbols(target)).toEqual([
    { name: 'Swing', symbol: 'AAPL', notes: 'my note' }, { name: 'Swing', symbol: 'MSFT', notes: null }
  ]);
  expect((await db.query('SELECT name FROM tags WHERE user_id=$1', [target])).rows).toEqual([{ name: 'breakout' }]);
  expect((await db.query('SELECT title FROM general_notes WHERE user_id=$1', [target])).rows).toEqual([{ title: 'Plan' }]);
});

test('a row the database refuses is reported as a failed import, not a success', async () => {
  const source = await createUser();
  await addList(source, 'Swing', [['AAPL', null, 1]]);
  const data = await exportFor(source);
  data.watchlistItems[0].symbol = null;

  const target = await createUser();
  const result = await importFor(target, data);
  expect(result.status).toBe(500);
  expect(result.body.error).toMatch(/Nothing was imported/);
  expect((await db.query('SELECT 1 FROM watchlists WHERE user_id=$1', [target])).rows).toEqual([]);
});
