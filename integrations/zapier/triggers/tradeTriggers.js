'use strict';

const { makeHookTrigger } = require('../lib/hooks');
const {
  fetchTrade,
  listRecentTrades,
  tradeOutputFields,
  tradeSample,
  withEvent
} = require('../lib/trades');

const sampleEvent = { id: '6b0d9a2e-0f4c-4d55-8c0e-9f1a2b3c4d5e', createdAt: '2026-11-20T19:10:02.000Z' };

const eventOutputFields = [
  { key: 'event_id', label: 'Event ID' },
  { key: 'event_created_at', label: 'Event time', type: 'datetime' }
];

async function normalizeTradeEvent(z, bundle, event) {
  const data = event.data || {};
  const tradeId = data.tradeId || (data.trade && data.trade.id);
  if (!tradeId) return null;

  // Full row when the event carries one; otherwise (bulk edits, splits)
  // fetch the current version. A trade deleted before Zapier ran is skipped.
  const trade = data.trade && data.trade.symbol ? data.trade : await fetchTrade(z, bundle, tradeId);
  if (!trade) return null;
  return withEvent(trade, event);
}

const listTrades = async (z, bundle) => {
  const limit = bundle.meta && bundle.meta.limit > 0 ? bundle.meta.limit : 10;
  const trades = await listRecentTrades(z, bundle, limit);
  return trades.map((trade) => withEvent(trade, null));
};

const newTrade = makeHookTrigger({
  key: 'new_trade',
  noun: 'Trade',
  label: 'New Trade',
  description:
    'Triggers when a trade is added to TradeTally by hand, through the app, or through the API. ' +
    'Trades that arrive from a CSV import or a broker sync do not fire this trigger; use Import Completed or Broker Sync Completed for those.',
  eventType: 'trade.created',
  normalize: normalizeTradeEvent,
  performList: listTrades,
  sample: withEvent(tradeSample, sampleEvent),
  outputFields: [...tradeOutputFields, ...eventOutputFields]
});

// A trade is edited many times, so the trade id alone is not a unique key for
// this trigger. Zapier deduplicates items on their primary key (the `id`
// field by default); mark trade id + event id as a composite key so a second
// edit of the same trade is never dropped as already seen.
const updatedOutputFields = [...tradeOutputFields, ...eventOutputFields].map((field) => (
  field.key === 'id' || field.key === 'event_id' ? { ...field, primary: true } : field
));

const tradeUpdated = makeHookTrigger({
  key: 'trade_updated',
  noun: 'Trade',
  label: 'Trade Updated',
  description:
    'Triggers when a trade is edited in TradeTally (fields, tags, fills, images, charts, or a partial split). ' +
    'Each edit fires once, so frequent edits produce several runs.',
  eventType: 'trade.updated',
  normalize: normalizeTradeEvent,
  performList: listTrades,
  sample: withEvent(tradeSample, sampleEvent),
  outputFields: updatedOutputFields
});

module.exports = { newTrade, tradeUpdated, normalizeTradeEvent };
