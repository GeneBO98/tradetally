jest.mock('../../src/utils/importLock', () => ({ lockImports: jest.fn().mockResolvedValue(jest.fn()) }));
jest.mock('../../src/config/database', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../../src/utils/imageProcessor', () => ({}));
jest.mock('../../src/utils/logger', () => ({ logImport: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }));
jest.mock('../../src/models/User', () => ({ getSettings: jest.fn().mockResolvedValue({ timezone: 'UTC' }) }));
jest.mock('../../src/utils/csvParser', () => ({
  parseCSV: jest.fn(), getCsvHeaderLine: jest.fn(), getCsvSampleRows: jest.fn()
}));
jest.mock('../../src/services/notificationService', () => ({
  saveNotification: jest.fn().mockResolvedValue({ id: 'saved' }), sendSSENotification: jest.fn()
}));

const controller = require('../../src/controllers/trade.controller');
const { parseCSV } = require('../../src/utils/csvParser');
const notifications = require('../../src/services/notificationService');

test.each([[503, 1], [400, 0], [undefined, 0]])('background parser status %s produces %i alerts', async (status, count) => {
  jest.clearAllMocks();
  parseCSV.mockRejectedValueOnce(Object.assign(new Error('internal diagnostics'), { status }));
  let runImport;
  const tick = jest.spyOn(process, 'nextTick').mockImplementationOnce(callback => { runImport = callback; });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  try {
    await controller.importTrades({
      user: { id: 'owner' }, headers: {}, body: { broker: 'auto' },
      file: { originalname: 'private.csv', buffer: Buffer.from('Symbol\nMESU6') }
    }, res, jest.fn());
  } finally {
    tick.mockRestore();
  }
  expect(res.status).toHaveBeenCalledWith(202);
  await runImport();
  expect(parseCSV).toHaveBeenCalled();
  expect(notifications.saveNotification).toHaveBeenCalledTimes(count);
  expect(notifications.sendSSENotification).toHaveBeenCalledTimes(count);
  expect(JSON.stringify(notifications.saveNotification.mock.calls)).not.toMatch(/private.csv|internal diagnostics/);
});
