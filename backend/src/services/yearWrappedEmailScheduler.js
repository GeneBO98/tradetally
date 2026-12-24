const db = require('../config/database');
const EmailService = require('./emailService');
const { assertEmailLogWritable } = require('./emailLog');
const YearWrappedService = require('./yearWrappedService');
const maskEmail = require('../utils/maskEmail');
const { tradeDaySql } = require('../utils/tradeDay');

class YearWrappedEmailScheduler {
  /**
   * Determine if today (UTC) falls inside the annual Year Wrapped email window:
   * Dec 17-31 for the current year, or Jan 1-7 for the prior year.
   */
  static getAnnouncementYear(now = new Date()) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1; // 1-12
    const day = now.getUTCDate();

    if (month === 12 && day >= 17) {
      return year;
    }
    if (month === 1 && day <= 7) {
      return year - 1;
    }
    return null;
  }

  static async runScheduledTasks() {
    const targetYear = this.getAnnouncementYear();
    if (!targetYear) return;
    await this.sendYearWrappedEmails(targetYear);
  }

  /**
   * Send Year Wrapped announcement emails to active, opted-in users with closed
   * non-sample trades in `year` who haven't already received it for `year`.
   */
  static async sendYearWrappedEmails(year) {
    if (!EmailService.isConfigured()) {
      console.log('[YEAR_WRAPPED_EMAIL] Email not configured, skipping');
      return { sent: 0, failed: 0 };
    }

    try {
      console.log(`[YEAR_WRAPPED_EMAIL] Checking eligible users for ${year} Year Wrapped...`);

      const eligibleResult = await db.query(`
        -- Same year membership as Year Wrapped itself: the trade's exit day
        -- in the user's timezone (UTC for an unknown stored zone).
        WITH valid_timezones AS (SELECT DISTINCT name FROM pg_timezone_names)
        SELECT DISTINCT u.id, u.email, u.username, u.full_name
        FROM users u
        LEFT JOIN valid_timezones vtz ON vtz.name = u.timezone
        INNER JOIN trades t
          ON t.user_id = u.id
         AND EXTRACT(YEAR FROM ${tradeDaySql('t', "COALESCE(vtz.name, 'UTC')")}) = $1
         AND t.exit_price IS NOT NULL
         AND NOT COALESCE('sample' = ANY(t.tags), false)
        WHERE u.is_active = true
          AND u.marketing_consent = true
          AND NOT EXISTS (
            SELECT 1
            FROM email_log el
            WHERE el.user_id = u.id
              AND el.email_type = 'year_wrapped'
              AND el.status = 'sent'
              AND el.metadata->>'year' = $2
          )
      `, [year, String(year)]);

      if (eligibleResult.rows.length === 0) {
        console.log(`[YEAR_WRAPPED_EMAIL] No unsent eligible users for ${year}`);
        return { sent: 0, failed: 0 };
      }
      await assertEmailLogWritable();

      let sent = 0;
      let failed = 0;

      for (const user of eligibleResult.rows) {
        try {
          const wrapped = await YearWrappedService.getYearWrapped(user.id, year);
          if (!wrapped || wrapped.totalTrades === 0) continue;

          await EmailService.sendYearWrappedEmail(
            user.email,
            user.username || user.full_name || 'there',
            wrapped,
            user.id
          );
          sent++;
        } catch (err) {
          failed++;
          console.error(`[YEAR_WRAPPED_EMAIL] Failed for ${maskEmail(user.email)}:`, err.message);
        }
      }

      console.log(`[YEAR_WRAPPED_EMAIL] Completed ${year}: sent=${sent}, failed=${failed}`);
      return { sent, failed };
    } catch (error) {
      console.error('[YEAR_WRAPPED_EMAIL] Error sending Year Wrapped emails:', error);
      return { sent: 0, failed: 0 };
    }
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

module.exports = YearWrappedEmailScheduler;
