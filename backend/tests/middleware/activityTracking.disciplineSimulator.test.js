jest.mock('../../src/services/activityTrackingService', () => ({
  trackEvent: jest.fn(),
  trackFeatureUsage: jest.fn()
}));

const tracking = require('../../src/services/activityTrackingService');
const activityTracking = require('../../src/middleware/activityTracking');

describe('behavioral analytics activity tracking', () => {
  beforeEach(() => jest.clearAllMocks());

  async function get(path, statusCode = 200) {
    const req = { method: 'GET', path, headers: {}, header: () => undefined, user: { id: 'user-1' } };
    const res = { statusCode, end: jest.fn() };
    activityTracking(req, res, () => res.end());
    await new Promise(setImmediate);
  }

  it.each([
    ['/api/behavioral-analytics/discipline-simulator', 'discipline_simulator'],
    ['/api/behavioral-analytics/discipline-simulator/', 'discipline_simulator'],
    ['/api/behavioral-analytics/overview', 'behavioral_analytics'],
    ['/api/behavioral-analytics', 'behavioral_analytics']
  ])('records one event and one feature use for GET %s', async (path, feature) => {
    await get(path);
    expect(tracking.trackEvent).toHaveBeenCalledTimes(1);
    expect(tracking.trackEvent).toHaveBeenCalledWith(
      'user-1', `${feature}.viewed`, 'feature', {}, expect.any(Object)
    );
    expect(tracking.trackFeatureUsage).toHaveBeenCalledTimes(1);
    expect(tracking.trackFeatureUsage).toHaveBeenCalledWith('user-1', feature);
  });

  it('does not count denied simulator requests as views', async () => {
    await get('/api/behavioral-analytics/discipline-simulator', 403);
    expect(tracking.trackEvent).not.toHaveBeenCalled();
    expect(tracking.trackFeatureUsage).not.toHaveBeenCalled();
  });
});
