jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/billingService', () => ({ getSubscriptionDetails: jest.fn(async () => null) }));
const db = require('../../src/config/database');
const Diary = require('../../src/models/Diary');
const Template = require('../../src/models/DiaryTemplate');
const User = require('../../src/models/User');
const diary = require('../../src/controllers/diary.controller');
const templates = require('../../src/controllers/diaryTemplate.controller');
const mappings = require('../../src/controllers/cusipMappings.controller');
const users = require('../../src/controllers/user.controller');

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  db.query.mockReset();
});

async function read(handler, limit = '10') {
  const req = { user: { id: 'me' }, headers: { host: 'localhost' }, query: { q: 'entry', page: '3', limit } };
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await handler(req, res, err => { throw err; });
  return res.json.mock.calls[0][0];
}

test.each([[diary.getEntries, Diary, 50], [diary.searchEntries, Diary, 20], [templates.getTemplates, Template, 50]])(
  '%p counts a partial last page and defaults a zero limit', async (handler, model, fallback) => {
    const find = jest.spyOn(model, 'findByUser').mockResolvedValue({ entries: [], templates: [], total: 21 });
    expect((await read(handler)).pagination).toMatchObject({ page: 3, pages: 3, total: 21 });
    expect(find.mock.calls[0][1].offset).toBe(20);
    expect((await read(handler, '0')).pagination.limit).toBe(fallback);
  }
);

test('mapping and user totals use the requested page size', async () => {
  db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ total: '21' }] });
  expect((await read(mappings.getUserCusipMappings)).pagination).toMatchObject({ totalPages: 3, total: 21 });
  jest.spyOn(User, 'getAllUsers').mockResolvedValue({ users: [{}], total: 21 });
  jest.spyOn(User, 'getUserStatistics').mockResolvedValue({});
  expect(await read(users.getAllUsers)).toMatchObject({ page: 3, totalPages: 3, hasMore: false });
});

test('trial days round up for a partial day and stop at zero', async () => {
  const billing = require('../../src/controllers/billing.controller');
  const tier = require('../../src/services/tierService');
  jest.spyOn(tier, 'getUserTier').mockResolvedValue('pro');
  jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  jest.spyOn(User, 'getTierOverride').mockResolvedValue({ reason: 'trial', expires_at: '2026-01-02T00:01:00Z' });
  expect((await read(billing.getSubscription)).data.trial.days_remaining).toBe(2);
  jest.advanceTimersByTime(2 * 86400000);
  expect((await read(billing.getSubscription)).data.trial.days_remaining).toBe(0);
});

test('avatar and diary compression percentages use actual output bytes', async () => {
  const sharp = require('sharp');
  const processor = require('../../src/utils/imageProcessor');
  const buffer = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#ccc' } }).png().toBuffer();
  const avatar = await processor.processAvatar(buffer, 'sample.png', 'me');
  jest.spyOn(Diary, 'findById').mockResolvedValue({ id: 'entry' });
  jest.spyOn(Diary, 'addAttachment').mockResolvedValue({});
  const save = jest.spyOn(processor, 'saveImage').mockImplementation(async image => image);
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await diary.uploadDiaryImages({ user: { id: 'me' }, params: { id: 'entry' }, files: [{ buffer, originalname: 'sample.png' }] }, res);
  for (const output of [avatar, save.mock.calls[0][0]]) {
    expect(output.compressionRatio).toBeCloseTo(100 - 100 * output.buffer.length / buffer.length, 1);
  }
});

test('telemetry reads and caches the database major version', async () => {
  const { ErrorTelemetryService } = require('../../src/services/errorTelemetry');
  db.query.mockResolvedValue({ rows: [{ server_version_num: '160012' }] });
  const service = new ErrorTelemetryService();
  expect(await service.getPostgresMajor()).toBe(16);
  expect(await service.getPostgresMajor()).toBe(16);
  expect(db.query).toHaveBeenCalledTimes(1);
});
