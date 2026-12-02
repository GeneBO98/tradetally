const CronScheduler = require('../schedulers/CronScheduler');

/**
 * Chat bot recap scheduler. Every 5 minutes (override with
 * CHAT_BOT_RECAP_CRON) it sends each opted-in link its daily recap once the
 * user's local recap time has passed. No-op when neither bot is configured.
 */
class ChatBotRecapScheduler extends CronScheduler {
  constructor() {
    super({
      logPrefix: '[CHAT-BOTS]',
      cronEnvVar: 'CHAT_BOT_RECAP_CRON',
      defaultCron: '*/5 * * * *',
      guardRestart: true,
      returnBoolean: true,
      getScheduleOptions: () => ({ scheduled: true, timezone: 'UTC' }),
      skipReturnValue: null,
      errorReturnValue: null,
      errorLogsMessageOnly: true,
      messages: {
        alreadyStarted: '[CHAT-BOTS] Recap scheduler already running',
        started: (cronExpression) => `[CHAT-BOTS] Recap scheduler started (cron: ${cronExpression})`,
        stopped: '[CHAT-BOTS] Recap scheduler stopped',
        skip: '[CHAT-BOTS] Recap run already in progress, skipping',
        runError: '[CHAT-BOTS] Recap run failed:'
      }
    });
  }

  beforeStart() {
    const { anyEnabled } = require('./config');
    if (!anyEnabled()) {
      console.log('[CHAT-BOTS] No bot configured; recap scheduler not started');
      return false;
    }
    return true;
  }

  async execute() {
    const { runDailyRecaps } = require('./notifications');
    return runDailyRecaps();
  }
}

module.exports = new ChatBotRecapScheduler();
