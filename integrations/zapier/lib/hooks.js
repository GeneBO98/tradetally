'use strict';

const crypto = require('crypto');
const { apiBase } = require('./config');
const { throwResponseError } = require('./middleware');

// How far X-TradeTally-Timestamp (Unix seconds, set when the delivery is sent)
// may be from Zapier's clock when perform runs. Older deliveries are halted so
// a captured request (for example from the deliveries log) can't be replayed
// later. TradeTally sends each delivery once, so one held in Zapier's queue
// past this window is lost; keep it well above normal queueing delay.
const SIGNATURE_TOLERANCE_SECONDS = 15 * 60;

// REST hook plumbing on top of TradeTally's outbound webhooks
// (backend/src/routes/v1/webhook.routes.js, backend/src/services/webhookService.js).
//
// Each Zap gets its own subscription for exactly one event type:
//   POST   /api/v1/webhooks       { url, providerType: 'custom', eventTypes: [type] }
//                                 -> 201 { webhook: { id, secret, ... } }
//   DELETE /api/v1/webhooks/:id   -> 200 { deleted: true } (404 if already gone)
//
// Deliveries are POSTed as JSON:
//   { id, type, createdAt, data, metadata }
// with headers X-TradeTally-Event, X-TradeTally-Timestamp and
// X-TradeTally-Signature: sha256=HMAC_SHA256(secret, `${timestamp}.${rawBody}`).

const performSubscribe = (eventType, description) => async (z, bundle) => {
  const response = await z.request({
    url: `${apiBase(bundle)}/webhooks`,
    method: 'POST',
    body: {
      url: bundle.targetUrl,
      providerType: 'custom',
      description: `Zapier: ${description}`.slice(0, 500),
      eventTypes: [eventType]
    }
  });

  const webhook = response.data && response.data.webhook;
  if (!webhook || !webhook.id) {
    throw new z.errors.Error('TradeTally did not return a webhook id for the new subscription.', 'SubscribeFailed', response.status);
  }

  // Without the secret no delivery could be verified (perform fails closed),
  // so don't leave a webhook behind that would only ever be halted.
  if (typeof webhook.secret !== 'string' || webhook.secret === '') {
    await z.request({
      url: `${apiBase(bundle)}/webhooks/${encodeURIComponent(webhook.id)}`,
      method: 'DELETE',
      skipThrowForStatus: true
    }).catch(() => null);
    throw new z.errors.Error(
      'TradeTally did not return a signing secret for the new subscription. Update your TradeTally server and turn the Zap on again.',
      'SubscribeFailed',
      response.status
    );
  }

  // Zapier stores this object and hands it back as bundle.subscribeData.
  // The secret lets perform() verify deliveries.
  return {
    id: webhook.id,
    secret: webhook.secret,
    eventType
  };
};

const performUnsubscribe = async (z, bundle) => {
  const id = bundle.subscribeData && bundle.subscribeData.id;
  if (!id) return { deleted: false };

  const response = await z.request({
    url: `${apiBase(bundle)}/webhooks/${encodeURIComponent(id)}`,
    method: 'DELETE',
    skipThrowForStatus: true
  });

  // Already removed in TradeTally (or auto-cleaned): nothing left to do.
  if (response.status === 404) return { deleted: false };
  throwResponseError(response, z);
  return response.data;
};

// Zapier passes inbound headers as "Http-X-Tradetally-Signature" style keys;
// match case-insensitively with or without the Http- prefix.
function findHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.toLowerCase().replace(/^http-/, '');
    if (normalized === wanted) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return null;
}

// true = valid signature with a fresh timestamp, false = anything else
// (wrong or missing signature, stale timestamp, no secret stored, or no raw
// request). perform() only accepts true.
function verifySignature(bundle, nowMs = Date.now()) {
  const secret = bundle.subscribeData && bundle.subscribeData.secret;
  const raw = bundle.rawRequest;
  if (!secret || !raw || typeof raw.content !== 'string') return false;

  const signature = findHeader(raw.headers, 'x-tradetally-signature');
  const timestamp = findHeader(raw.headers, 'x-tradetally-timestamp');
  if (!signature || !timestamp) return false;

  const expected = `sha256=${crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${raw.content}`)
    .digest('hex')}`;

  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  const sentAt = /^\d+$/.test(String(timestamp)) ? Number(timestamp) : NaN;
  return Number.isFinite(sentAt) && Math.abs(nowMs / 1000 - sentAt) <= SIGNATURE_TOLERANCE_SECONDS;
}

// Builds a REST hook trigger for one TradeTally event type.
//   normalize(z, bundle, event) -> object | null  (null drops the event)
//   performList(z, bundle)      -> array of objects shaped like normalize()'s output
function makeHookTrigger({
  key,
  noun,
  label,
  description,
  eventType,
  inputFields = [],
  normalize,
  performList,
  sample,
  outputFields
}) {
  const perform = async (z, bundle) => {
    // Fails closed: halted (not silently dropped) so a bad delivery shows up
    // in Zap history.
    if (verifySignature(bundle) !== true) {
      throw new z.errors.HaltedError(
        `Ignored a ${eventType} delivery: it was not signed with this Zap's webhook secret, or its X-TradeTally-Timestamp is too old.`
      );
    }

    // Use the exact bytes the signature covers, not Zapier's parsed copy.
    let event;
    try {
      event = JSON.parse(bundle.rawRequest.content);
    } catch (error) {
      event = null;
    }
    if (!event || typeof event !== 'object') {
      throw new z.errors.HaltedError(`Ignored a ${eventType} delivery: its body is not a JSON object.`);
    }

    // Test deliveries are ignored: POST /webhooks/:id/test sends type
    // webhook.test, or a fake AAPL price_alert.triggered flagged
    // metadata.isTest. Unexpected event types are ignored too.
    if (event.type !== eventType || (event.metadata && event.metadata.isTest === true)) {
      return [];
    }

    const item = await normalize(z, bundle, event);
    return item ? [item] : [];
  };

  return {
    key,
    noun,
    display: {
      label,
      description
    },
    operation: {
      type: 'hook',
      inputFields,
      performSubscribe: performSubscribe(eventType, label),
      performUnsubscribe,
      perform,
      performList,
      sample,
      outputFields
    }
  };
}

module.exports = {
  SIGNATURE_TOLERANCE_SECONDS,
  findHeader,
  makeHookTrigger,
  performSubscribe,
  performUnsubscribe,
  verifySignature
};
