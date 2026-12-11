jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../src/services/notificationService', () => ({
  sendSSENotification: jest.fn(),
  saveNotification: jest.fn()
}));

const db = require('../../src/config/database');
const NotificationService = require('../../src/services/notificationService');
const DcaReminderService = require('../../src/services/dcaReminderService');

describe('DcaReminderService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('date helpers', () => {
    test('addOneCadencePeriod handles weekly, biweekly, and monthly month-end clamping', () => {
      const { addOneCadencePeriod } = DcaReminderService._helpers;
      expect(addOneCadencePeriod('2026-12-07', 'weekly')).toBe('2026-12-14');
      expect(addOneCadencePeriod('2026-12-07', 'biweekly')).toBe('2026-12-21');
      expect(addOneCadencePeriod('2026-01-31', 'monthly')).toBe('2026-02-28');
      expect(addOneCadencePeriod('2024-01-31', 'monthly')).toBe('2024-02-29');
      expect(addOneCadencePeriod('2026-12-15', 'monthly')).toBe('2027-01-15');
    });

    test('computeNextDueDateAfterCompletion skips past today when multiple cycles overdue', () => {
      const { computeNextDueDateAfterCompletion } = DcaReminderService._helpers;
      expect(computeNextDueDateAfterCompletion('2026-11-01', 'weekly', '2026-12-07')).toBe('2026-12-13');
      expect(computeNextDueDateAfterCompletion('2026-12-07', 'monthly', '2026-12-07')).toBe('2027-01-07');
    });
  });

  describe('getReminder', () => {
    test('returns null when user has no DCA reminder configured', async () => {
      db.query.mockResolvedValue({ rows: [] });
      expect(await DcaReminderService.getReminder('user-1')).toBeNull();
    });

    test('computes overdue, due_today, upcoming, and paused statuses', async () => {
      const baseRow = {
        id: 'rem-1',
        enabled: true,
        cadence: 'monthly',
        amount: '500.00',
        symbols: ['VOO', 'QQQ'],
        notes: 'Roth IRA',
        notify_in_app: true,
        last_completed_at: null,
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z'
      };

      db.query.mockResolvedValueOnce({ rows: [{ ...baseRow, next_due_date: '2026-12-05' }] });
      const overdue = await DcaReminderService.getReminder('user-1', { referenceDate: '2026-12-07' });
      expect(overdue.status).toBe('overdue');
      expect(overdue.days_until_due).toBe(-2);
      expect(overdue.is_due).toBe(true);
      expect(overdue.amount).toBe(500);

      db.query.mockResolvedValueOnce({ rows: [{ ...baseRow, next_due_date: '2026-12-07' }] });
      const dueToday = await DcaReminderService.getReminder('user-1', { referenceDate: '2026-12-07' });
      expect(dueToday.status).toBe('due_today');
      expect(dueToday.days_until_due).toBe(0);
      expect(dueToday.is_due).toBe(true);

      db.query.mockResolvedValueOnce({ rows: [{ ...baseRow, next_due_date: '2026-12-15' }] });
      const upcoming = await DcaReminderService.getReminder('user-1', { referenceDate: '2026-12-07' });
      expect(upcoming.status).toBe('upcoming');
      expect(upcoming.days_until_due).toBe(8);
      expect(upcoming.is_due).toBe(false);

      db.query.mockResolvedValueOnce({ rows: [{ ...baseRow, enabled: false, next_due_date: '2026-12-05' }] });
      const paused = await DcaReminderService.getReminder('user-1', { referenceDate: '2026-12-07' });
      expect(paused.status).toBe('paused');
      expect(paused.is_due).toBe(false);
    });
  });

  describe('upsertReminder', () => {
    test('normalizes symbols and validates inputs', async () => {
      db.query.mockResolvedValue({
        rows: [{
          id: 'rem-1',
          enabled: true,
          cadence: 'biweekly',
          next_due_date: '2026-12-21',
          amount: '250.00',
          symbols: ['VOO', 'QQQ'],
          notes: 'Payday buy',
          notify_in_app: true
        }]
      });

      const saved = await DcaReminderService.upsertReminder('user-1', {
        cadence: 'biweekly',
        next_due_date: '2026-12-21',
        amount: 250,
        symbols: 'voo, qqq, VOO',
        notes: '  Payday buy  ',
        enabled: true,
        notify_in_app: true
      }, { referenceDate: '2026-12-07' });

      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO dca_reminders'),
        ['user-1', true, 'biweekly', '2026-12-21', 250, ['VOO', 'QQQ'], 'Payday buy', true]
      );
      expect(saved.status).toBe('upcoming');
      expect(saved.days_until_due).toBe(14);
    });

    test('rejects invalid cadence and missing date with 400', async () => {
      await expect(
        DcaReminderService.upsertReminder('user-1', { cadence: 'daily', next_due_date: '2026-12-07' })
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        DcaReminderService.upsertReminder('user-1', { cadence: 'monthly', next_due_date: 'invalid' })
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('completeReminder', () => {
    test('advances next_due_date and updates last_completed_at', async () => {
      db.query
        .mockResolvedValueOnce({
          rows: [{
            id: 'rem-1',
            enabled: true,
            cadence: 'monthly',
            next_due_date: '2026-12-07',
            amount: '500.00',
            symbols: ['VOO'],
            notes: '',
            notify_in_app: true
          }]
        })
        .mockResolvedValueOnce({
          rows: [{
            id: 'rem-1',
            enabled: true,
            cadence: 'monthly',
            next_due_date: '2027-01-07',
            amount: '500.00',
            symbols: ['VOO'],
            notes: '',
            notify_in_app: true,
            last_completed_at: '2026-12-07T18:00:00Z'
          }]
        });

      const updated = await DcaReminderService.completeReminder('user-1', { referenceDate: '2026-12-07' });
      expect(db.query).toHaveBeenLastCalledWith(
        expect.stringContaining('UPDATE dca_reminders'),
        ['user-1', '2027-01-07']
      );
      expect(updated.next_due_date).toBe('2027-01-07');
      expect(updated.is_due).toBe(false);
    });
  });

  describe('evaluateDueReminder', () => {
    test('sends SSE and saves portfolio_alert notification when due and not recently sent', async () => {
      db.query
        .mockResolvedValueOnce({
          rows: [{
            id: 'rem-1',
            enabled: true,
            cadence: 'monthly',
            next_due_date: '2026-12-07',
            amount: '500.00',
            symbols: ['VOO', 'QQQ'],
            notes: '',
            notify_in_app: true
          }]
        })
        .mockResolvedValueOnce({ rows: [{ exists: true }] }) // notificationsTableExists
        .mockResolvedValueOnce({ rows: [] }); // dedup check

      const payload = await DcaReminderService.evaluateDueReminder('user-1', { referenceDate: '2026-12-07' });

      expect(payload).toMatchObject({
        symbol: 'DCA',
        category: 'dca_reminder',
        alert_key: 'dca:2026-12-07',
        message: 'DCA reminder due today: $500 into VOO, QQQ.'
      });
      expect(NotificationService.sendSSENotification).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ type: 'portfolio_alert', data: payload })
      );
      expect(NotificationService.saveNotification).toHaveBeenCalledWith('user-1', 'portfolio_alert', payload);
    });

    test('skips notification when already sent within 24 hours', async () => {
      db.query
        .mockResolvedValueOnce({
          rows: [{
            id: 'rem-1',
            enabled: true,
            cadence: 'monthly',
            next_due_date: '2026-12-07',
            amount: '500.00',
            symbols: ['VOO'],
            notes: '',
            notify_in_app: true
          }]
        })
        .mockResolvedValueOnce({ rows: [{ id: 'existing-notif' }] }); // dedup hit (tableExists already memoized)

      const payload = await DcaReminderService.evaluateDueReminder('user-1', { referenceDate: '2026-12-07' });
      expect(payload).toBeNull();
      expect(NotificationService.saveNotification).not.toHaveBeenCalled();
    });
  });
});
