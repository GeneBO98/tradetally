const { randomUUID } = require('crypto');
const db = require('../../src/config/database');
const EmailService = require('../../src/services/emailService');
const { assertEmailLogWritable } = require('../../src/services/emailLog');
const WeeklyDigestScheduler = require('../../src/services/weeklyDigestScheduler');
const weeklyInsights = require('../../src/services/weeklyDigest/insights');
const aiRecap = require('../../src/services/weeklyDigest/aiRecap');

const userIds = [];

async function createUser() {
  const id = randomUUID();
  userIds.push(id);
  await db.query("INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'test')",
    [id, `${id}@example.com`, `log_${id.slice(0, 8)}`]);
  return id;
}

const logRow = userId => ({
  recipient: `${userId}@example.com`, subject: 'Hello', emailType: 'at_risk_followup',
  htmlBody: null, textBody: 'Hello', status: 'sent', userId, metadata: { a: 1 }
});

describe('email_log', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await db.query('ALTER TABLE email_log ALTER COLUMN status TYPE VARCHAR(32)');
  });

  afterAll(async () => {
    await db.query('DELETE FROM email_log WHERE user_id = ANY($1::uuid[])', [userIds]);
    await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    await db.pool.end();
  });

  // Production's column is TEXT; migration 180 creates VARCHAR(32).
  test.each(['VARCHAR(32)', 'TEXT'])('records a send when status is %s', async type => {
    await db.query(`ALTER TABLE email_log ALTER COLUMN status TYPE ${type}`);
    const userId = await createUser();

    await assertEmailLogWritable();
    await EmailService.logEmail(logRow(userId));
    await EmailService.logEmail({ ...logRow(userId), status: 'failed', errorMessage: 'no' });

    const { rows } = await db.query(
      'SELECT status, sent_at IS NOT NULL AS has_sent_at FROM email_log WHERE user_id = $1 ORDER BY status', [userId]);
    expect(rows).toEqual([{ status: 'failed', has_sent_at: false }, { status: 'sent', has_sent_at: true }]);
    const probes = await db.query("SELECT 1 FROM email_log WHERE email_type = 'log_probe'");
    expect(probes.rows).toHaveLength(0);
  });

  test('sends each weekly digest once however often the job runs', async () => {
    const userId = await createUser();
    jest.spyOn(weeklyInsights, 'fetchWeeklyAggregates').mockResolvedValue([{ userId, email: `${userId}@example.com`, tradeCount: 3 }]);
    jest.spyOn(weeklyInsights, 'pickHighlight').mockReturnValue(null);
    jest.spyOn(aiRecap, 'generateRecap').mockResolvedValue(null);
    const send = jest.spyOn(EmailService, 'sendWeeklyDigestEmail').mockImplementation((email, _name, _data, id) =>
      EmailService.logEmail({ ...logRow(id), emailType: 'weekly_digest' }));

    await WeeklyDigestScheduler.sendWeeklyDigests();
    await WeeklyDigestScheduler.sendWeeklyDigests();
    expect(send).toHaveBeenCalledTimes(1);

    // Last week's digest does not block this week's.
    await db.query("UPDATE email_log SET sent_at = sent_at - INTERVAL '7 days' WHERE user_id = $1", [userId]);
    await WeeklyDigestScheduler.sendWeeklyDigests();
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('sends nothing when the log cannot be written', async () => {
    const userId = await createUser();
    jest.spyOn(weeklyInsights, 'fetchWeeklyAggregates').mockResolvedValue([{ userId, email: `${userId}@example.com`, tradeCount: 3 }]);
    const send = jest.spyOn(EmailService, 'sendWeeklyDigestEmail').mockResolvedValue();
    await db.query('ALTER TABLE email_log ADD CONSTRAINT email_log_block CHECK (false) NOT VALID');
    try {
      await expect(assertEmailLogWritable()).rejects.toThrow('email_log is not writable');
      await WeeklyDigestScheduler.sendWeeklyDigests();
      expect(send).not.toHaveBeenCalled();
    } finally {
      await db.query('ALTER TABLE email_log DROP CONSTRAINT email_log_block');
    }
  });
});
