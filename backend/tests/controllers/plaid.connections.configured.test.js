jest.mock('../../src/services/plaid/plaidFundingService', () => ({ listConnections: jest.fn() }));
jest.mock('../../src/services/plaid/plaidClient', () => ({ isConfigured: jest.fn() }));
jest.mock('../../src/models/PlaidBalanceSnapshot', () => ({}));

const plaidFundingService = require('../../src/services/plaid/plaidFundingService');
const plaidClient = require('../../src/services/plaid/plaidClient');
const plaidController = require('../../src/controllers/plaid.controller');

function createResponse() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; }
  };
}

describe('GET /api/accounts/plaid/connections availability flag', () => {
  test.each([true, false])('reports configured=%s from the Plaid client', async (configured) => {
    plaidFundingService.listConnections.mockResolvedValue([{ id: 'c-1' }]);
    plaidClient.isConfigured.mockReturnValue(configured);
    const res = createResponse();

    await plaidController.getConnections({ user: { id: 'u-1' } }, res);

    expect(res.payload).toEqual({ success: true, data: [{ id: 'c-1' }], configured });
  });
});
