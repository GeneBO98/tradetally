const db = require('../config/database');

// The status column is VARCHAR on databases built from migration 180 and TEXT
// on older ones. Both uses of $6 are cast to the same type because PostgreSQL
// refuses a parameter it would have to infer as two different types.
const INSERT_SQL = `
  INSERT INTO email_log (recipient, subject, email_type, html_body, text_body, status, error_message, user_id, metadata, sent_at)
  VALUES ($1, $2, $3, $4, $5, $6::text, $7, $8, $9, CASE WHEN $6::text = 'sent' THEN NOW() ELSE NULL END)`;

function insertEmailLog(client, { recipient, subject, emailType, htmlBody, textBody, status, errorMessage, userId, metadata }) {
  return client.query(INSERT_SQL, [
    recipient, subject, emailType, htmlBody, textBody, status || 'sent',
    errorMessage || null, userId || null, JSON.stringify(metadata || {})
  ]);
}

/**
 * Throws when a send could not be recorded. Jobs that use email_log to avoid
 * repeating an email call this first: if the log cannot be written, sending
 * nothing is better than emailing the same people on every run.
 */
async function assertEmailLogWritable() {
  const rollback = new Error('email_log probe rollback');
  try {
    await db.withTransaction(async client => {
      await insertEmailLog(client, { recipient: 'probe', subject: 'probe', emailType: 'log_probe', status: 'sent' });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) {
      throw new Error(`email_log is not writable, so emails that depend on it were not sent: ${error.message}`);
    }
  }
}

module.exports = { insertEmailLog, assertEmailLogWritable };
