'use strict';

const { makeHookTrigger } = require('../lib/hooks');

// Event payload shapes (data field of the delivery) as published today:
//
// import.completed (backend/src/controllers/trade.controller.js)
//   success: { user_id, import_id, source: 'csv', broker, trades_imported, trades_failed, duplicates_skipped }
//   failure: { importId, status: 'failed', broker, fileName, error }
// broker_sync.completed (backend/src/services/brokerSync/index.js)
//   { connectionId, brokerType, syncLogId, syncType, status: 'completed'|'failed',
//     imported, updated_count, skipped, failed, duplicates, report_type, warnings, error }
// price_alert.triggered (backend/src/services/priceMonitoringService.js)
//   { alertId, symbol, alertType, currentPrice, targetPrice, changePercent,
//     observedPercentChange, message, repeatEnabled, triggeredAt }
//
// TradeTally has no API-key-accessible list endpoint for imports, broker syncs
// or fired price alerts, so performList returns the static sample (Zapier's
// documented fallback for test data).

const pick = (...values) => {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
};

const toNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const statusFilterField = (noun) => ({
  key: 'status',
  label: 'Only trigger on',
  required: false,
  choices: {
    any: `Any finished ${noun}`,
    completed: `Successful ${noun}s`,
    failed: `Failed ${noun}s`
  },
  default: 'any',
  helpText: `Leave as "Any finished ${noun}" to run for both outcomes, or pick one.`
});

function passesStatusFilter(bundle, status) {
  const wanted = (bundle.inputData && bundle.inputData.status) || 'any';
  return wanted === 'any' || wanted === status;
}

const staticList = (sample) => async () => [sample];

// ---------------------------------------------------------------- imports

function normalizeImportEvent(z, bundle, event) {
  const data = event.data || {};
  const status = pick(data.status, 'completed');
  if (!passesStatusFilter(bundle, status)) return null;

  return {
    id: event.id,
    import_id: pick(data.import_id, data.importId),
    status,
    source: pick(data.source),
    broker: pick(data.broker),
    file_name: pick(data.file_name, data.fileName),
    trades_imported: toNumber(pick(data.trades_imported, data.tradesImported)) || 0,
    trades_failed: toNumber(pick(data.trades_failed, data.tradesFailed)) || 0,
    duplicates_skipped: toNumber(pick(data.duplicates_skipped, data.duplicatesSkipped)) || 0,
    error: pick(data.error),
    completed_at: pick(event.createdAt)
  };
}

const importSample = {
  id: 'a1c2e3f4-5b6d-4e7f-8a9b-0c1d2e3f4a5b',
  import_id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
  status: 'completed',
  source: 'csv',
  broker: 'generic',
  file_name: null,
  trades_imported: 42,
  trades_failed: 0,
  duplicates_skipped: 3,
  error: null,
  completed_at: '2026-11-20T21:04:00.000Z'
};

const importCompleted = makeHookTrigger({
  key: 'import_completed',
  noun: 'Import',
  label: 'Import Completed',
  description: 'Triggers when a CSV trade import finishes in TradeTally, successfully or not.',
  eventType: 'import.completed',
  inputFields: [statusFilterField('import')],
  normalize: normalizeImportEvent,
  performList: staticList(importSample),
  sample: importSample,
  outputFields: [
    { key: 'id', label: 'Event ID' },
    { key: 'import_id', label: 'Import ID' },
    { key: 'status', label: 'Status' },
    { key: 'source', label: 'Source' },
    { key: 'broker', label: 'Broker format' },
    { key: 'file_name', label: 'File name' },
    { key: 'trades_imported', label: 'Trades imported', type: 'integer' },
    { key: 'trades_failed', label: 'Trades failed', type: 'integer' },
    { key: 'duplicates_skipped', label: 'Duplicates skipped', type: 'integer' },
    { key: 'error', label: 'Error message' },
    { key: 'completed_at', label: 'Completed at', type: 'datetime' }
  ]
});

// ----------------------------------------------------------- broker syncs

function warningText(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  return warnings
    .map((warning) => (typeof warning === 'string' ? warning : (warning && (warning.message || JSON.stringify(warning))) || ''))
    .filter(Boolean)
    .join('\n') || null;
}

function normalizeBrokerSyncEvent(z, bundle, event) {
  const data = event.data || {};
  const status = pick(data.status, 'completed');
  if (!passesStatusFilter(bundle, status)) return null;

  return {
    id: event.id,
    sync_log_id: pick(data.syncLogId, data.sync_log_id),
    connection_id: pick(data.connectionId, data.connection_id),
    broker_type: pick(data.brokerType, data.broker_type),
    sync_type: pick(data.syncType, data.sync_type),
    status,
    report_type: pick(data.report_type, data.reportType),
    trades_imported: toNumber(data.imported) || 0,
    trades_updated: toNumber(pick(data.updated_count, data.updated)) || 0,
    trades_skipped: toNumber(data.skipped) || 0,
    trades_failed: toNumber(data.failed) || 0,
    duplicates: toNumber(data.duplicates) || 0,
    warnings: warningText(data.warnings),
    error: pick(data.error),
    completed_at: pick(event.createdAt)
  };
}

const brokerSyncSample = {
  id: 'c4d5e6f7-a8b9-4c0d-9e1f-2a3b4c5d6e7f',
  sync_log_id: '0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f',
  connection_id: '7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d',
  broker_type: 'schwab',
  sync_type: 'scheduled',
  status: 'completed',
  report_type: null,
  trades_imported: 5,
  trades_updated: 1,
  trades_skipped: 0,
  trades_failed: 0,
  duplicates: 2,
  warnings: null,
  error: null,
  completed_at: '2026-11-20T22:00:05.000Z'
};

const brokerSyncCompleted = makeHookTrigger({
  key: 'broker_sync_completed',
  noun: 'Broker Sync',
  label: 'Broker Sync Completed',
  description: 'Triggers when a broker connection finishes syncing trades into TradeTally, successfully or not.',
  eventType: 'broker_sync.completed',
  inputFields: [statusFilterField('sync')],
  normalize: normalizeBrokerSyncEvent,
  performList: staticList(brokerSyncSample),
  sample: brokerSyncSample,
  outputFields: [
    { key: 'id', label: 'Event ID' },
    { key: 'sync_log_id', label: 'Sync log ID' },
    { key: 'connection_id', label: 'Connection ID' },
    { key: 'broker_type', label: 'Broker' },
    { key: 'sync_type', label: 'Sync type' },
    { key: 'status', label: 'Status' },
    { key: 'report_type', label: 'Report type' },
    { key: 'trades_imported', label: 'Trades imported', type: 'integer' },
    { key: 'trades_updated', label: 'Trades updated', type: 'integer' },
    { key: 'trades_skipped', label: 'Trades skipped', type: 'integer' },
    { key: 'trades_failed', label: 'Trades failed', type: 'integer' },
    { key: 'duplicates', label: 'Duplicates', type: 'integer' },
    { key: 'warnings', label: 'Warnings' },
    { key: 'error', label: 'Error message' },
    { key: 'completed_at', label: 'Completed at', type: 'datetime' }
  ]
});

// ----------------------------------------------------------- price alerts

function normalizePriceAlertEvent(z, bundle, event) {
  const data = event.data || {};
  const rawSymbol = bundle.inputData && bundle.inputData.symbol;
  const wantedSymbol = rawSymbol === undefined || rawSymbol === null ? '' : String(rawSymbol).trim().toUpperCase();
  const symbol = pick(data.symbol);
  if (wantedSymbol && String(symbol || '').toUpperCase() !== wantedSymbol) return null;

  return {
    id: event.id,
    alert_id: pick(data.alertId, data.alert_id),
    symbol,
    alert_type: pick(data.alertType, data.alert_type),
    current_price: toNumber(data.currentPrice),
    target_price: toNumber(data.targetPrice),
    change_percent: toNumber(data.changePercent),
    observed_percent_change: toNumber(data.observedPercentChange),
    message: pick(data.message),
    repeat_enabled: Boolean(data.repeatEnabled),
    triggered_at: pick(data.triggeredAt, event.createdAt)
  };
}

const priceAlertSample = {
  id: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
  alert_id: '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e',
  symbol: 'AAPL',
  alert_type: 'above',
  current_price: 205.15,
  target_price: 200,
  change_percent: null,
  observed_percent_change: 3.42,
  message: 'AAPL has reached $205.15, which is above your target of $200.00',
  repeat_enabled: false,
  triggered_at: '2026-11-20T15:42:10.000Z'
};

const priceAlertTriggered = makeHookTrigger({
  key: 'price_alert_triggered',
  noun: 'Price Alert',
  label: 'Price Alert Triggered',
  description: 'Triggers when one of your TradeTally price alerts fires.',
  eventType: 'price_alert.triggered',
  inputFields: [
    {
      key: 'symbol',
      label: 'Symbol',
      required: false,
      helpText: 'Only run for alerts on this symbol (for example AAPL). Leave blank for every alert.'
    }
  ],
  normalize: normalizePriceAlertEvent,
  performList: staticList(priceAlertSample),
  sample: priceAlertSample,
  outputFields: [
    { key: 'id', label: 'Event ID' },
    { key: 'alert_id', label: 'Alert ID' },
    { key: 'symbol', label: 'Symbol' },
    { key: 'alert_type', label: 'Alert type (above, below, change_percent)' },
    { key: 'current_price', label: 'Current price', type: 'number' },
    { key: 'target_price', label: 'Target price', type: 'number' },
    { key: 'change_percent', label: 'Change threshold %', type: 'number' },
    { key: 'observed_percent_change', label: 'Observed change %', type: 'number' },
    { key: 'message', label: 'Message' },
    { key: 'repeat_enabled', label: 'Repeats', type: 'boolean' },
    { key: 'triggered_at', label: 'Triggered at', type: 'datetime' }
  ]
});

module.exports = {
  brokerSyncCompleted,
  importCompleted,
  normalizeBrokerSyncEvent,
  normalizeImportEvent,
  normalizePriceAlertEvent,
  priceAlertTriggered
};
