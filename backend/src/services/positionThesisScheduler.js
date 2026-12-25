const CronScheduler = require('./schedulers/CronScheduler');

/**
 * Rechecks the reasons users gave for their open positions. Runs daily before
 * the US open; each reason is due weekly or after an earnings report.
 */
class PositionThesisScheduler extends CronScheduler {
  constructor() {
    super({
      logPrefix: '[THESIS]',
      cronEnvVar: 'THESIS_CHECK_CRON',
      defaultCron: '0 11 * * 1-5',
      guardRestart: true,
      getScheduleOptions: () => ({ timezone: process.env.TZ || 'UTC' }),
      errorLogsMessageOnly: true,
      messages: {
        alreadyStarted: '[THESIS] Scheduler already running',
        started: (cronExpression) => `[THESIS] Scheduler started (${cronExpression})`,
        stopped: '[THESIS] Scheduler stopped',
        skip: '[THESIS] Checks already in progress, skipping this run',
        runError: '[THESIS] Scheduled checks failed:'
      }
    });
  }

  async execute() {
    const PositionThesisService = require('./positionThesisService');
    const summary = await PositionThesisService.runScheduledChecks();
    console.log(`[THESIS] ${summary.checked} checked, ${summary.skipped} skipped, ${summary.failed} failed of ${summary.due} due`);
    return summary;
  }
}

module.exports = new PositionThesisScheduler();
