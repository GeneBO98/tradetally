jest.mock('../../src/services/notificationService', () => ({
  saveNotification: jest.fn(), sendSSENotification: jest.fn()
}));
const service = require('../../src/services/notificationService');
const { isServerFailure, importFailureNotification } = require('../../src/services/importFailureNotification');

test.each([
  ['input', new Error('missing headers'), false],
  ['row', { code: '23505' }, false],
  ['row', { code: '22003' }, false],
  ['server', { status: 403 }, false],
  ['server', new Error('database unavailable'), true],
  ['input', { status: 503 }, true],
  ['row', { code: 'ECONNRESET' }, true],
  ['row', { code: '53300' }, true]
])('%s failure %p classified correctly', (stage, error, expected) => {
  expect(isServerFailure(error, stage)).toBe(expected);
});

test('one saved in-app notification and live update per attempt, even if timeout and failure overlap', async () => {
  service.saveNotification.mockResolvedValueOnce({ id: 'saved' });
  const notify = importFailureNotification('owner');
  await Promise.all([notify('timeout'), notify()]);
  expect(service.saveNotification).toHaveBeenCalledTimes(1);
  expect(service.saveNotification).toHaveBeenCalledWith('owner', 'import_failed',
    expect.objectContaining({ message: expect.stringContaining('Import History') }), { mobile: false });
  expect(service.sendSSENotification).toHaveBeenCalledWith('owner',
    expect.objectContaining({ type: 'import_failed', persisted: true }));
});

test('a database outage still permits a live warning without an unread count', async () => {
  service.saveNotification.mockResolvedValueOnce(null);
  await importFailureNotification('user')();
  expect(service.sendSSENotification).toHaveBeenLastCalledWith('user',
    expect.objectContaining({ persisted: false }));
});
