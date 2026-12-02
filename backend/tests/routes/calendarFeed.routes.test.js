jest.mock('../../src/middleware/auth', () => ({
  authenticate: jest.fn((req, res, next) => {
    if (req.headers.authorization !== 'Bearer ok') {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    req.user = { id: 'user-1' };
    next();
  })
}));
jest.mock('../../src/services/calendarFeedService', () => ({
  getStatus: jest.fn(),
  rotateToken: jest.fn(),
  revokeToken: jest.fn(),
  updateSettings: jest.fn(),
  findFeedByToken: jest.fn(),
  renderFeed: jest.fn(),
  touchLastAccessed: jest.fn()
}));
jest.mock('../../src/services/calendarFeedEarningsScheduler', () => ({
  ensureFresh: jest.fn().mockResolvedValue(false)
}));

const express = require('express');
const request = require('supertest');
const service = require('../../src/services/calendarFeedService');
const earningsScheduler = require('../../src/services/calendarFeedEarningsScheduler');

const TOKEN = 'a'.repeat(64);

function buildApp() {
  jest.isolateModules(() => {
    // fresh rate limiter state per app
    buildApp.routes = require('../../src/routes/calendarFeed.routes');
  });
  const app = express();
  app.set('trust proxy', false);
  const loggedUrls = [];
  app.use((req, res, next) => {
    // What morgan and requestErrorCapture read on finish.
    res.on('finish', () => loggedUrls.push(req.originalUrl));
    next();
  });
  app.use(express.json());
  app.use('/api/calendar-feed', buildApp.routes);
  app.loggedUrls = loggedUrls;
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('public feed route', () => {
  test('serves text/calendar without cookies or session', async () => {
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-1' });
    service.renderFeed.mockResolvedValue('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    const res = await request(buildApp()).get(`/api/calendar-feed/${TOKEN}.ics`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(res.headers['cache-control']).toBe('private, max-age=900');
    expect(res.text).toBe('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    expect(service.findFeedByToken).toHaveBeenCalledWith(TOKEN);
    expect(service.touchLastAccessed).toHaveBeenCalledWith('user-1');
  });

  test('returns an identical 404 for malformed, unknown and revoked tokens', async () => {
    const app = buildApp();
    service.findFeedByToken.mockResolvedValue(null);

    const responses = [];
    for (const path of [`${TOKEN}.ics`, `${'b'.repeat(64)}.ics`, 'short.ics', TOKEN, `${'A'.repeat(64)}.ics`, `${TOKEN}.ics.bak`]) {
      responses.push(await request(app).get(`/api/calendar-feed/${path}`));
    }
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(res.text).toBe('Not found');
      expect(res.headers['content-type']).toBe(responses[0].headers['content-type']);
      expect(res.headers['cache-control']).toBe('no-store');
    }
    // Malformed names never reach the database lookup.
    expect(service.findFeedByToken).toHaveBeenCalledTimes(2);
    expect(service.renderFeed).not.toHaveBeenCalled();
  });

  test('never exposes the token in the logged URL, even percent-encoded or upper-cased', async () => {
    const app = buildApp();
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-1' });
    service.renderFeed.mockResolvedValue('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');

    const encoded = await request(app).get(`/api/calendar-feed/%61${TOKEN.slice(1)}.ics`);
    expect(encoded.status).toBe(200);
    expect(service.findFeedByToken).toHaveBeenCalledWith(TOKEN);
    const shouted = await request(app).get(`/API/CALENDAR-FEED/${TOKEN}.ics`);
    expect(shouted.status).toBe(200);

    expect(app.loggedUrls).toEqual(['/api/calendar-feed/[redacted].ics', '/api/calendar-feed/[redacted].ics']);
    expect(app.loggedUrls.join()).not.toContain(TOKEN.slice(1));
  });

  test('malformed feed names do not get per-token limiter buckets', async () => {
    const app = buildApp();
    for (let i = 0; i < 31; i += 1) {
      const res = await request(app).get('/api/calendar-feed/not-a-feed.ics');
      expect(res.status).toBe(404);
    }
    expect(service.findFeedByToken).not.toHaveBeenCalled();
  });

  test('returns 503 when rendering fails so clients keep their last copy', async () => {
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-1' });
    service.renderFeed.mockRejectedValue(new Error('db down'));
    const res = await request(buildApp()).get(`/api/calendar-feed/${TOKEN}.ics`);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('300');
  });

  test('limits per feed found, not per token string', async () => {
    const app = buildApp();
    // Different token strings that resolve to the same feed share one limit.
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-1' });
    service.renderFeed.mockResolvedValue('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    for (let i = 0; i < 30; i += 1) {
      const ok = await request(app).get(`/api/calendar-feed/${TOKEN}.ics`);
      expect(ok.status).toBe(200);
    }
    const sameFeed = await request(app).get(`/api/calendar-feed/${'e'.repeat(64)}.ics`);
    expect(sameFeed.status).toBe(429);
  });

  test('unknown tokens never reach the per-feed limiter', async () => {
    const app = buildApp();
    service.findFeedByToken.mockResolvedValue(null);
    for (let i = 0; i < 40; i += 1) {
      const res = await request(app).get(`/api/calendar-feed/${'d'.repeat(64)}.ics`);
      expect(res.status).toBe(404);
      expect(res.text).toBe('Not found');
    }
  });

  test('the per-IP backstop is generous for shared calendar-service IPs', async () => {
    // One listening server for all requests (request(app) would open one per call).
    const server = buildApp().listen(0);
    service.findFeedByToken.mockResolvedValue(null);
    try {
      // Past the old 600-per-15-minutes ceiling from a single IP.
      for (let i = 0; i < 650; i += 1) {
        const res = await request(server).get(`/api/calendar-feed/${i.toString(16).padStart(64, '0')}.ics`);
        expect(res.status).toBe(404);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }, 60000);

  test('the per-IP backstop honours RATE_LIMIT_ENABLED=false and its configured size', () => {
    const configs = [];
    jest.isolateModules(() => {
      jest.doMock('../../src/utils/rateLimit', () => ({
        createRateLimiter: (config) => {
          configs.push(config);
          return (req, res, next) => next();
        }
      }));
      require('../../src/routes/calendarFeed.routes');
    });
    jest.dontMock('../../src/utils/rateLimit');
    const ipLimiter = configs.find(config => !config.keyGenerator);
    expect(ipLimiter.max).toBe(5000);
    const previous = process.env.RATE_LIMIT_ENABLED;
    try {
      process.env.RATE_LIMIT_ENABLED = 'false';
      expect(ipLimiter.skip()).toBe(true);
      process.env.RATE_LIMIT_ENABLED = 'true';
      expect(ipLimiter.skip()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.RATE_LIMIT_ENABLED;
      else process.env.RATE_LIMIT_ENABLED = previous;
    }
  });

  test('rate limits per feed', async () => {
    const app = buildApp();
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-1' });
    service.renderFeed.mockResolvedValue('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    for (let i = 0; i < 30; i += 1) {
      const ok = await request(app).get(`/api/calendar-feed/${TOKEN}.ics`);
      expect(ok.status).toBe(200);
    }
    const limited = await request(app).get(`/api/calendar-feed/${TOKEN}.ics`);
    expect(limited.status).toBe(429);
    // A different feed is unaffected.
    service.findFeedByToken.mockResolvedValue({ user_id: 'user-2' });
    const other = await request(app).get(`/api/calendar-feed/${'c'.repeat(64)}.ics`);
    expect(other.status).toBe(200);
  });
});

describe('session routes', () => {
  test('require authentication', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/calendar-feed')).status).toBe(401);
    expect((await request(app).post('/api/calendar-feed/token')).status).toBe(401);
    expect((await request(app).delete('/api/calendar-feed/token')).status).toBe(401);
    expect((await request(app).put('/api/calendar-feed/settings').send({})).status).toBe(401);
  });

  test('status, rotate, revoke and settings', async () => {
    const app = buildApp();
    const auth = { Authorization: 'Bearer ok' };
    service.getStatus.mockResolvedValue({ enabled: true, active: false });
    service.rotateToken.mockResolvedValue({ enabled: true, active: true, feedUrl: 'https://x/api/calendar-feed/t.ics' });
    service.revokeToken.mockResolvedValue({ enabled: true, active: false });
    service.updateSettings.mockResolvedValueOnce({ status: { enabled: true, settings: { weeklyReviewEnabled: true } } })
      .mockResolvedValueOnce({ error: 'weeklyReviewDay must be an integer from 0 (Sunday) to 6 (Saturday)' });

    expect((await request(app).get('/api/calendar-feed').set(auth)).body).toEqual({ enabled: true, active: false });

    const rotated = await request(app).post('/api/calendar-feed/token').set(auth);
    expect(rotated.status).toBe(201);
    expect(rotated.headers['cache-control']).toBe('no-store');
    expect(rotated.body.feedUrl).toBe('https://x/api/calendar-feed/t.ics');
    expect(earningsScheduler.ensureFresh).toHaveBeenCalled();

    expect((await request(app).delete('/api/calendar-feed/token').set(auth)).body.active).toBe(false);

    const saved = await request(app).put('/api/calendar-feed/settings').set(auth).send({ weeklyReviewEnabled: true });
    expect(saved.status).toBe(200);
    expect(service.updateSettings).toHaveBeenCalledWith('user-1', { weeklyReviewEnabled: true });

    const invalid = await request(app).put('/api/calendar-feed/settings').set(auth).send({ weeklyReviewDay: 9 });
    expect(invalid.status).toBe(400);
  });

  test('limits token rotation', async () => {
    const app = buildApp();
    service.rotateToken.mockResolvedValue({ enabled: true, active: true, feedUrl: 'u' });
    for (let i = 0; i < 10; i += 1) {
      expect((await request(app).post('/api/calendar-feed/token').set({ Authorization: 'Bearer ok' })).status).toBe(201);
    }
    expect((await request(app).post('/api/calendar-feed/token').set({ Authorization: 'Bearer ok' })).status).toBe(429);
  });
});
