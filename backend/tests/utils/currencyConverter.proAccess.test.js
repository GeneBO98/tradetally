jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/tierService', () => ({ getUserTier: jest.fn() }));

const db = require('../../src/config/database');
const TierService = require('../../src/services/tierService');
const { userHasProAccess } = require('../../src/utils/currencyConverter');

describe('currencyConverter.userHasProAccess', () => {
  beforeEach(() => jest.clearAllMocks());

  test('uses the effective tier, so self-hosted users (billing off) get conversion', async () => {
    // TierService returns 'pro' for everyone when billing is disabled, even
    // though users.tier is still 'free'.
    TierService.getUserTier.mockResolvedValue('pro');
    await expect(userHasProAccess('user-1')).resolves.toBe(true);
    expect(TierService.getUserTier).toHaveBeenCalledWith('user-1');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('free tier on a billing-enabled instance has no conversion', async () => {
    TierService.getUserTier.mockResolvedValue('free');
    await expect(userHasProAccess('user-1')).resolves.toBe(false);
  });

  test('tier lookup failures fail closed', async () => {
    TierService.getUserTier.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(userHasProAccess('user-1')).resolves.toBe(false);
  });
});
