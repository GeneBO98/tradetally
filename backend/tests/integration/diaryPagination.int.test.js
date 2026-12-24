const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const Diary = require('../../src/models/Diary');

const userIds = [];
async function createUser() {
  const name = 'journal_' + randomUUID().slice(0, 8);
  const { rows } = await db.query(
    'INSERT INTO users (email, username, password_hash) VALUES ($1, $2, $3) RETURNING id',
    [name + '@example.com', name, 'test-only']
  );
  userIds.push(rows[0].id);
  return rows[0].id;
}

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  await db.pool.end();
});

test('paginates matching entries before attaching files, including entries tied on both dates', async () => {
  const user = await createUser();
  const other = await createUser();
  const entryDate = '2026-03-10';
  const review = { entryDate, title: 'Review', tags: ['review'], marketBias: 'bullish' };
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await Diary.create(user, review)).id);
  await db.query('UPDATE diary_entries SET created_at = NOW() WHERE user_id = $1', [user]);
  ids.sort().reverse();
  await Diary.create(other, review);
  await Diary.create(user, { ...review, tags: ['skip'] });
  await Diary.create(user, { ...review, marketBias: 'bearish' });
  await Diary.create(user, { ...review, entryDate: '2026-03-11' });

  for (const fileName of ['one.png', 'two.png']) {
    await Diary.addAttachment(ids[1], { fileName, fileType: 'image/png', fileUrl: '/' + fileName, fileSize: 123 });
  }
  const filters = {
    startDate: entryDate, endDate: entryDate, marketBias: 'bullish',
    entryType: 'diary', tags: ['review'], search: 'rev', limit: 1
  };
  const pages = [];
  for (let offset = 0; offset < 3; offset++) {
    const page = await Diary.findByUser(user, { ...filters, offset });
    expect(page.total).toBe(3);
    expect(page.entries).toHaveLength(1);
    pages.push(page.entries[0]);
  }
  expect(pages.map(row => row.id)).toEqual(ids);
  expect(pages[0].attachments).toBeNull();
  expect(pages[1].attachments.map(file => file.file_name).sort()).toEqual(['one.png', 'two.png']);
  expect(pages[2].attachments).toBeNull();
  const byTag = await Diary.findByUser(user, { ...filters, search: '#review', offset: 1 });
  expect(byTag.entries[0].id).toBe(ids[1]);
  expect(await Diary.findByUser(user, { ...filters, offset: 3 })).toEqual({ entries: [], total: 0 });

  const detail = await Diary.findById(ids[1], user);
  const calendar = await Diary.findByDateRange(user, entryDate, entryDate);
  const daily = await Diary.findAllByDate(user, entryDate);
  for (const row of [detail, calendar.find(entry => entry.id === ids[1]), daily.find(entry => entry.id === ids[1])]) {
    expect(row.attachments).toHaveLength(2);
    expect(row.attachments).toEqual(expect.arrayContaining(pages[1].attachments));
  }
});
