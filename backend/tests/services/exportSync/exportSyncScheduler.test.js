jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), logError: jest.fn(), warn: jest.fn() }));
jest.mock('../../../src/services/tierService', () => ({ filterProUserIds: jest.fn() }));
jest.mock('../../../src/services/exportSync/store', () => ({
  findDue: jest.fn(),
  deferConnections: jest.fn().mockResolvedValue(),
  findActiveByUser: jest.fn()
}));
jest.mock('../../../src/services/exportSync/exportSyncService', () => ({
  runSync: jest.fn(),
  isPro: jest.fn()
}));

const TierService = require('../../../src/services/tierService');
const store = require('../../../src/services/exportSync/store');
const exportSyncService = require('../../../src/services/exportSync/exportSyncService');
const domainEvents = require('../../../src/events/domainEvents');
const scheduler = require('../../../src/services/exportSync/exportSyncScheduler');

function configure(on) {
  if (on) {
    process.env.BROKER_ENCRYPTION_KEY = 'k'.repeat(48);
    process.env.GOOGLE_SHEETS_CLIENT_ID = 'gid';
    process.env.GOOGLE_SHEETS_CLIENT_SECRET = 'gsecret';
    process.env.GOOGLE_SHEETS_REDIRECT_URI = 'https://api.example.com/cb';
  } else {
    delete process.env.GOOGLE_SHEETS_CLIENT_ID;
  }
  delete process.env.NOTION_CLIENT_ID;
}

beforeEach(() => {
  jest.clearAllMocks();
  scheduler.stop();
  configure(true);
});

afterEach(() => {
  scheduler.stop();
  jest.useRealTimers();
});

test('start is a no-op when no provider is configured', async () => {
  configure(false);
  expect(scheduler.start()).toBe(false);
  await expect(scheduler.processDueSyncs()).resolves.toEqual({ skipped: true });
  expect(store.findDue).not.toHaveBeenCalled();
});

test('scheduled run skips connections of users who are no longer Pro', async () => {
  store.findDue.mockResolvedValue([
    { id: 'c1', userId: 'pro-user', provider: 'google_sheets' },
    { id: 'c2', userId: 'lapsed-user', provider: 'google_sheets' }
  ]);
  TierService.filterProUserIds.mockResolvedValue(['pro-user']);
  exportSyncService.runSync.mockResolvedValue({ written: 1 });

  const result = await scheduler.processDueSyncs();

  expect(exportSyncService.runSync).toHaveBeenCalledTimes(1);
  expect(exportSyncService.runSync).toHaveBeenCalledWith('c1', { reason: 'scheduled' });
  expect(result).toEqual({ processed: 1, skippedNotPro: 1, failed: 0 });
  // Only configured providers are queried (Notion env is unset here).
  expect(store.findDue).toHaveBeenCalledWith(60, 50, ['google_sheets']);
  // The lapsed user's connection is kept but pushed back so it cannot starve the queue.
  expect(store.deferConnections).toHaveBeenCalledWith(['c2']);
});

test('trade events are debounced into one sync per user', async () => {
  jest.useFakeTimers();
  store.findActiveByUser.mockResolvedValue([{ id: 'c1', userId: 'u1', provider: 'google_sheets' }]);
  exportSyncService.isPro.mockResolvedValue(true);
  exportSyncService.runSync.mockResolvedValue({});
  scheduler.start();

  await domainEvents.publish('trade.updated', { tradeId: 't1' }, { userId: 'u1' });
  await domainEvents.publish('trade.deleted', { tradeId: 't2' }, { userId: 'u1' });
  await domainEvents.publish('trade.created', { tradeId: 't3' }, { userId: 'u1' });
  expect(scheduler._pendingUserTimers.size).toBe(1);

  await jest.advanceTimersByTimeAsync(scheduler.EVENT_DEBOUNCE_MS + 10);

  expect(store.findActiveByUser).toHaveBeenCalledTimes(1);
  expect(exportSyncService.runSync).toHaveBeenCalledTimes(1);
  expect(exportSyncService.runSync).toHaveBeenCalledWith('c1', { reason: 'trade_event' });
});

test('events without a user are ignored', () => {
  scheduler.handleTradeEvent({ type: 'trade.created', metadata: {} });
  expect(scheduler._pendingUserTimers.size).toBe(0);
});
