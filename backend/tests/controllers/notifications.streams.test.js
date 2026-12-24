jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
const { EventEmitter } = require('events');
const db = require('../../src/config/database');
const controller = require('../../src/controllers/notifications.controller');
const notificationService = require('../../src/services/notificationService');

const streams = require('../../src/services/notificationStreams');
const tabs = [];

async function subscribe(id) {
  const req = Object.assign(new EventEmitter(), { user: { id }, headers: {} });
  const res = Object.assign(new EventEmitter(), {
    writeHead: jest.fn(), write: jest.fn(), end: jest.fn(), status: jest.fn().mockReturnThis()
  });
  const next = jest.fn();
  await controller.subscribeToNotifications(req, res, next);
  expect(next).not.toHaveBeenCalled();
  tabs.push(res);
  return res;
}

describe('notification tabs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    db.query.mockResolvedValue({ rows: [] });
  });
  afterEach(() => {
    for (const res of tabs.splice(0)) res.emit('close');
    expect(streams.size).toBe(0);
    jest.useRealTimers();
  });

  test('keeps simultaneous tabs connected and sends only to their owner', async () => {
    const first = await subscribe('one');
    const second = await subscribe('one');
    const other = await subscribe('two');
    expect(first.end).not.toHaveBeenCalled();
    await notificationService.sendSSENotification('one', { type: 'in_app_update' });
    for (const tab of [first, second]) expect(tab.write).toHaveBeenLastCalledWith(expect.stringContaining('in_app_update'));
    expect(other.write).toHaveBeenCalledTimes(1);
    first.emit('close');
    jest.advanceTimersByTime(45000);
    expect(first.write).toHaveBeenCalledTimes(2);
    expect(second.write).toHaveBeenLastCalledWith(expect.stringContaining('heartbeat'));
    expect(await controller.sendEnrichmentUpdateToUser('one', {})).toBe(true);
    expect(await controller.broadcastNotification({})).toBe(2);
    second.emit('close');
    expect(streams.has('one')).toBe(false);
    expect(jest.getTimerCount()).toBe(1);
  });

  test('reserves two of six HTTP/1.1 connections for ordinary requests', async () => {
    const active = await Promise.all(Array.from({ length: 4 }, () => subscribe('one')));
    for (const tab of active) expect(tab.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

    for (let i = 0; i < 2; i++) {
      const extra = await subscribe('one');
      expect(extra.status).toHaveBeenCalledWith(204);
      expect(extra.end).toHaveBeenCalledTimes(1);
      expect(extra.writeHead).not.toHaveBeenCalled();
    }
    expect(jest.getTimerCount()).toBe(4);
    for (const tab of active) expect(tab.end).not.toHaveBeenCalled();
    expect((await subscribe('two')).writeHead).toHaveBeenCalled();

    active[0].emit('close');
    expect((await subscribe('one')).writeHead).toHaveBeenCalled();
  });

  test('a broken stream cannot evict a healthy sibling or leak its heartbeat', async () => {
    const broken = await subscribe('one');
    const good = await subscribe('one');
    broken.write.mockImplementation(() => { throw new Error('disconnected'); });
    expect(await controller.sendNotificationToUser('one', { type: 'price_alert' })).toBe(true);
    expect(good.write).toHaveBeenLastCalledWith(expect.stringContaining('price_alert'));
    expect(jest.getTimerCount()).toBe(1);
    good.emit('close');
    expect(jest.getTimerCount()).toBe(0);
  });
});
