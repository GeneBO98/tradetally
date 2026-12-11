const db = require('../config/database');
const NotificationService = require('./notificationService');

const VALID_CADENCES = new Set(['weekly', 'biweekly', 'monthly']);
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SYMBOLS = 20;
const MAX_NOTES_LENGTH = 500;

let notificationsTableExistsMemo = null;

async function notificationsTableExists() {
  if (notificationsTableExistsMemo === true) {
    return true;
  }

  try {
    const result = await db.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'notifications'
      ) AS exists
    `);
    const exists = result.rows[0]?.exists === true;
    if (exists) {
      notificationsTableExistsMemo = true;
    }
    return exists;
  } catch (error) {
    return false;
  }
}

function getTodayDateString(referenceDate = null) {
  if (typeof referenceDate === 'string' && DATE_REGEX.test(referenceDate.trim())) {
    return referenceDate.trim();
  }
  const now = referenceDate instanceof Date ? referenceDate : new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseDateParts(dateStr) {
  const [year, month, day] = dateStr.split('-').map(Number);
  return { year, month, day };
}

function formatDateParts(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function diffCalendarDays(fromDateStr, toDateStr) {
  const from = parseDateParts(fromDateStr);
  const to = parseDateParts(toDateStr);
  const fromMs = Date.UTC(from.year, from.month - 1, from.day);
  const toMs = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((toMs - fromMs) / 86_400_000);
}

function addOneCadencePeriod(dateStr, cadence) {
  const { year, month, day } = parseDateParts(dateStr);

  if (cadence === 'weekly' || cadence === 'biweekly') {
    const daysToAdd = cadence === 'weekly' ? 7 : 14;
    const next = new Date(Date.UTC(year, month - 1, day + daysToAdd));
    return formatDateParts(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
  }

  // Monthly: clamp day to the last valid day of the target month (e.g., Jan 31 -> Feb 28/29)
  const targetMonthIndex = month; // 0-based next month (since month is 1-based)
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonthIndex = targetMonthIndex % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return formatDateParts(targetYear, normalizedMonthIndex + 1, clampedDay);
}

function computeNextDueDateAfterCompletion(currentDueDate, cadence, referenceDate = null) {
  const todayStr = getTodayDateString(referenceDate);
  let nextDate = addOneCadencePeriod(currentDueDate, cadence);

  // If the reminder was multiple periods overdue, keep advancing until it lands in the future
  let guard = 0;
  while (nextDate <= todayStr && guard < 520) {
    nextDate = addOneCadencePeriod(nextDate, cadence);
    guard += 1;
  }

  return nextDate;
}

function normalizeSymbols(input) {
  if (!input) {
    return [];
  }

  const rawList = Array.isArray(input)
    ? input
    : String(input).split(/[,\s]+/);

  const seen = new Set();
  const normalized = [];

  for (const item of rawList) {
    const cleaned = String(item || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9.\-^]/g, '')
      .slice(0, 20);

    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
      if (normalized.length >= MAX_SYMBOLS) {
        break;
      }
    }
  }

  return normalized;
}

function parseOptionalAmount(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    const error = new Error('Amount must be a non-negative number');
    error.status = 400;
    throw error;
  }

  return Math.round(parsed * 100) / 100;
}

function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') return true;
    if (value.toLowerCase() === 'false') return false;
  }
  return fallback;
}

function formatReminderRow(row, referenceDate = null) {
  if (!row) {
    return null;
  }

  const todayStr = getTodayDateString(referenceDate);
  const nextDueDate = typeof row.next_due_date === 'string'
    ? row.next_due_date.slice(0, 10)
    : getTodayDateString(row.next_due_date);
  const daysUntilDue = diffCalendarDays(todayStr, nextDueDate);
  const enabled = row.enabled === true;

  let status = 'upcoming';
  if (!enabled) {
    status = 'paused';
  } else if (daysUntilDue < 0) {
    status = 'overdue';
  } else if (daysUntilDue === 0) {
    status = 'due_today';
  }

  return {
    id: row.id,
    enabled,
    cadence: row.cadence,
    next_due_date: nextDueDate,
    amount: row.amount !== null && row.amount !== undefined ? parseFloat(row.amount) : null,
    symbols: Array.isArray(row.symbols) ? row.symbols : [],
    notes: row.notes || '',
    notify_in_app: row.notify_in_app !== false,
    last_completed_at: row.last_completed_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    status,
    days_until_due: daysUntilDue,
    is_due: enabled && daysUntilDue <= 0
  };
}

function buildDueNotificationMessage(reminder) {
  const details = [];
  if (reminder.amount !== null && reminder.amount > 0) {
    const formattedAmount = Number.isInteger(reminder.amount)
      ? `$${reminder.amount.toLocaleString('en-US')}`
      : `$${reminder.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    details.push(formattedAmount);
  }
  if (reminder.symbols.length > 0) {
    details.push(`into ${reminder.symbols.join(', ')}`);
  }

  const prefix = reminder.status === 'overdue'
    ? `DCA reminder overdue (due ${reminder.next_due_date})`
    : 'DCA reminder due today';

  if (details.length > 0) {
    return `${prefix}: ${details.join(' ')}.`;
  }

  return `${prefix}. Time to log your dollar-cost averaging purchase.`;
}

const SELECT_COLUMNS = `
  id,
  user_id,
  enabled,
  cadence,
  TO_CHAR(next_due_date, 'YYYY-MM-DD') AS next_due_date,
  amount,
  symbols,
  notes,
  notify_in_app,
  last_completed_at,
  created_at,
  updated_at
`;

class DcaReminderService {
  static async getReminder(userId, options = {}) {
    const result = await db.query(
      `SELECT ${SELECT_COLUMNS}
       FROM dca_reminders
       WHERE user_id = $1
       LIMIT 1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return formatReminderRow(result.rows[0], options.referenceDate || null);
  }

  static async upsertReminder(userId, data = {}, options = {}) {
    const cadence = String(data.cadence || 'monthly').trim().toLowerCase();
    if (!VALID_CADENCES.has(cadence)) {
      const error = new Error('Cadence must be weekly, biweekly, or monthly');
      error.status = 400;
      throw error;
    }

    const nextDueDate = typeof data.next_due_date === 'string'
      ? data.next_due_date.trim().slice(0, 10)
      : '';
    if (!DATE_REGEX.test(nextDueDate)) {
      const error = new Error('next_due_date must be a valid YYYY-MM-DD date');
      error.status = 400;
      throw error;
    }

    const amount = parseOptionalAmount(data.amount);
    const symbols = normalizeSymbols(data.symbols);
    const notes = typeof data.notes === 'string'
      ? data.notes.trim().slice(0, MAX_NOTES_LENGTH)
      : '';
    const enabled = parseBoolean(data.enabled, true);
    const notifyInApp = parseBoolean(data.notify_in_app, true);

    const result = await db.query(
      `INSERT INTO dca_reminders (
         user_id,
         enabled,
         cadence,
         next_due_date,
         amount,
         symbols,
         notes,
         notify_in_app
       )
       VALUES ($1, $2, $3, $4::date, $5, $6::text[], $7, $8)
       ON CONFLICT (user_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         cadence = EXCLUDED.cadence,
         next_due_date = EXCLUDED.next_due_date,
         amount = EXCLUDED.amount,
         symbols = EXCLUDED.symbols,
         notes = EXCLUDED.notes,
         notify_in_app = EXCLUDED.notify_in_app,
         updated_at = CURRENT_TIMESTAMP
       RETURNING ${SELECT_COLUMNS}`,
      [
        userId,
        enabled,
        cadence,
        nextDueDate,
        amount,
        symbols,
        notes || null,
        notifyInApp
      ]
    );

    return formatReminderRow(result.rows[0], options.referenceDate || null);
  }

  static async completeReminder(userId, options = {}) {
    const existing = await this.getReminder(userId, options);
    if (!existing) {
      const error = new Error('DCA reminder not found');
      error.status = 404;
      throw error;
    }

    const nextDueDate = computeNextDueDateAfterCompletion(
      existing.next_due_date,
      existing.cadence,
      options.referenceDate || null
    );

    const result = await db.query(
      `UPDATE dca_reminders
       SET next_due_date = $2::date,
           last_completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = $1
       RETURNING ${SELECT_COLUMNS}`,
      [userId, nextDueDate]
    );

    return formatReminderRow(result.rows[0], options.referenceDate || null);
  }

  static async deleteReminder(userId) {
    const result = await db.query(
      `DELETE FROM dca_reminders
       WHERE user_id = $1`,
      [userId]
    );

    return { deleted: result.rowCount > 0 };
  }

  static async evaluateDueReminder(userId, options = {}) {
    const reminder = await this.getReminder(userId, options);
    if (!reminder || !reminder.enabled || !reminder.notify_in_app || !reminder.is_due) {
      return null;
    }

    const alertKey = `dca:${reminder.next_due_date}`;
    if (await notificationsTableExists()) {
      const existing = await db.query(
        `SELECT id
         FROM notifications
         WHERE user_id = $1
           AND type = 'portfolio_alert'
           AND data->>'alert_key' = $2
           AND created_at > NOW() - INTERVAL '1 day'
         LIMIT 1`,
        [userId, alertKey]
      );

      if (existing.rows.length > 0) {
        return null;
      }
    }

    const symbol = reminder.symbols.length === 1 ? reminder.symbols[0] : 'DCA';
    const message = buildDueNotificationMessage(reminder);
    const payload = {
      symbol,
      message,
      alert_key: alertKey,
      category: 'dca_reminder',
      next_due_date: reminder.next_due_date,
      cadence: reminder.cadence,
      amount: reminder.amount,
      symbols: reminder.symbols
    };

    await NotificationService.sendSSENotification(userId, {
      type: 'portfolio_alert',
      data: payload,
      timestamp: new Date().toISOString()
    });
    await NotificationService.saveNotification(userId, 'portfolio_alert', payload);

    return payload;
  }
}

DcaReminderService._helpers = {
  addOneCadencePeriod,
  computeNextDueDateAfterCompletion,
  diffCalendarDays,
  normalizeSymbols,
  buildDueNotificationMessage,
  formatReminderRow
};

module.exports = DcaReminderService;
