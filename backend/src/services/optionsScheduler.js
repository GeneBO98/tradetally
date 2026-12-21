const { close_expired_options } = require('./expiredOptionService');
const IntervalScheduler = require('./schedulers/IntervalScheduler');

class OptionsScheduler extends IntervalScheduler {
  constructor() {
    super({
      intervalMs: 60 * 60 * 1000, // 1 hour
      runOnStart: false,
      initialDelayMs: 5000, // Wait 5 seconds after startup
      useUnref: true,
      useRunningGuard: false,
      stopLogAlways: false,
      messages: {
        startLogs: ['[OPTIONS SCHEDULER] Starting options scheduler...'],
        initialDelayFired: '[OPTIONS SCHEDULER] Running initial expired options check on startup',
        tick: '[OPTIONS SCHEDULER] Running scheduled expired options closure',
        started: '[OPTIONS SCHEDULER] Scheduler started - will run every hour',
        stopped: '[OPTIONS SCHEDULER] Scheduler stopped'
      }
    });
  }

  async closeExpiredOptions() {
    const logPrefix = '[OPTIONS SCHEDULER]';

    try {
      console.log(`${logPrefix} Starting automatic expired options closure check`);

      const { closed, needs_review } = await close_expired_options('scheduler');
      console.log(`${logPrefix} [SUCCESS] Closed ${closed.length} expired options, left ${needs_review.length} open for review`);
    } catch (error) {
      console.error(`${logPrefix} [ERROR] Error in automatic expired options closure:`, error);
    }
  }

  async execute() {
    return this.closeExpiredOptions();
  }

  stopScheduler() {
    this.stop();
  }
}

module.exports = new OptionsScheduler();
