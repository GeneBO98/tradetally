const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const AIRequestService = require('../../src/services/aiRequestService');
const { getLatestAnalysis } = require('../../src/controllers/diary.controller');

const owner = randomUUID(), other = randomUUID();

const createSession = async (userId, summary = { analysis_type: 'chat', title: 'Chat' }) => (await db.query(
  'INSERT INTO ai_sessions (user_id, trade_summary) VALUES ($1, $2) RETURNING id', [userId, JSON.stringify(summary)]
)).rows[0].id;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Start work and wait until the server has recorded it. */
async function begin(userId, request) {
  const work = deferred();
  const started = deferred();
  const outcome = AIRequestService.run(userId, request, () => { started.resolve(); return work.promise; });
  await Promise.race([started.promise, outcome]);
  return { ...work, outcome };
}

const goSilent = request_id => db.query(
  "UPDATE ai_requests SET heartbeat_at = NOW() - INTERVAL '5 minutes' WHERE request_id = $1", [request_id]
);

beforeAll(async () => {
  for (const id of [owner, other]) {
    await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test')",
      [id, `${id}@example.invalid`, `ai-${id}`]);
  }
});
beforeEach(() => db.query('DELETE FROM ai_requests WHERE user_id = ANY($1::uuid[])', [[owner, other]]));
afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[owner, other]]);
  await db.pool.end();
});

test('a new chat can be found while it runs and until its answer is seen, only by its owner', async () => {
  const chat = await begin(owner, { request_id: 'r1', kind: 'chat', message: 'How am I doing?' });
  expect(await AIRequestService.list(owner)).toEqual([expect.objectContaining({
    request_id: 'r1', status: 'running', session_type: 'chat', session_id: null, message: 'How am I doing?'
  })]);
  expect(await AIRequestService.list(other)).toEqual([]);
  expect(await AIRequestService.get(other, 'r1')).toBeNull();
  await AIRequestService.acknowledge(owner, 'r1');
  expect(await AIRequestService.get(owner, 'r1')).toMatchObject({ status: 'running' });

  const session_id = await createSession(owner);
  chat.resolve({ session_id, response: 'Well', trade_query: { trade_count: 2 }, suggested_memory_note: 'Note' });
  await expect(chat.outcome).resolves.toMatchObject({ response: 'Well' });
  expect(await AIRequestService.get(owner, 'r1')).toMatchObject({
    status: 'done', session_id, result: { trade_query: { trade_count: 2 }, suggested_memory_note: 'Note' }
  });
  await AIRequestService.acknowledge(other, 'r1');
  expect(await AIRequestService.list(owner)).toHaveLength(1);
  await AIRequestService.acknowledge(owner, 'r1');
  expect(await AIRequestService.list(owner)).toEqual([]);
});

test('failures are kept without provider details, and passed on unchanged', async () => {
  for (const [request_id, message, shown] of [
    ['f1', 'Gemini API key expired: secret-detail', 'AI analysis is temporarily unavailable. Please try again shortly.'],
    ['f2', 'Insufficient credits to start AI chat', 'Insufficient credits to start AI chat']
  ]) {
    await expect(AIRequestService.run(owner, { request_id, kind: 'chat', message: 'Q' }, async () => { throw new Error(message); }))
      .rejects.toThrow(message);
    expect(await AIRequestService.get(owner, request_id)).toMatchObject({ status: 'failed', error: shown, message: 'Q' });
  }
});

test('one question at a time per conversation, and nobody can block someone else\'s', async () => {
  const session_id = await createSession(owner);
  await expect(AIRequestService.run(other, { request_id: 'x', kind: 'followup', session_id }, async () => ({})))
    .rejects.toThrow('Session not found');
  const first = await begin(owner, { request_id: 'a', kind: 'followup', session_id, message: 'One' });
  const work = jest.fn();
  await expect(AIRequestService.run(owner, { request_id: 'b', kind: 'followup', session_id, message: 'Two' }, work))
    .rejects.toMatchObject({ code: 'AI_REQUEST_CONFLICT', message: expect.stringContaining('still being answered') });
  await expect(AIRequestService.run(owner, { request_id: 'a', kind: 'chat', message: 'One' }, work))
    .rejects.toMatchObject({ code: 'AI_REQUEST_CONFLICT' });
  expect(work).not.toHaveBeenCalled();
  first.resolve({ response: 'Done' });
  await first.outcome;
  expect(await AIRequestService.get(owner, 'a')).toMatchObject({ status: 'done', session_id });
});

test('work lost in a server restart shows as failed and does not block the conversation', async () => {
  const session_id = await createSession(owner);
  const lost = await begin(owner, { request_id: 'lost', kind: 'followup', session_id, message: 'One' });
  await goSilent('lost');
  expect(await AIRequestService.get(owner, 'lost')).toMatchObject({ status: 'failed', error: expect.stringContaining('interrupted') });
  await AIRequestService.run(owner, { request_id: 'next', kind: 'followup', session_id, message: 'Two' }, async () => ({ response: 'Ok' }));
  expect(await AIRequestService.get(owner, 'next')).toMatchObject({ status: 'done' });
  lost.resolve({});
  await lost.outcome;
});

test('requests are matched to the page they belong to', async () => {
  const single = await createSession(owner, { analysis_type: 'single_trade', trade_id: 't-1' });
  const performance = await createSession(owner, { metrics: {} });
  const done = async () => ({});
  await AIRequestService.run(owner, { request_id: '1', kind: 'analysis', trade_id: 't-9' }, done);
  await AIRequestService.run(owner, { request_id: '2', kind: 'analysis' }, done);
  await AIRequestService.run(owner, { request_id: '3', kind: 'followup', session_id: single }, done);
  await AIRequestService.run(owner, { request_id: '4', kind: 'followup', session_id: performance }, done);
  const rows = Object.fromEntries((await AIRequestService.list(owner)).map(row => [row.request_id, [row.session_type, row.trade_id]]));
  expect(rows).toEqual({ 1: ['single_trade', 't-9'], 2: ['performance', null], 3: ['single_trade', 't-1'], 4: ['performance', null] });
});

test('nothing is kept for clients that cannot ask for it, for deleted conversations, or past a day', async () => {
  await AIRequestService.run(owner, { kind: 'chat', message: 'Q' }, async () => ({}));
  expect(await AIRequestService.list(owner)).toEqual([]);

  const session_id = await createSession(owner);
  await AIRequestService.run(owner, { request_id: 'd', kind: 'followup', session_id }, async () => ({}));
  await db.query('DELETE FROM ai_sessions WHERE id = $1', [session_id]);
  expect(await AIRequestService.get(owner, 'd')).toBeNull();

  await AIRequestService.run(owner, { request_id: 'old', kind: 'chat' }, async () => ({}));
  await db.query("UPDATE ai_requests SET created_at = NOW() - INTERVAL '25 hours' WHERE request_id = 'old'");
  expect(await AIRequestService.list(owner)).toEqual([]);
  await AIRequestService.run(owner, { request_id: 'new', kind: 'chat' }, async () => ({}));
  expect((await db.query("SELECT 1 FROM ai_requests WHERE request_id = 'old'")).rows).toEqual([]);
});

test('the latest journal analysis is offered while it is alive or recently finished', async () => {
  const latest = async () => {
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await getLatestAnalysis({ user: { id: owner } }, res);
    return res.json.mock.calls[0][0].latest;
  };
  expect(await latest()).toBeNull();
  await db.query(`INSERT INTO diary_ai_analyses (user_id, request_id, start_date, end_date, status)
    VALUES ($1, 'journal-1', '2026-07-01', '2026-07-31', 'processing')`, [owner]);
  expect(await latest()).toMatchObject({
    request_id: 'journal-1', status: 'processing', dateRange: { startDate: '2026-07-01', endDate: '2026-07-31' }
  });
  await db.query("UPDATE diary_ai_analyses SET updated_at = NOW() - INTERVAL '5 minutes' WHERE request_id = 'journal-1'");
  expect(await latest()).toBeNull();
});
