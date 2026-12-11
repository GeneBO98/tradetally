// Issue #435: the trade list (and its analytics summary) can be filtered by
// playbook review status, so saving a review must clear the user's cached
// analytics or an "unreviewed" summary would keep counting the trade.

jest.mock('../../src/models/Playbook', () => ({
  getTradeByIdForUser: jest.fn(),
  findById: jest.fn(),
  getReviewTypeForPlaybook: jest.fn(),
  upsertTradeReview: jest.fn(),
  getTradeReviewByTradeId: jest.fn()
}));
jest.mock('../../src/services/analyticsCache', () => ({ invalidate: jest.fn() }));
jest.mock('../../src/services/playbookAdherence.service', () => ({
  buildReview: jest.fn(() => ({ adherenceScore: 100, checklistScore: 100 })),
  scoreToGrade: jest.fn()
}));
jest.mock('../../src/services/achievementService', () => ({
  checkAndAwardAchievements: jest.fn().mockResolvedValue()
}));
jest.mock('../../src/utils/displayCurrency', () => ({
  convertForDisplay: jest.fn(async (req, data) => data)
}));

const Playbook = require('../../src/models/Playbook');
const AnalyticsCache = require('../../src/services/analyticsCache');
const playbookController = require('../../src/controllers/playbook.controller');

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('playbook review save', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Playbook.getTradeByIdForUser.mockResolvedValue({ id: 'trade-1' });
    Playbook.findById.mockResolvedValue({ id: 'pb-1', is_active: true, checklist_items: [] });
    Playbook.getReviewTypeForPlaybook.mockReturnValue('adherence');
    Playbook.upsertTradeReview.mockResolvedValue({ trade_id: 'trade-1' });
    Playbook.getTradeReviewByTradeId.mockResolvedValue(null);
  });

  test('clears the user analytics cache after saving', async () => {
    const req = {
      user: { id: 'user-1' },
      params: { tradeId: 'trade-1' },
      body: { playbookId: 'pb-1', followedPlan: true, checklistResponses: [] }
    };
    const res = makeRes();
    const next = jest.fn();

    await playbookController.upsertTradeReview(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(Playbook.upsertTradeReview).toHaveBeenCalled();
    expect(AnalyticsCache.invalidate).toHaveBeenCalledWith('user-1');
    expect(res.json).toHaveBeenCalled();
  });

  test('does not clear the cache when the trade is not found', async () => {
    Playbook.getTradeByIdForUser.mockResolvedValue(null);
    const res = makeRes();

    await playbookController.upsertTradeReview(
      { user: { id: 'user-1' }, params: { tradeId: 'missing' }, body: { playbookId: 'pb-1' } },
      res,
      jest.fn()
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(AnalyticsCache.invalidate).not.toHaveBeenCalled();
  });
});
