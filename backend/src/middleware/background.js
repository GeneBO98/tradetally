const BackgroundTaskService = require('../services/backgroundTaskService');
const ensureString = require('../utils/ensureString');

const FAILED = { error: 'Something went wrong. Please try again.' };

/** Run a route handler without a client, and return what it would have sent. */
function capture(handler, req) {
  return new Promise(resolve => {
    let status = 200;
    const send = body => resolve({ status, body });
    const fail = error => {
      console.error('[BACKGROUND_TASK] Failed:', error?.message || error);
      resolve({ status: error?.status >= 400 ? error.status : 500, body: FAILED });
    };
    const res = {
      headersSent: false,
      locals: {},
      status(code) { status = code; return res; },
      sendStatus(code) { status = code; send(null); return res; },
      json(body) { send(body); return res; },
      send(body) { send(body); return res; },
      setHeader() { return res; },
      set() { return res; }
    };
    // A handler that returns without answering would otherwise never end.
    const next = error => fail(error || new Error('Handler did not respond'));
    Promise.resolve()
      .then(() => handler(req, res, next))
      .then(() => fail(new Error('Handler did not respond')), fail);
  });
}

/**
 * Let a page start this work and leave. With `?background=true` the request is
 * answered straight away with 202 and the outcome is read from
 * /api/background-tasks/:kind, so neither a browser nor a proxy timeout can cut
 * a slow answer short. Without it the route behaves as it always has, which is
 * what the mobile app and API clients expect.
 *
 * `?subject=` tells apart work of one kind that may run side by side.
 */
function runInBackground(kind, handler, { input = () => null } = {}) {
  return async (req, res, next) => {
    if (req.query?.background !== 'true') return handler(req, res, next);
    try {
      const subject = (ensureString(req.query.subject) || '').slice(0, 100);
      const text = input(req);
      const run_id = await BackgroundTaskService.start(req.user.id, {
        kind, subject, input: typeof text === 'string' ? text : null
      });
      res.status(202).json({ background: true, kind, subject, run_id, already_running: !run_id });
      if (run_id) await BackgroundTaskService.work(run_id, () => capture(handler, req));
    } catch (error) {
      if (res.headersSent) console.error('[BACKGROUND_TASK] Failed after answering:', error.message);
      else next(error);
    }
  };
}

module.exports = { runInBackground };
