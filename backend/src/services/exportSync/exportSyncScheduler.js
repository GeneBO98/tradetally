/**
 * Export sync scheduler.
 *
 * - processDueSyncs(): every tick, runs connections whose last sync is older
 *   than EXPORT_SYNC_INTERVAL_MINUTES (default 60) or that left a backlog.
 *   Lapsed Pro users are skipped (their connection is kept, not deleted).
 * - Trade events (trade.created/updated/deleted from domainEvents) schedule a
 *   debounced run for that user, so edits show up within a couple of minutes.
 *   Events are only a latency optimisation: imports and broker syncs do not
 *   publish them, and the scheduled diff (trades.updated_at vs what was
 *   written) catches everything regardless.
 *
 * start() is idempotent and a no-op when neither provider is configured.
 */

const domainEvents = require('../../events/domainEvents');
const TierService = require('../tierService');
const logger = require('../../utils/logger');
const config = require('./config');
const store = require('./store');
const exportSyncService = require('./exportSyncService');
const { describeError } = require('./http');

const TICK_MS = 15 * 60 * 1000;
const EVENT_DEBOUNCE_MS = 2 * 60 * 1000;
const MAX_CONCURRENT_RUNS = 2;
const DUE_BATCH_LIMIT = 50;
const TRADE_EVENTS = ['trade.created', 'trade.updated', 'trade.deleted'];
const LOG_PREFIX = '[EXPORT-SYNC-SCHEDULER]';

let interval = null;
let unsubscribers = [];
let running = false;
const pendingUserTimers = new Map();

async function runWithConcurrency(items, limit, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  });
  await Promise.all(runners);
}

async function processDueSyncs() {
  if (!config.isAnyProviderConfigured()) return { skipped: true };
  if (running) return { skipped: true, reason: 'running' };
  running = true;
  try {
    const due = await store.findDue(config.syncIntervalMinutes(), DUE_BATCH_LIMIT, config.configuredProviders());
    if (!due.length) return { processed: 0 };

    const proUserIds = new Set(await TierService.filterProUserIds(due.map(connection => connection.userId)));
    const eligible = due.filter(connection => proUserIds.has(String(connection.userId)));
    // Lapsed Pro users keep their connection but are checked again tomorrow.
    await store.deferConnections(due.filter(connection => !proUserIds.has(String(connection.userId))).map(connection => connection.id));

    let failed = 0;
    await runWithConcurrency(eligible, MAX_CONCURRENT_RUNS, async connection => {
      try {
        const result = await exportSyncService.runSync(connection.id, { reason: 'scheduled' });
        if (result?.error) failed += 1;
      } catch (error) {
        failed += 1;
        logger.logError(`${LOG_PREFIX} Run failed for connection ${connection.id}: ${describeError(error)}`);
      }
    });
    return { processed: eligible.length, skippedNotPro: due.length - eligible.length, failed };
  } finally {
    running = false;
  }
}

async function syncUser(userId) {
  const connections = (await store.findActiveByUser(userId))
    .filter(connection => config.isProviderConfigured(connection.provider));
  if (!connections.length) return;
  if (!(await exportSyncService.isPro(userId))) return;
  for (const connection of connections) {
    await exportSyncService.runSync(connection.id, { reason: 'trade_event' });
  }
}

function handleTradeEvent(event) {
  const userId = event?.metadata?.userId;
  if (!userId || !config.isAnyProviderConfigured()) return;
  const key = String(userId);
  if (pendingUserTimers.has(key)) clearTimeout(pendingUserTimers.get(key));
  const timer = setTimeout(() => {
    pendingUserTimers.delete(key);
    syncUser(key).catch(error => logger.logError(`${LOG_PREFIX} Event-triggered sync failed: ${describeError(error)}`));
  }, EVENT_DEBOUNCE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  pendingUserTimers.set(key, timer);
}

function start() {
  if (interval) return true;
  if (!config.isAnyProviderConfigured()) {
    console.log(`${LOG_PREFIX} No export provider configured; scheduler not started`);
    return false;
  }
  unsubscribers = TRADE_EVENTS.map(type => domainEvents.subscribe(type, handleTradeEvent));
  interval = setInterval(() => {
    processDueSyncs().catch(error => logger.logError(`${LOG_PREFIX} Tick failed: ${describeError(error)}`));
  }, TICK_MS);
  if (typeof interval.unref === 'function') interval.unref();
  console.log(`${LOG_PREFIX} Started (every ${TICK_MS / 60000} min, interval ${config.syncIntervalMinutes()} min)`);
  return true;
}

function stop() {
  if (interval) clearInterval(interval);
  interval = null;
  unsubscribers.forEach(unsubscribe => unsubscribe());
  unsubscribers = [];
  for (const timer of pendingUserTimers.values()) clearTimeout(timer);
  pendingUserTimers.clear();
}

module.exports = {
  TICK_MS,
  EVENT_DEBOUNCE_MS,
  start,
  stop,
  processDueSyncs,
  handleTradeEvent,
  syncUser,
  _pendingUserTimers: pendingUserTimers
};
