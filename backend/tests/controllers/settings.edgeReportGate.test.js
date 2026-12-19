jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));

jest.mock('../../src/models/User', () => ({
  getSettings: jest.fn(),
  updateSettings: jest.fn()
}));

jest.mock('../../src/models/Trade', () => ({
  syncDefaultStopLossToExistingTrades: jest.fn(),
  applyDefaultTakeProfitToExistingTrades: jest.fn()
}));

jest.mock('../../src/services/tierService', () => ({ isProUser: jest.fn() }));
jest.mock('../../src/services/adminSettings', () => ({}));
jest.mock('../../src/utils/urlSecurity', () => ({ validateAiProviderUrl: jest.fn() }));
jest.mock('../../src/services/brokerSync/encryptionService', () => ({
  isEncrypted: jest.fn(() => false),
  encrypt: jest.fn(value => value)
}));
jest.mock('../../src/services/pnlEngine', () => ({ computeTradePnl: jest.fn() }));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/settingsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/optionStrategyGroupingService', () => ({}));

const User = require('../../src/models/User');
const TierService = require('../../src/services/tierService');
const settingsController = require('../../src/controllers/settings.controller');

function call(body) {
  const req = { user: { id: 'user-1' }, headers: { host: 'tradetally.io' }, body };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return settingsController.updateSettings(req, res, next).then(() => ({ res, next }));
}

describe('PUT /settings Weekly Edge Report gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.getSettings.mockResolvedValue({});
    User.updateSettings.mockImplementation(async (_id, body) => ({ ...body }));
  });

  test('refuses to turn the report on for a free user with a clear 403', async () => {
    TierService.isProUser.mockResolvedValue(false);
    const { res } = await call({ edgeReportEnabled: true });
    expect(TierService.isProUser).toHaveBeenCalledWith('user-1', 'tradetally.io');
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pro_required', feature: 'edge_report' }));
    expect(User.updateSettings).not.toHaveBeenCalled();
  });

  test('drops the flag but saves the rest of a full form from a free user', async () => {
    TierService.isProUser.mockResolvedValue(false);
    const { res } = await call({ edgeReportEnabled: true, statisticsCalculation: 'median' });
    expect(res.status).not.toHaveBeenCalled();
    expect(User.updateSettings).toHaveBeenCalledWith('user-1', { statisticsCalculation: 'median' });
  });

  test('always lets a user turn the report off', async () => {
    await call({ edgeReportEnabled: false });
    expect(TierService.isProUser).not.toHaveBeenCalled();
    expect(User.updateSettings).toHaveBeenCalledWith('user-1', { edgeReportEnabled: false });
  });

  test('saves the flag for Pro users (and billing-disabled instances, which resolve to Pro)', async () => {
    TierService.isProUser.mockResolvedValue(true);
    const { res } = await call({ edgeReportEnabled: true });
    expect(res.status).not.toHaveBeenCalled();
    expect(User.updateSettings).toHaveBeenCalledWith('user-1', { edgeReportEnabled: true });
  });
});
