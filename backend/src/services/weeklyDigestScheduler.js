const EmailService = require('./emailService');
const TierService = require('./tierService');
const weeklyInsights = require('./weeklyDigest/insights');
const aiRecap = require('./weeklyDigest/aiRecap');
const maskEmail = require('../utils/maskEmail');

class WeeklyDigestScheduler {
  static async runScheduledTasks() {
    if (new Date().getUTCDay() === 1) await this.sendWeeklyDigests();
  }

  static async sendWeeklyDigests() {
    try {
      console.log('[EMAIL] Sending weekly digests...');
      const { startStr, endStr } = this.getWindow();

      const aggregates = await weeklyInsights.fetchWeeklyAggregates(startStr, endStr);
      if (aggregates.length === 0) {
        console.log('No weekly digests to send');
        return;
      }

      const frontendUrl = process.env.FRONTEND_URL || 'https://tradetally.io';
      const dashboardUrl = `${frontendUrl}/dashboard`;
      let aiRecapCount = 0;

      for (const agg of aggregates) {
        try {
          const highlight = weeklyInsights.pickHighlight(agg, {
            startDate: startStr,
            endDate: endStr,
            frontendUrl,
          });

          const tier = await TierService.getUserTier(agg.userId);
          const isPro = tier === 'pro';

          let recap = null;
          if (isPro) {
            recap = await aiRecap.generateRecap(agg.userId, agg, startStr, endStr);
            if (recap) aiRecapCount++;
          }

          await EmailService.sendWeeklyDigestEmail(
            agg.email,
            agg.username || agg.fullName || 'there',
            {
              tradeCount: agg.tradeCount,
              totalPnL: agg.totalPnL,
              dashboardUrl,
              highlight,
              aiRecap: recap,
              isPro,
            },
            agg.userId
          );
        } catch (err) {
          console.error(`Failed to send weekly digest to ${maskEmail(agg.email)}:`, err.message);
        }
      }
      console.log(`Weekly digests sent: ${aggregates.length} (AI recaps: ${aiRecapCount})`);
    } catch (error) {
      console.error('Error sending weekly digests:', error);
    }
  }

  // The completed Monday-Sunday week before the Monday run: seven dates
  // ending yesterday, so consecutive digests tile without a gap or overlap.
  // Each trader's trades are matched to these dates by their exit day in the
  // trader's own timezone (weeklyDigest/insights.weekWindowSql).
  static getWindow(now = new Date()) {
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 6);
    return {
      startStr: start.toISOString().slice(0, 10),
      endStr: end.toISOString().slice(0, 10)
    };
  }

  static startScheduler() {
    if (this._interval) return;
    this.runScheduledTasks();
    this._interval = setInterval(() => this.runScheduledTasks(), 24 * 60 * 60 * 1000);
  }

  static stopScheduler() {
    if (this._interval) clearInterval(this._interval);
    this._interval = null;
  }
}
module.exports = WeeklyDigestScheduler;
