jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));

const fs = require('fs');
const path = require('path');
const errorTelemetry = require('../../src/services/errorTelemetry');

const {
  BACKEND_ROOT,
  MAX_FRAMES,
  extractFrames,
  routeTemplate,
  buildFingerprint,
  assemblePayload,
  mergeErrors,
  lockedByEnv
} = errorTelemetry._internals;

const appFile = (rel) => path.join(BACKEND_ROOT, rel);

function makeStack(message, frames) {
  return [`Error: ${message}`, ...frames.map((f) => `    at ${f}`)].join('\n');
}

function payloadFor(errors) {
  return assemblePayload({
    installId: '00000000-0000-4000-8000-000000000000',
    appVersion: '2.17.0',
    installType: 'docker',
    nodeMajor: 22,
    postgresMajor: 16,
    platform: 'linux',
    arch: 'x64',
    periodStart: '2026-12-02',
    periodEnd: '2026-12-03',
    errors
  });
}

describe('errorTelemetry stack frames', () => {
  test('keeps only frames inside the backend, relative to it', () => {
    const stack = makeStack('boom', [
      `TradeService.create (${appFile('src/services/tradeService.js')}:42:7)`,
      `async Promise.all (index 0)`,
      `Layer.handle (${appFile('node_modules/express/lib/router/layer.js')}:95:5)`,
      `process.processTicksAndRejections (node:internal/process/task_queues:95:5)`,
      `helper (/Users/alice/private/projects/thing.js:1:1)`,
      `${appFile('src/controllers/trade.controller.js')}:10:3`
    ]);
    expect(extractFrames(stack)).toEqual([
      'src/services/tradeService.js:42 TradeService.create',
      'src/controllers/trade.controller.js:10'
    ]);
  });

  test('caps the number of frames', () => {
    const frames = Array.from({ length: 12 }, (_, i) => `fn${i} (${appFile('src/a.js')}:${i + 1}:1)`);
    expect(extractFrames(makeStack('x', frames))).toHaveLength(MAX_FRAMES);
  });

  test('never reads the message line', () => {
    const stack = `Error: at evil (${appFile('src/leak.js')}:1:1)\n    at ok (${appFile('src/ok.js')}:2:1)`;
    expect(extractFrames(stack)).toEqual(['src/ok.js:2 ok']);
  });
});

describe('errorTelemetry route templates', () => {
  test('rebuilds the mount prefix after Express resets baseUrl', () => {
    const req = { baseUrl: '', route: { path: '/:id/import' }, originalUrl: '/api/trades/8812/import?x=AAPL' };
    expect(routeTemplate(req)).toBe('/api/trades/:id/import');
    expect(routeTemplate({ baseUrl: '', route: { path: '/api/health' }, originalUrl: '/api/health' })).toBe('/api/health');
    expect(routeTemplate({ baseUrl: '', route: { path: '/' }, originalUrl: '/api/trades/' })).toBe('/api/trades/');
  });

  test('records the full template through a real Express app and errorHandler', async () => {
    const express = require('express');
    const request = require('supertest');
    const errorHandler = require('../../src/middleware/errorHandler');
    const app = express();
    const router = express.Router();
    router.get('/:id', (req, res, next) => next(new TypeError('symbol AAPL for trader@example.com')));
    app.use('/api/trades', router);
    app.use(errorHandler);

    const recorded = [];
    const spy = jest.spyOn(errorTelemetry, 'record').mockImplementation((fields) => recorded.push(fields));
    errorTelemetry.active = true;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await request(app).get('/api/trades/AAPL?email=trader@example.com').expect(500);
    } finally {
      errorTelemetry.active = false;
      spy.mockRestore();
      consoleSpy.mockRestore();
    }
    expect(recorded).toHaveLength(1);
    expect(recorded[0].route).toBe('/api/trades/:id');
    expect(recorded[0].http_method).toBe('GET');
    expect(JSON.stringify(recorded[0])).not.toMatch(/AAPL|trader@example\.com/);
  });

  test('no router is mounted on a parameterised path (the prefix rebuild relies on it)', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) {
          if (!['node_modules', 'logs', 'data'].includes(name)) walk(full);
        } else if (name.endsWith('.js')) {
          const text = fs.readFileSync(full, 'utf8');
          if (/\.use\(\s*['"`][^'"`]*\/:[A-Za-z_]/.test(text)) offenders.push(path.relative(BACKEND_ROOT, full));
        }
      }
    };
    walk(path.join(BACKEND_ROOT, 'src'));
    expect(offenders).toEqual([]);
  });

  test('uses the route definition, not the URL', () => {
    const req = { baseUrl: '/api/trades', route: { path: '/:id' }, originalUrl: '/api/trades/12345?email=a@b.com' };
    expect(routeTemplate(req)).toBe('/api/trades/:id');
  });

  test('returns unmatched when no route was matched', () => {
    expect(routeTemplate({ originalUrl: '/api/whatever/secret', path: '/api/whatever/secret' })).toBe('unmatched');
  });

  test('scrubs data-looking segments from a parameterised mount path', () => {
    const req = { baseUrl: '/api/v1/accounts/3f2a9c1e-77aa-4b1c-9d2e-0c1b2a3d4e5f/u12345678', route: { path: '/stats' } };
    expect(routeTemplate(req)).toBe('/api/v1/accounts/:value/:value/stats');
  });
});

describe('errorTelemetry fingerprints', () => {
  test('allowlists error name and code', () => {
    const err = new Error('x');
    err.name = 'Bad name with spaces <script>';
    err.code = 'lowercase-or-user@example.com';
    const fp = buildFingerprint({ kind: 'logged_error', error: err });
    expect(fp.error_name).toBe('Error');
    expect(fp.error_code).toBeNull();
  });

  test('keeps postgres and node style codes', () => {
    const pgErr = Object.assign(new Error('dup'), { code: '23505' });
    const netErr = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    expect(buildFingerprint({ kind: 'logged_error', error: pgErr }).error_code).toBe('23505');
    expect(buildFingerprint({ kind: 'logged_error', error: netErr }).error_code).toBe('ECONNREFUSED');
  });

  test('logged errors without app frames fall back to the logger call site', () => {
    const pgErr = Object.assign(new Error('duplicate key'), {
      code: '23505',
      stack: makeStack('duplicate key', [`Parser.parse (${appFile('node_modules/pg-protocol/dist/parser.js')}:1:1)`])
    });
    const callSiteStack = makeStack('', [
      `Logger.notifyErrorListeners (${appFile('src/utils/logger.js')}:420:9)`,
      `ErrorTelemetryService.onLoggedError (${appFile('src/services/errorTelemetry.js')}:300:5)`,
      `Logger.error (${appFile('src/utils/logger.js')}:410:5)`,
      `TradeService.save (${appFile('src/services/tradeService.js')}:88:11)`
    ]);
    const fp = buildFingerprint({ kind: 'logged_error', error: pgErr, callSiteStack });
    expect(fp.frames).toEqual(['src/services/tradeService.js:88 TradeService.save']);
    expect(fp.error_code).toBe('23505');
  });

  test('same structure yields the same fingerprint regardless of message', () => {
    const stack = (msg) => makeStack(msg, [`f (${appFile('src/x.js')}:1:1)`]);
    const a = Object.assign(new Error('user 1'), { stack: stack('user 1') });
    const b = Object.assign(new Error('user 2'), { stack: stack('user 2') });
    expect(buildFingerprint({ kind: 'logged_error', error: a }).fingerprint)
      .toBe(buildFingerprint({ kind: 'logged_error', error: b }).fingerprint);
  });

  test('adversarial: no message, URL value, or outside path reaches the payload', () => {
    const secrets = ['trader@example.com', 'AAPL', '8812', 'alice', 'hunter2', 'secret-token-abc'];
    const err = new Error('Import failed for trader@example.com on AAPL trade 8812 password hunter2');
    err.name = 'ImportError';
    err.code = 'trader@example.com';
    err.stack = makeStack(err.message, [
      `parseRow (${appFile('src/utils/csv/parsers/generic.js')}:120:9)`,
      `load (/home/alice/.config/secret-token-abc/plugin.js:3:3)`
    ]);
    const req = {
      method: 'POST',
      baseUrl: '/api/trades',
      route: { path: '/:id/import' },
      originalUrl: '/api/trades/8812/import?email=trader@example.com&token=secret-token-abc',
      body: { password: 'hunter2', symbol: 'AAPL' },
      headers: { authorization: 'Bearer secret-token-abc' }
    };
    const http = buildFingerprint({ kind: 'http_500', error: err, req, status: 500 });
    const logged = buildFingerprint({
      kind: 'logged_error',
      error: err,
      callSiteStack: makeStack('call site', [`importer (${appFile('src/services/importer.js')}:7:1)`])
    });
    const serialized = JSON.stringify(payloadFor(mergeErrors({}, {
      [http.fingerprint]: { ...http, count: 3 },
      [logged.fingerprint]: { ...logged, count: 1 }
    })));
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('/api/trades/:id/import');
    expect(serialized).toContain('src/utils/csv/parsers/generic.js:120 parseRow');
  });
});

describe('errorTelemetry payload', () => {
  test('payload fields match the list documented in TELEMETRY.md', () => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../../../TELEMETRY.md'), 'utf8');
    const section = (heading) => {
      const start = doc.indexOf(heading);
      expect(start).toBeGreaterThan(-1);
      const rest = doc.slice(start + heading.length);
      const end = rest.search(/\n## /);
      const body = end === -1 ? rest : rest.slice(0, end);
      return [...body.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort();
    };

    const err = Object.assign(new Error('x'), { stack: makeStack('x', [`f (${appFile('src/x.js')}:1:1)`]) });
    const fp = buildFingerprint({ kind: 'logged_error', error: err });
    const payload = payloadFor({ [fp.fingerprint]: { ...fp, count: 1 } });

    expect(Object.keys(payload).sort()).toEqual(section('## Report fields'));
    expect(Object.keys(payload.errors[0]).sort()).toEqual(section('## Error entry fields'));
  });

  test('merge respects the fingerprint cap and sums counts', () => {
    const target = { a: { fingerprint: 'a', count: 2 } };
    mergeErrors(target, { a: { fingerprint: 'a', count: 3 }, b: { fingerprint: 'b', count: 1 } });
    expect(target.a.count).toBe(5);
    expect(target.b.count).toBe(1);
  });
});

describe('errorTelemetry kill switches and recording', () => {
  const saved = { TELEMETRY_DISABLED: process.env.TELEMETRY_DISABLED, DO_NOT_TRACK: process.env.DO_NOT_TRACK };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('TELEMETRY_DISABLED and DO_NOT_TRACK lock it off', () => {
    delete process.env.TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    expect(lockedByEnv()).toBeNull();
    process.env.DO_NOT_TRACK = '1';
    expect(lockedByEnv()).toBe('DO_NOT_TRACK');
    process.env.TELEMETRY_DISABLED = 'true';
    expect(lockedByEnv()).toBe('TELEMETRY_DISABLED');
  });

  test('records nothing while inactive and skips client errors', () => {
    const service = new errorTelemetry.ErrorTelemetryService();
    const req = { method: 'GET', baseUrl: '/api/x', route: { path: '/' } };
    service.recordHttpError(new Error('a'), req);
    expect(Object.keys(service.buffer)).toHaveLength(0);

    service.active = true;
    service.recordHttpError(Object.assign(new Error('bad json'), { status: 400 }), req);
    expect(Object.keys(service.buffer)).toHaveLength(0);

    service.recordHttpError(new Error('real'), req);
    service.recordHttpError(new Error('real again'), req);
    const entries = Object.values(service.buffer);
    expect(entries).toHaveLength(1);
    expect(entries[0].count).toBe(2);
  });
});
