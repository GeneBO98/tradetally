const { randomUUID } = require('crypto');
const express = require('express');
const request = require('supertest');

// Stand in for the login only; the routes, database and data import are real.
let mockUserId;
jest.mock('../../src/middleware/auth', () => {
  const authenticate = (req, res, next) => { req.user = { id: mockUserId, role: 'user' }; next(); };
  return { authenticate, requireAdmin: authenticate, optionalAuth: authenticate };
});
const db = require('../../src/config/database');
const { runInBackground } = require('../../src/middleware/background');
const BackgroundTaskService = require('../../src/services/backgroundTaskService');

const owner = randomUUID(), other = randomUUID();
let handler;
const app = express();
app.use(express.json());
app.use('/api/background-tasks', require('../../src/routes/backgroundTasks.routes'));
app.use('/api/settings', require('../../src/routes/settings.routes'));
app.post('/work', require('../../src/middleware/auth').authenticate,
  runInBackground('work', (req, res, next) => handler(req, res, next), { input: req => req.body.text }));

const start = (subject = '', text) => request(app).post('/work').query({ background: 'true', subject }).send({ text });
const look = async (kind = 'work', subject = '') =>
  (await request(app).get(`/api/background-tasks/${kind}`).query({ subject })).body.task;
async function ended(kind = 'work', subject = '') {
  for (let i = 0; i < 100; i++) {
    const task = await look(kind, subject);
    if (task?.status !== 'running') return task;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Still running');
}
function gate() {
  let open;
  const opened = new Promise(resolve => { open = resolve; });
  return { open, opened };
}

beforeAll(async () => {
  for (const id of [owner, other]) {
    await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test')",
      [id, `${id}@example.invalid`, `bg-${id}`]);
  }
});
beforeEach(async () => {
  mockUserId = owner;
  await db.query('DELETE FROM background_tasks WHERE user_id = ANY($1::uuid[])', [[owner, other]]);
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[owner, other]]);
  await db.pool.end();
});

test('answers at once, then keeps the outcome for its owner until it is cleared', async () => {
  const work = gate();
  handler = async (req, res) => { await work.opened; res.status(201).json({ draft: 'Ready' }); };
  const reply = await start('', 'My rules');
  expect(reply.status).toBe(202);
  expect(reply.body).toMatchObject({ background: true, already_running: false });
  expect(await look()).toMatchObject({ status: 'running', input: 'My rules', response_body: null });

  // Running work cannot be cleared away, and nobody else can see it.
  await request(app).delete(`/api/background-tasks/${reply.body.run_id}`);
  mockUserId = other;
  expect(await look()).toBeNull();
  mockUserId = owner;

  work.open();
  const task = await ended();
  expect(task).toMatchObject({ status: 'done', response_status: 201, response_body: { draft: 'Ready' } });
  mockUserId = other;
  await request(app).delete(`/api/background-tasks/${task.run_id}`).expect(204);
  mockUserId = owner;
  expect(await look()).not.toBeNull();
  await request(app).delete(`/api/background-tasks/${task.run_id}`).expect(204);
  expect(await look()).toBeNull();
});

test('starting the same work again joins it instead of running it twice', async () => {
  const work = gate();
  let runs = 0;
  handler = async (req, res) => { runs++; await work.opened; res.json({}); };
  const replies = await Promise.all([start('a'), start('a'), start('b')]);
  expect(replies.map(r => r.status)).toEqual([202, 202, 202]);
  expect(replies.filter(r => r.body.already_running)).toHaveLength(1);
  mockUserId = other;
  expect((await start('a')).body.already_running).toBe(false);
  mockUserId = owner;
  work.open();
  await ended('work', 'a');
  await ended('work', 'b');
  // a, b and the other user's a.
  expect(runs).toBe(3);
  expect((await start('a')).body.already_running).toBe(false);
});

test.each([
  ['the reason a handler gives', (req, res) => res.status(402).json({ error: 'Insufficient AI credits.', code: 'X' }), 402, { error: 'Insufficient AI credits.', code: 'X' }],
  ['a bare status', (req, res) => res.sendStatus(400), 400, null],
  ['no internal details from an unexpected error', (req, res, next) => next(new Error('password=secret')), 500, { error: 'Something went wrong. Please try again.' }],
  ['a crash', () => { throw new Error('password=secret'); }, 500, { error: 'Something went wrong. Please try again.' }],
  ['a handler that never answers', () => {}, 500, { error: 'Something went wrong. Please try again.' }]
])('keeps a failure: %s', async (_, fn, status, body) => {
  handler = fn;
  await start();
  expect(await ended()).toMatchObject({ status: 'failed', response_status: status, response_body: body });
});

test('work lost with the server is reported as interrupted and can be started again', async () => {
  const work = gate();
  handler = async (req, res) => { await work.opened; res.json({ from: 'lost' }); };
  await start();
  await db.query("UPDATE background_tasks SET heartbeat_at = NOW() - INTERVAL '5 minutes' WHERE user_id = $1", [owner]);
  expect(await look()).toMatchObject({ status: 'failed', response_status: 503, response_body: { code: 'INTERRUPTED' } });

  handler = (req, res) => res.json({ from: 'retry' });
  expect((await start()).body.already_running).toBe(false);
  expect(await ended()).toMatchObject({ response_body: { from: 'retry' } });
  // The first run waking up late must not replace the retry's outcome.
  work.open();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(await look()).toMatchObject({ response_body: { from: 'retry' } });
});

test('old outcomes are cleared for everyone when new work starts', async () => {
  handler = (req, res) => res.json({});
  await start('old');
  await ended('work', 'old');
  await db.query("UPDATE background_tasks SET created_at = NOW() - INTERVAL '25 hours' WHERE user_id = $1", [owner]);
  expect(await look('work', 'old')).toBeNull();
  mockUserId = other;
  await start();
  const { rows } = await db.query('SELECT 1 FROM background_tasks WHERE user_id = $1', [owner]);
  expect(rows).toHaveLength(0);
});

test('without the background flag a route answers as before and leaves no record', async () => {
  handler = (req, res) => res.status(201).json({ report: 1 });
  const reply = await request(app).post('/work').send({});
  expect(reply.status).toBe(201);
  expect(reply.body).toEqual({ report: 1 });
  expect(await look()).toBeNull();
});

test('a data import runs in the background and reports what it added, or why it could not', async () => {
  const upload = content => request(app).post('/api/settings/import').query({ background: 'true' })
    .attach('file', Buffer.from(content), { filename: 'export.json', contentType: 'application/json' });
  expect((await upload(JSON.stringify({ exportVersion: '3.0', trades: [], tags: [{ name: 'Kept', color: '#123456' }] }))).status).toBe(202);
  expect(await ended('data_import')).toMatchObject({ status: 'done', response_body: { success: true, tagsAdded: 1 } });
  const { rows } = await db.query('SELECT name FROM tags WHERE user_id = $1', [owner]);
  expect(rows.map(row => row.name)).toContain('Kept');

  await upload('not json');
  expect(await ended('data_import')).toMatchObject({ status: 'failed', response_status: 400, response_body: { error: 'Invalid JSON file' } });
});

test('clearing the analytics cache keeps AI summaries, which are stored by the facts they describe', async () => {
  const AnalyticsCache = require('../../src/services/analyticsCache');
  await AnalyticsCache.set(owner, 'simulator_pattern_summary:abc', { items: [1] });
  await AnalyticsCache.set(owner, 'analytics_overview_x', { total: 1 });
  await AnalyticsCache.invalidate(owner);
  expect(await AnalyticsCache.get(owner, 'simulator_pattern_summary:abc')).toEqual({ items: [1] });
  expect(await AnalyticsCache.get(owner, 'analytics_overview_x')).toBeNull();
});

test('recording keeps the work alive while it runs', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  const query = jest.spyOn(db, 'query').mockResolvedValue({ rows: [] });
  try {
    const work = gate();
    const done = BackgroundTaskService.work('run', () => work.opened.then(() => ({ status: 200, body: {} })));
    jest.advanceTimersByTime(BackgroundTaskService.HEARTBEAT_MS * 2);
    expect(query).toHaveBeenCalledTimes(2);
    work.open();
    await done;
    jest.advanceTimersByTime(BackgroundTaskService.HEARTBEAT_MS * 2);
    expect(query).toHaveBeenCalledTimes(3);
  } finally {
    query.mockRestore();
    jest.useRealTimers();
  }
});
