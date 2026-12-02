const { subscribe } = require('../events/domainEvents');
const { webhookService, ALLOWED_EVENT_TYPES, PRICE_ALERT_EVENT_TYPE } = require('./webhookService');
const logger = require('../utils/logger');

function v1WebhooksEnabled() {
  return process.env.ENABLE_V1_WEBHOOKS === 'true';
}

// Routes in-process domain events to user webhook subscriptions.
//
// Two features share webhook_subscriptions:
// - Price alert destinations (Price Alerts page, /api/price-alerts/webhooks).
//   Always available to Pro users, so they must deliver under the default
//   config.
// - v1 API webhook subscriptions (/api/v1/webhooks, Zapier triggers). Gated by
//   ENABLE_V1_WEBHOOKS, like their routes.
// With the flag off the bridge only forwards price alerts, and only to price
// alert destinations, so subscriptions created while the flag was on stay
// quiet.
class WebhookEventBridge {
  constructor() {
    this.initialized = false;
    this.unsubscribeHandlers = [];
  }

  start({ v1Enabled = v1WebhooksEnabled() } = {}) {
    if (this.initialized) {
      return;
    }

    const eventTypes = v1Enabled ? ALLOWED_EVENT_TYPES : [PRICE_ALERT_EVENT_TYPE];
    const deliveryOptions = v1Enabled ? {} : { priceAlertDestinationsOnly: true };

    for (const eventType of eventTypes) {
      const unsubscribe = subscribe(eventType, async (event) => {
        try {
          await webhookService.handleDomainEvent(event, deliveryOptions);
        } catch (error) {
          logger.logError(`Webhook event bridge failed for ${eventType}: ${error.message}`);
        }
      });

      this.unsubscribeHandlers.push(unsubscribe);
    }

    this.initialized = true;
    logger.info(v1Enabled
      ? '[WEBHOOK-BRIDGE] Started domain event bridge (price alerts + v1 webhooks)'
      : '[WEBHOOK-BRIDGE] Started domain event bridge (price alert destinations only; set ENABLE_V1_WEBHOOKS=true for v1 webhooks)');
  }

  stop() {
    if (!this.initialized) {
      return;
    }

    for (const unsubscribe of this.unsubscribeHandlers) {
      try {
        unsubscribe();
      } catch (error) {
        logger.logError(`[WEBHOOK-BRIDGE] Failed to unsubscribe handler: ${error.message}`);
      }
    }

    this.unsubscribeHandlers = [];
    this.initialized = false;
    logger.info('[WEBHOOK-BRIDGE] Stopped domain event bridge');
  }
}

module.exports = new WebhookEventBridge();
