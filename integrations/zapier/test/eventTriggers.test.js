'use strict';

const zapier = require('zapier-platform-core');
const App = require('../index');
const { authData, delivery } = require('./helpers');

const appTester = zapier.createAppTester(App);

const run = (key, body, inputData = {}) =>
  appTester(App.triggers[key].operation.perform, {
    authData: authData(),
    inputData,
    ...delivery({ id: 'evt-9', createdAt: '2026-11-20T21:04:00.000Z', metadata: {}, ...body })
  });

describe('Import Completed', () => {
  it('normalizes a successful import (snake_case payload)', async () => {
    const results = await run('import_completed', {
      type: 'import.completed',
      data: {
        user_id: 'u1',
        import_id: 'imp-1',
        source: 'csv',
        broker: 'schwab',
        trades_imported: 12,
        trades_failed: 1,
        duplicates_skipped: 2
      }
    });

    expect(results).toEqual([{
      id: 'evt-9',
      import_id: 'imp-1',
      status: 'completed',
      source: 'csv',
      broker: 'schwab',
      file_name: null,
      trades_imported: 12,
      trades_failed: 1,
      duplicates_skipped: 2,
      error: null,
      completed_at: '2026-11-20T21:04:00.000Z'
    }]);
  });

  it('normalizes a failed import (camelCase payload)', async () => {
    const [item] = await run('import_completed', {
      type: 'import.completed',
      data: { importId: 'imp-2', status: 'failed', broker: 'generic', fileName: 'trades.csv', error: 'Bad header' }
    });

    expect(item).toMatchObject({
      import_id: 'imp-2',
      status: 'failed',
      file_name: 'trades.csv',
      trades_imported: 0,
      error: 'Bad header'
    });
  });

  it('honors the status filter', async () => {
    const body = { type: 'import.completed', data: { importId: 'imp-2', status: 'failed' } };
    expect(await run('import_completed', body, { status: 'completed' })).toEqual([]);
    expect(await run('import_completed', body, { status: 'failed' })).toHaveLength(1);
    expect(await run('import_completed', body, { status: '' })).toHaveLength(1);
  });

  it('returns the sample for the Zap editor', async () => {
    const results = await appTester(App.triggers.import_completed.operation.performList, { authData: authData() });
    expect(results).toEqual([App.triggers.import_completed.operation.sample]);
  });
});

describe('Broker Sync Completed', () => {
  it('normalizes a completed sync', async () => {
    const [item] = await run('broker_sync_completed', {
      type: 'broker_sync.completed',
      data: {
        connectionId: 'c1',
        brokerType: 'ibkr',
        syncLogId: 's1',
        syncType: 'scheduled',
        status: 'completed',
        imported: 4,
        updated_count: 2,
        report_type: 'flex',
        skipped: 1,
        failed: 0,
        duplicates: 3,
        warnings: ['Missing commission', { message: 'Unknown symbol XYZ' }]
      }
    });

    expect(item).toEqual({
      id: 'evt-9',
      sync_log_id: 's1',
      connection_id: 'c1',
      broker_type: 'ibkr',
      sync_type: 'scheduled',
      status: 'completed',
      report_type: 'flex',
      trades_imported: 4,
      trades_updated: 2,
      trades_skipped: 1,
      trades_failed: 0,
      duplicates: 3,
      warnings: 'Missing commission\nUnknown symbol XYZ',
      error: null,
      completed_at: '2026-11-20T21:04:00.000Z'
    });
  });

  it('passes failed syncs through with the error, and filters by status', async () => {
    const body = {
      type: 'broker_sync.completed',
      data: { connectionId: 'c1', brokerType: 'schwab', syncLogId: 's2', syncType: 'manual', status: 'failed', error: 'Token expired' }
    };
    const [item] = await run('broker_sync_completed', body);
    expect(item).toMatchObject({ status: 'failed', error: 'Token expired', trades_imported: 0, warnings: null });
    expect(await run('broker_sync_completed', body, { status: 'completed' })).toEqual([]);
  });
});

describe('Price Alert Triggered', () => {
  const body = {
    type: 'price_alert.triggered',
    data: {
      alertId: 'al-1',
      userId: 'u1',
      symbol: 'NVDA',
      alertType: 'below',
      currentPrice: 98.5,
      targetPrice: 100,
      changePercent: null,
      observedPercentChange: -2.1,
      message: 'NVDA has dropped to $98.50',
      repeatEnabled: true,
      triggeredAt: '2026-11-20T15:00:00.000Z'
    }
  };

  it('normalizes the alert', async () => {
    const [item] = await run('price_alert_triggered', body);
    expect(item).toEqual({
      id: 'evt-9',
      alert_id: 'al-1',
      symbol: 'NVDA',
      alert_type: 'below',
      current_price: 98.5,
      target_price: 100,
      change_percent: null,
      observed_percent_change: -2.1,
      message: 'NVDA has dropped to $98.50',
      repeat_enabled: true,
      triggered_at: '2026-11-20T15:00:00.000Z'
    });
  });

  it('filters by symbol, case-insensitively', async () => {
    expect(await run('price_alert_triggered', body, { symbol: 'aapl' })).toEqual([]);
    expect(await run('price_alert_triggered', body, { symbol: ' nvda ' })).toHaveLength(1);
  });

  it('accepts a non-string symbol filter (cleanInputData is off)', async () => {
    const numeric = { ...body, data: { ...body.data, symbol: '700' } };
    expect(await run('price_alert_triggered', numeric, { symbol: 700 })).toHaveLength(1);
    expect(await run('price_alert_triggered', body, { symbol: null })).toHaveLength(1);
  });

  it('ignores the fake alert sent by the webhook test endpoint', async () => {
    const testBody = { ...body, metadata: { source: 'api.webhooks.test', isTest: true } };
    expect(await run('price_alert_triggered', testBody)).toEqual([]);
  });

  it('ignores the generic webhook test event', async () => {
    expect(await run('price_alert_triggered', { type: 'webhook.test', data: {} })).toEqual([]);
  });
});

describe('samples match normalized output keys', () => {
  it.each([
    ['import_completed', { type: 'import.completed', data: {} }],
    ['broker_sync_completed', { type: 'broker_sync.completed', data: {} }],
    ['price_alert_triggered', { type: 'price_alert.triggered', data: {} }]
  ])('%s', async (key, body) => {
    const [item] = await run(key, body);
    expect(Object.keys(item).sort()).toEqual(Object.keys(App.triggers[key].operation.sample).sort());
  });
});
