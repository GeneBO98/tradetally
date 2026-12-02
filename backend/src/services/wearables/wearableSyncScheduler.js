const CronScheduler = require('../schedulers/CronScheduler');
const config = require('./config');
const wearables = require('./index');

/**
 * Wearable Sync Scheduler
 * Once a day, pulls the last few days of Oura/WHOOP data for every active
 * connection whose owner is Pro. Inert when no wearable provider is
 * configured. Cron is overridable with WEARABLE_SYNC_CRON.
 */
class WearableSyncScheduler extends CronScheduler {
  constructor() {
    super({
      logPrefix: '[WEARABLES]',
      cronEnvVar: 'WEARABLE_SYNC_CRON',
      // 11:15 UTC: after overnight sleep data has synced from phones in the
      // Americas and Europe, before the US market opens.
      defaultCron: '15 11 * * *',
      returnBoolean: true,
      getScheduleOptions: () => ({ scheduled: true, timezone: 'UTC' }),
      messages: {
        started: (cronExpression) => `[WEARABLES] Daily sync scheduler started (cron: ${cronExpression})`,
        stopped: '[WEARABLES] Daily sync scheduler stopped',
        skip: '[WEARABLES] Daily sync already in progress, skipping',
        runError: '[WEARABLES] Daily sync failed:'
      }
    });
  }

  beforeStart() {
    if (!config.isAnyProviderConfigured()) {
      console.log('[WEARABLES] No wearable provider configured - scheduler not started');
      return false;
    }
    return true;
  }

  async execute() {
    const results = await wearables.runDailySync();
    console.log('[WEARABLES] Daily sync finished:', JSON.stringify(results));
    return results;
  }
}

module.exports = new WearableSyncScheduler();
