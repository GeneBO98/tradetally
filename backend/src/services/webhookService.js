const crypto = require('crypto');
const fetch = require('node-fetch');
const WebhookSubscription = require('../models/WebhookSubscription');
const logger = require('../utils/logger');
const TierService = require('./tierService');
const { currencySymbolFor } = require('../utils/displayCurrency');
const { tradeBaseCurrency } = require('../utils/tradeFx');
const { fetchWithValidatedRedirects, ensureValidatedOutboundUrl, OutboundUrlValidationError } = require('../utils/urlSecurity');

const ALLOWED_EVENT_TYPES = Object.freeze([
  'trade.created',
  'trade.updated',
  'trade.deleted',
  'import.completed',
  'broker_sync.completed',
  'price_alert.triggered',
  'enrichment.completed'
]);

const DEFAULT_EVENT_TYPES = Object.freeze(['trade.created', 'trade.updated', 'trade.deleted']);
const ALLOWED_PROVIDER_TYPES = Object.freeze(['custom', 'slack', 'discord']);
const DEFAULT_PROVIDER_TYPE = 'custom';

function formatCurrency(value, currency = 'USD') {
  if (value === null || value === undefined || value === '') return 'N/A';
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return `${value}`;
  return `${parsed < 0 ? '-' : ''}${currencySymbolFor(currency)}${Math.abs(parsed).toFixed(2)}`;
}

function formatPercent(value) {
  if (value === null || value === undefined || value === '') return 'N/A';
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return `${value}`;
  return `${parsed >= 0 ? '+' : ''}${parsed.toFixed(2)}%`;
}

function getProviderType(webhook = {}) {
  const providerType = webhook.provider_type || webhook.providerType || DEFAULT_PROVIDER_TYPE;
  return ALLOWED_PROVIDER_TYPES.includes(providerType) ? providerType : DEFAULT_PROVIDER_TYPE;
}

function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return null;
  if (secret.length <= 8) return `${'*'.repeat(secret.length)}`;
  return `${secret.slice(0, 4)}${'*'.repeat(Math.max(secret.length - 8, 4))}${secret.slice(-4)}`;
}

function toSafeWebhook(webhook, includeSecret = false) {
  if (!webhook) return null;
  return {
    id: webhook.id,
    url: webhook.url,
    providerType: getProviderType(webhook),
    description: webhook.description,
    eventTypes: Array.isArray(webhook.event_types) ? webhook.event_types : [],
    customHeaders: webhook.custom_headers || {},
    isActive: Boolean(webhook.is_active),
    failureCount: webhook.failure_count || 0,
    disabledAt: webhook.disabled_at,
    lastSuccessAt: webhook.last_success_at,
    lastFailureAt: webhook.last_failure_at,
    createdAt: webhook.created_at,
    updatedAt: webhook.updated_at,
    secretPreview: maskSecret(webhook.secret),
    secret: includeSecret ? webhook.secret : undefined
  };
}

function validateProviderType(providerType) {
  const normalized = typeof providerType === 'string'
    ? providerType.trim().toLowerCase()
    : DEFAULT_PROVIDER_TYPE;

  if (!ALLOWED_PROVIDER_TYPES.includes(normalized)) {
    const error = new Error(`Invalid provider type: ${providerType}`);
    error.code = 'INVALID_PROVIDER_TYPE';
    throw error;
  }

  return normalized;
}

// Infer the destination type from the webhook URL. Slack and Discord endpoints
// only accept their own payload shapes, so a recognized host is unambiguous.
// Returns 'slack' | 'discord' | null (unknown/custom).
function detectProviderTypeFromUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) {
    return 'discord';
  }
  if (host === 'hooks.slack.com' || host.endsWith('.slack.com')) {
    return 'slack';
  }
  return null;
}

// A recognized Slack/Discord host is authoritative — it overrides an incorrect
// or blank selection so a Discord URL can't be saved as 'custom' and silently
// 400. Unknown hosts fall back to the validated user choice (default 'custom').
function resolveProviderType(url, providerType) {
  const detected = detectProviderTypeFromUrl(url);
  if (detected) return detected;
  return validateProviderType(providerType);
}

function normalizeEventTypes(eventTypes) {
  const normalized = Array.isArray(eventTypes)
    ? eventTypes
      .filter((eventType) => typeof eventType === 'string')
      .map((eventType) => eventType.trim())
      .filter(Boolean)
    : [];

  return [...new Set(normalized)];
}

function validateEventTypes(eventTypes) {
  const normalized = normalizeEventTypes(eventTypes);
  const invalid = normalized.filter((eventType) => !ALLOWED_EVENT_TYPES.includes(eventType));
  return {
    valid: invalid.length === 0,
    invalid,
    normalized
  };
}

function createWebhookSecret() {
  if (typeof crypto.randomUUID === 'function') {
    return `whsec_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

function getEventUserId(event = {}) {
  return event.metadata?.userId || event.payload?.userId || event.payload?.user_id || null;
}

function buildDefaultPayload(event) {
  return {
    id: event.id,
    type: event.type,
    createdAt: event.occurredAt,
    data: event.payload,
    metadata: event.metadata || {}
  };
}

function buildPriceAlertSummary(event) {
  const data = event?.payload || {};
  const symbol = data.symbol || 'Unknown symbol';
  const action = data.alertType === 'below'
    ? 'dropped below your target'
    : data.alertType === 'change_percent'
      ? 'hit your change threshold'
      : 'moved above your target';

  return `Price alert triggered: ${symbol} ${action}`;
}

function buildPriceAlertFields(event) {
  const data = event?.payload || {};
  return [
    { label: 'Symbol', value: data.symbol || 'N/A' },
    { label: 'Alert Type', value: data.alertType || 'N/A' },
    { label: 'Current Price', value: formatCurrency(data.currentPrice) },
    { label: 'Target Price', value: formatCurrency(data.targetPrice) },
    { label: 'Observed Change', value: formatPercent(data.observedPercentChange) },
    { label: 'Threshold', value: formatPercent(data.changePercent) },
    { label: 'Triggered At', value: data.triggeredAt || event.occurredAt || new Date().toISOString() }
  ].filter((field) => field.value !== 'N/A');
}

const PRICE_ALERT_EVENT_TYPE = 'price_alert.triggered';

// Price alert destinations (Price Alerts page) are subscriptions to exactly the
// price alert event. Anything else is a v1 API subscription.
function isPriceAlertDestination(eventTypes) {
  return Array.isArray(eventTypes)
    && eventTypes.length === 1
    && eventTypes[0] === PRICE_ALERT_EVENT_TYPE;
}

// Slack/Discord reject empty text and non-string field values, so every
// generic field is stringified and blanks are dropped.
function fieldValue(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const joined = value.filter((item) => item !== null && item !== undefined && item !== '').join(', ');
    return joined || null;
  }
  if (typeof value === 'object') return null;
  const text = String(value).trim();
  return text ? text.slice(0, 1000) : null;
}

function compactFields(fields) {
  return fields
    .map((field) => ({ label: field.label, value: fieldValue(field.value) }))
    .filter((field) => field.value !== null && field.value !== 'N/A');
}

function humanizeEventType(type) {
  const text = String(type || 'event').replace(/[._]/g, ' ').trim();
  return text.replace(/\b\w/g, (char) => char.toUpperCase());
}

function pick(data, ...keys) {
  for (const key of keys) {
    if (data && data[key] !== undefined && data[key] !== null && data[key] !== '') return data[key];
  }
  return null;
}

function describeTradeEvent(event) {
  const data = event?.payload || {};
  const trade = data.trade && typeof data.trade === 'object' ? data.trade : {};
  const action = event.type === 'trade.created'
    ? 'created'
    : event.type === 'trade.deleted' ? 'deleted' : 'updated';
  const symbol = pick(trade, 'symbol');
  const side = pick(trade, 'side');
  const subject = [symbol, side].filter(Boolean).join(' ');
  const pnl = pick(trade, 'pnl');
  const currency = tradeBaseCurrency(trade);

  return {
    title: `Trade ${action.charAt(0).toUpperCase()}${action.slice(1)}${symbol ? `: ${symbol}` : ''}`,
    summary: subject ? `Trade ${action}: ${subject}` : `Trade ${action}`,
    fields: compactFields([
      { label: 'Symbol', value: symbol },
      { label: 'Side', value: side },
      { label: 'Quantity', value: pick(trade, 'quantity') },
      { label: 'Entry Price', value: pick(trade, 'entry_price', 'entryPrice') !== null ? formatCurrency(pick(trade, 'entry_price', 'entryPrice'), currency) : null },
      { label: 'Exit Price', value: pick(trade, 'exit_price', 'exitPrice') !== null ? formatCurrency(pick(trade, 'exit_price', 'exitPrice'), currency) : null },
      { label: 'P&L', value: pnl !== null ? formatCurrency(pnl, currency) : null },
      { label: 'Changed Fields', value: data.changedFields },
      { label: 'Bulk Change', value: data.bulk ? 'Yes' : null },
      { label: 'Trade ID', value: data.tradeId }
    ]),
    color: action === 'deleted' ? 15158332 : 3447003
  };
}

function describeImportEvent(event) {
  const data = event?.payload || {};
  const imported = Number.parseInt(data.imported, 10);
  const failed = data.status === 'failed';
  return {
    title: failed ? 'Import Failed' : 'Import Completed',
    summary: Number.isFinite(imported)
      ? `Import ${failed ? 'failed' : 'completed'}: ${imported} trade${imported === 1 ? '' : 's'} imported`
      : `Import ${failed ? 'failed' : 'completed'}`,
    fields: compactFields([
      { label: 'Broker', value: data.broker },
      { label: 'File', value: data.fileName },
      { label: 'Imported', value: data.imported },
      { label: 'Duplicates', value: data.duplicates },
      { label: 'Failed', value: data.failed },
      { label: 'Status', value: data.status }
    ]),
    color: failed ? 15158332 : 3066993
  };
}

function describeBrokerSyncEvent(event) {
  const data = event?.payload || {};
  const broker = data.brokerType ? String(data.brokerType).toUpperCase() : null;
  const imported = Number.parseInt(data.imported, 10);
  const failed = data.status === 'failed';
  const detail = Number.isFinite(imported) ? ` (${imported} imported)` : '';
  return {
    title: failed ? 'Broker Sync Failed' : 'Broker Sync Completed',
    summary: `Broker sync ${failed ? 'failed' : 'completed'}${broker ? `: ${broker}` : ''}${detail}`,
    fields: compactFields([
      { label: 'Broker', value: broker },
      { label: 'Sync Type', value: data.syncType },
      { label: 'Imported', value: data.imported },
      { label: 'Updated', value: pick(data, 'updated_count', 'updated') },
      { label: 'Duplicates', value: data.duplicates },
      { label: 'Skipped', value: data.skipped },
      { label: 'Failed', value: data.failed },
      { label: 'Status', value: data.status }
    ]),
    color: failed ? 15158332 : 3066993
  };
}

function describeEnrichmentEvent(event) {
  const data = event?.payload || {};
  const count = Number.parseInt(data.count ?? (Array.isArray(data.tradeIds) ? data.tradeIds.length : NaN), 10);
  return {
    title: 'Trade Enrichment Completed',
    summary: Number.isFinite(count)
      ? `Trade enrichment completed for ${count} trade${count === 1 ? '' : 's'}`
      : 'Trade enrichment completed',
    fields: compactFields([
      { label: 'Trades', value: Number.isFinite(count) ? count : null },
      { label: 'Trigger', value: data.trigger }
    ]),
    color: 3447003
  };
}

function describeTestEvent(event) {
  const data = event?.payload || {};
  return {
    title: 'Webhook Test',
    summary: data.message || 'This is a webhook test delivery from TradeTally.',
    fields: [],
    color: 3447003
  };
}

function describeGenericEvent(event) {
  const data = event?.payload && typeof event.payload === 'object' ? event.payload : {};
  const fields = compactFields(
    Object.entries(data)
      .filter(([key]) => !/secret|token|password/i.test(key))
      .slice(0, 10)
      .map(([key, value]) => ({ label: humanizeEventType(key.replace(/([a-z])([A-Z])/g, '$1 $2')), value }))
  );
  return {
    title: humanizeEventType(event?.type),
    summary: `TradeTally event: ${event?.type || 'unknown'}`,
    fields,
    color: 3447003
  };
}

const EVENT_DESCRIBERS = {
  'trade.created': describeTradeEvent,
  'trade.updated': describeTradeEvent,
  'trade.deleted': describeTradeEvent,
  'import.completed': describeImportEvent,
  'broker_sync.completed': describeBrokerSyncEvent,
  'enrichment.completed': describeEnrichmentEvent,
  'webhook.test': describeTestEvent
};

function describeEvent(event) {
  const describer = EVENT_DESCRIBERS[event?.type] || describeGenericEvent;
  const described = describer(event);
  const occurredAt = event?.occurredAt || new Date().toISOString();
  return {
    ...described,
    title: described.title.slice(0, 150),
    occurredAt,
    fields: [...described.fields, { label: 'Occurred At', value: occurredAt }]
  };
}

function formatPriceAlertSlackPayload(event) {
  const data = event?.payload || {};
  const detailLines = buildPriceAlertFields(event)
    .map((field) => `*${field.label}:* ${field.value}`)
    .join('\n');

  return {
    text: buildPriceAlertSummary(event),
    blocks: [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: `Price Alert: ${data.symbol || 'Unknown'}`
        }
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: data.message || buildPriceAlertSummary(event)
        }
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: detailLines
        }
      }
    ]
  };
}

function formatPriceAlertDiscordPayload(event) {
  const data = event?.payload || {};
  return {
    content: buildPriceAlertSummary(event),
    embeds: [
      {
        title: `Price Alert: ${data.symbol || 'Unknown'}`,
        description: data.message || buildPriceAlertSummary(event),
        color: data.alertType === 'below' ? 15158332 : 3066993,
        fields: buildPriceAlertFields(event).map((field) => ({
          name: field.label,
          value: field.value,
          inline: field.label !== 'Triggered At'
        })),
        timestamp: data.triggeredAt || event.occurredAt || new Date().toISOString()
      }
    ]
  };
}

function formatSlackPayload(event) {
  if (event?.type === PRICE_ALERT_EVENT_TYPE) {
    return formatPriceAlertSlackPayload(event);
  }

  const described = describeEvent(event);
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: described.title } },
    { type: 'section', text: { type: 'mrkdwn', text: described.summary } }
  ];
  const detailLines = described.fields
    .map((field) => `*${field.label}:* ${field.value}`)
    .join('\n');
  if (detailLines) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: detailLines } });
  }

  return { text: described.summary, blocks };
}

function formatDiscordPayload(event) {
  if (event?.type === PRICE_ALERT_EVENT_TYPE) {
    return formatPriceAlertDiscordPayload(event);
  }

  const described = describeEvent(event);
  return {
    content: described.summary,
    embeds: [
      {
        title: described.title,
        description: described.summary,
        color: described.color,
        fields: described.fields
          .filter((field) => field.label !== 'Occurred At')
          .map((field) => ({
            name: field.label,
            value: field.value,
            inline: true
          })),
        timestamp: described.occurredAt
      }
    ]
  };
}

function buildWebhookRequestBody(webhook, event) {
  const providerType = getProviderType(webhook);

  if (providerType === 'slack') {
    return formatSlackPayload(event);
  }

  if (providerType === 'discord') {
    return formatDiscordPayload(event);
  }

  return buildDefaultPayload(event);
}

class WebhookService {
  async listWebhooks(userId, { limit = 50, offset = 0, exactEventTypes = null } = {}) {
    const { rows, total } = await WebhookSubscription.listByUserId(userId, { limit, offset, exactEventTypes });
    return {
      webhooks: rows.map((row) => toSafeWebhook(row)),
      total
    };
  }

  async createWebhook(userId, payload = {}) {
    const eventValidation = validateEventTypes(payload.eventTypes || DEFAULT_EVENT_TYPES);
    if (!eventValidation.valid) {
      const error = new Error(`Invalid event types: ${eventValidation.invalid.join(', ')}`);
      error.code = 'INVALID_EVENT_TYPES';
      throw error;
    }

    await ensureValidatedOutboundUrl(payload.url, { mode: 'public' });
    const providerType = resolveProviderType(payload.url, payload.providerType);

    const created = await WebhookSubscription.create({
      userId,
      url: payload.url,
      providerType,
      description: payload.description || null,
      eventTypes: eventValidation.normalized.length > 0 ? eventValidation.normalized : [...DEFAULT_EVENT_TYPES],
      customHeaders: payload.customHeaders || {},
      isActive: payload.isActive !== false,
      secret: payload.secret || createWebhookSecret()
    });

    return toSafeWebhook(created, true);
  }

  async updateWebhook(userId, webhookId, payload = {}) {
    const updates = {};

    if (payload.url !== undefined) {
      await ensureValidatedOutboundUrl(payload.url, { mode: 'public' });
      updates.url = payload.url;
      // Re-derive the provider type from the (new) URL so a recognized
      // Slack/Discord host stays correctly typed regardless of selection.
      updates.providerType = resolveProviderType(payload.url, payload.providerType);
    } else if (payload.providerType !== undefined) {
      updates.providerType = validateProviderType(payload.providerType);
    }
    if (payload.description !== undefined) updates.description = payload.description;
    if (payload.isActive !== undefined) updates.isActive = payload.isActive;
    if (payload.customHeaders !== undefined) updates.customHeaders = payload.customHeaders;
    if (payload.secret !== undefined) updates.secret = payload.secret || createWebhookSecret();
    if (payload.rotateSecret === true && payload.secret === undefined) {
      updates.secret = createWebhookSecret();
    }

    if (payload.eventTypes !== undefined) {
      const eventValidation = validateEventTypes(payload.eventTypes);
      if (!eventValidation.valid) {
        const error = new Error(`Invalid event types: ${eventValidation.invalid.join(', ')}`);
        error.code = 'INVALID_EVENT_TYPES';
        throw error;
      }
      updates.eventTypes = eventValidation.normalized;
    }

    const updated = await WebhookSubscription.updateForUser(webhookId, userId, updates);
    if (!updated) return null;
    return toSafeWebhook(updated, Boolean(payload.rotateSecret));
  }

  async deleteWebhook(userId, webhookId) {
    return WebhookSubscription.deleteForUser(webhookId, userId);
  }

  async getWebhook(userId, webhookId) {
    const webhook = await WebhookSubscription.findByIdForUser(webhookId, userId);
    return toSafeWebhook(webhook);
  }

  async listDeliveries(userId, webhookId, { limit = 50, offset = 0 } = {}) {
    const { rows, total } = await WebhookSubscription.listDeliveriesForWebhook(userId, webhookId, { limit, offset });
    return {
      deliveries: rows.map((row) => ({
        id: row.id,
        webhookId: row.webhook_id,
        eventType: row.event_type,
        eventId: row.event_id,
        attempt: row.attempt,
        status: row.status,
        responseStatus: row.response_status,
        durationMs: row.duration_ms,
        errorMessage: row.error_message,
        createdAt: row.created_at,
        deliveredAt: row.delivered_at
      })),
      total
    };
  }

  async triggerTestDelivery(userId, webhookId) {
    const webhook = await WebhookSubscription.findByIdForUser(webhookId, userId);
    if (!webhook) return null;

    const now = new Date().toISOString();
    const shouldUsePriceAlertPayload = Array.isArray(webhook.event_types) && webhook.event_types.includes('price_alert.triggered');
    const testEvent = shouldUsePriceAlertPayload
      ? {
          id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
          type: 'price_alert.triggered',
          occurredAt: now,
          payload: {
            alertId: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
            userId,
            symbol: 'AAPL',
            alertType: 'above',
            currentPrice: 205.15,
            targetPrice: 200,
            changePercent: null,
            observedPercentChange: 3.42,
            message: 'AAPL has reached $205.15, which is above your target of $200.00',
            repeatEnabled: false,
            triggeredAt: now
          },
          metadata: {
            source: 'api.webhooks.test',
            isTest: true
          }
        }
      : {
          id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
          type: 'webhook.test',
          occurredAt: now,
          payload: {
            message: 'This is a webhook test delivery from TradeTally.',
            webhookId: webhook.id
          },
          metadata: {
            source: 'api.webhooks.test',
            isTest: true
          }
        };

    return this.deliverEventToWebhook(webhook, testEvent, { isTest: true });
  }

  async handleDomainEvent(event, { priceAlertDestinationsOnly = false } = {}) {
    const userId = getEventUserId(event);
    if (!userId) {
      // Without an owner the event cannot be routed safely; never broadcast it.
      logger.logWarn(`[WEBHOOK] Dropping ${event.type} event ${event.id}: no user id`);
      return { delivered: 0, failed: 0, skipped: 0 };
    }

    let subscriptions = await WebhookSubscription.listActiveByEventTypeForUser(event.type, userId);
    // With v1 webhooks off, only price alert destinations receive deliveries.
    if (priceAlertDestinationsOnly) {
      subscriptions = subscriptions.filter((subscription) => isPriceAlertDestination(subscription.event_types));
    }
    if (subscriptions.length === 0) {
      return { delivered: 0, failed: 0, skipped: 0 };
    }

    // Webhooks are Pro-only: a downgraded user's existing subscriptions stay
    // stored but stop receiving deliveries until they are Pro again.
    if (!(await TierService.isProUser(userId))) {
      return { delivered: 0, failed: 0, skipped: subscriptions.length };
    }

    let delivered = 0;
    let failed = 0;
    let skipped = 0;

    const results = await Promise.allSettled(
      subscriptions.map((subscription) => this.deliverEventToWebhook(subscription, event))
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value.status === 'delivered') delivered += 1;
        else if (result.value.status === 'failed') failed += 1;
        else skipped += 1;
      } else {
        failed += 1;
      }
    }

    return { delivered, failed, skipped };
  }

  async deliverEventToWebhook(webhook, event, { isTest = false } = {}) {
    if (!webhook.is_active) {
      return { status: 'skipped' };
    }

    const timeoutMs = Number.parseInt(process.env.WEBHOOK_TIMEOUT_MS || '10000', 10) || 10000;
    const failureThreshold = Number.parseInt(process.env.WEBHOOK_FAILURE_THRESHOLD || '5', 10) || 5;
    const createdAt = Date.now();
    const payload = buildWebhookRequestBody(webhook, event);
    const payloadText = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = crypto
      .createHmac('sha256', webhook.secret)
      .update(`${timestamp}.${payloadText}`)
      .digest('hex');

    const requestHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': 'TradeTally-Webhooks/1.0',
      'X-TradeTally-Event': event.type,
      'X-TradeTally-Timestamp': timestamp,
      'X-TradeTally-Signature': `sha256=${signature}`,
      ...(webhook.custom_headers || {})
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let responseStatus = null;
    let responseBody = null;
    let status = 'failed';
    let errorMessage = null;

    try {
      const response = await fetchWithValidatedRedirects(
        webhook.url,
        fetch,
        {
          method: 'POST',
          headers: requestHeaders,
          body: payloadText,
          signal: controller.signal
        },
        {
          mode: 'public',
          maxRedirects: 3
        }
      );

      responseStatus = response.status;
      responseBody = await response.text();
      status = response.ok ? 'delivered' : 'failed';
      if (!response.ok) {
        errorMessage = `Webhook endpoint responded with HTTP ${response.status}`;
      }
    } catch (error) {
      errorMessage = error.name === 'AbortError'
        ? `Webhook delivery timed out after ${timeoutMs}ms`
        : error.message;
      if (error instanceof OutboundUrlValidationError) {
        errorMessage = `Webhook delivery blocked: ${error.message}`;
      }
    } finally {
      clearTimeout(timer);
    }

    const durationMs = Date.now() - createdAt;
    const deliveredAt = status === 'delivered' ? new Date() : null;

    await WebhookSubscription.recordDelivery({
      webhookId: webhook.id,
      userId: webhook.user_id,
      eventType: event.type,
      eventId: event.id,
      attempt: 1,
      status,
      requestUrl: webhook.url,
      requestHeaders,
      requestBody: payload,
      responseStatus,
      responseBody,
      durationMs,
      errorMessage,
      deliveredAt
    });

    if (status === 'delivered') {
      await WebhookSubscription.updateForUser(webhook.id, webhook.user_id, {
        failureCount: 0,
        disabledAt: null,
        lastSuccessAt: new Date()
      });
    } else {
      const nextFailureCount = (webhook.failure_count || 0) + 1;
      const shouldDisable = !isTest && nextFailureCount >= failureThreshold;
      await WebhookSubscription.updateForUser(webhook.id, webhook.user_id, {
        failureCount: nextFailureCount,
        lastFailureAt: new Date(),
        isActive: shouldDisable ? false : webhook.is_active,
        disabledAt: shouldDisable ? new Date() : webhook.disabled_at
      });
    }

    return {
      status,
      responseStatus,
      durationMs,
      errorMessage
    };
  }
}

module.exports = {
  ALLOWED_EVENT_TYPES,
  ALLOWED_PROVIDER_TYPES,
  DEFAULT_EVENT_TYPES,
  DEFAULT_PROVIDER_TYPE,
  PRICE_ALERT_EVENT_TYPE,
  buildWebhookRequestBody,
  createWebhookSecret,
  formatDiscordPayload,
  formatSlackPayload,
  isPriceAlertDestination,
  validateProviderType,
  detectProviderTypeFromUrl,
  validateEventTypes,
  webhookService: new WebhookService()
};
