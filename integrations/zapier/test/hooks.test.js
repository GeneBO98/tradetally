'use strict';

const crypto = require('crypto');
const zapier = require('zapier-platform-core');
const App = require('../index');
const { SIGNATURE_TOLERANCE_SECONDS, findHeader, verifySignature } = require('../lib/hooks');
const { SECRET, api, authData, delivery, parseAppError, v1Error } = require('./helpers');

const appTester = zapier.createAppTester(App);
const TARGET = 'https://hooks.zapier.com/hooks/standard/123/abc/';

const trade = {
  id: '3f6f1c52-8d1e-4c3b-9a65-2b7c1e0d4a11',
  symbol: 'TSLA',
  side: 'short',
  quantity: 10,
  entry_price: 250,
  exit_price: 240,
  trade_date: '2026-11-20',
  pnl: 100
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

const event = (type, data) => ({
  id: 'evt-1',
  type,
  createdAt: '2026-11-20T19:10:02.000Z',
  data,
  metadata: { source: 'api.v1.trades' }
});

describe('REST hook subscribe/unsubscribe', () => {
  it('subscribes one webhook per event type and keeps id + secret', async () => {
    let sentBody;
    api()
      .post('/api/v1/webhooks', (body) => {
        sentBody = body;
        return true;
      })
      .reply(201, { webhook: { id: 'wh_1', secret: SECRET, eventTypes: ['trade.created'] } });

    const result = await appTester(App.triggers.new_trade.operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    });

    expect(sentBody).toEqual({
      url: TARGET,
      providerType: 'custom',
      description: 'Zapier: New Trade',
      eventTypes: ['trade.created']
    });
    expect(result).toEqual({ id: 'wh_1', secret: SECRET, eventType: 'trade.created' });
  });

  it.each([
    ['trade_updated', 'trade.updated'],
    ['import_completed', 'import.completed'],
    ['broker_sync_completed', 'broker_sync.completed'],
    ['price_alert_triggered', 'price_alert.triggered']
  ])('%s subscribes to %s', async (key, eventType) => {
    api()
      .post('/api/v1/webhooks', (body) => body.eventTypes.length === 1 && body.eventTypes[0] === eventType)
      .reply(201, { webhook: { id: 'wh_2', secret: SECRET } });

    const result = await appTester(App.triggers[key].operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    });
    expect(result.eventType).toBe(eventType);
  });

  it('refuses a subscription without a signing secret and removes the webhook', async () => {
    api().post('/api/v1/webhooks').reply(201, { webhook: { id: 'wh_nosecret' } });
    api().delete('/api/v1/webhooks/wh_nosecret').reply(200, { deleted: true });

    const error = await appTester(App.triggers.new_trade.operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'SubscribeFailed' });
  });

  it('explains a missing write scope on subscribe (envelope as the backend sends it today, no details)', async () => {
    api().post('/api/v1/webhooks').reply(403, v1Error('INSUFFICIENT_SCOPE', 'Missing required scope: trades:write'));

    const error = await appTester(App.triggers.new_trade.operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'INSUFFICIENT_SCOPE', status: 403 });
    expect(parseAppError(error).message).toMatch(/missing a permission\. Create a key with read and write permission/);
  });

  it('explains a missing write scope on subscribe', async () => {
    api()
      .post('/api/v1/webhooks')
      .reply(403, v1Error('INSUFFICIENT_SCOPE', 'Missing required scope: trades:write', { requiredScope: 'trades:write' }));

    const error = await appTester(App.triggers.new_trade.operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'INSUFFICIENT_SCOPE', status: 403 });
  });

  it('surfaces a subscribe failure (webhooks API unavailable)', async () => {
    api().post('/api/v1/webhooks').reply(401, v1Error('UNAUTHORIZED', 'Please authenticate'));

    const error = await appTester(App.triggers.new_trade.operation.performSubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      inputData: {}
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
  });

  it('unsubscribes by webhook id', async () => {
    api().delete('/api/v1/webhooks/wh_1').reply(200, { deleted: true, message: 'Webhook deleted successfully' });

    const result = await appTester(App.triggers.new_trade.operation.performUnsubscribe, {
      authData: authData(),
      targetUrl: TARGET,
      subscribeData: { id: 'wh_1', secret: SECRET }
    });
    expect(result.deleted).toBe(true);
  });

  it('treats an already-deleted webhook as unsubscribed', async () => {
    api().delete('/api/v1/webhooks/wh_gone').reply(404, v1Error('NOT_FOUND', 'Webhook not found'));

    const result = await appTester(App.triggers.new_trade.operation.performUnsubscribe, {
      authData: authData(),
      subscribeData: { id: 'wh_gone' }
    });
    expect(result).toEqual({ deleted: false });
  });

  it('asks to reconnect when unsubscribe hits a revoked key', async () => {
    api().delete('/api/v1/webhooks/wh_1').reply(401, v1Error('API_KEY_INACTIVE', 'API key is inactive'));

    const error = await appTester(App.triggers.new_trade.operation.performUnsubscribe, {
      authData: authData(),
      subscribeData: { id: 'wh_1' }
    }).catch((e) => e);
    expect(error.name).toBe('ExpiredAuthError');
  });

  it('still fails unsubscribe on server errors', async () => {
    api().delete('/api/v1/webhooks/wh_1').reply(500, v1Error('INTERNAL', 'boom'));

    await expect(
      appTester(App.triggers.new_trade.operation.performUnsubscribe, {
        authData: authData(),
        subscribeData: { id: 'wh_1' }
      })
    ).rejects.toThrow();
  });
});

describe('trade hook perform', () => {
  it('returns the trade from the delivery with event identifiers', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    const results = await appTester(App.triggers.new_trade.operation.perform, {
      authData: authData(),
      ...delivery(body)
    });

    expect(results).toEqual([{ ...trade, event_id: 'evt-1', event_created_at: '2026-11-20T19:10:02.000Z' }]);
  });

  it('fetches the trade when the event only carries tradeId (bulk edits)', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(200, { trade });

    const body = event('trade.updated', { tradeId: trade.id, bulk: true, changedFields: ['tags'] });
    const results = await appTester(App.triggers.trade_updated.operation.perform, {
      authData: authData(),
      ...delivery(body)
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: trade.id, symbol: 'TSLA', event_id: 'evt-1' });
  });

  it('keys Trade Updated on trade id + event id so repeat edits are not deduplicated away', () => {
    const primaryKeys = (trigger) => trigger.operation.outputFields
      .filter((field) => field.primary)
      .map((field) => field.key);
    expect(primaryKeys(App.triggers.trade_updated)).toEqual(['id', 'event_id']);
    // A trade is created once, so New Trade keeps Zapier's default `id` key.
    expect(primaryKeys(App.triggers.new_trade)).toEqual([]);
  });

  it('skips a trade that was deleted before Zapier ran', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(404, v1Error('NOT_FOUND', 'Trade not found'));

    const results = await appTester(App.triggers.trade_updated.operation.perform, {
      authData: authData(),
      ...delivery(event('trade.updated', { tradeId: trade.id }))
    });
    expect(results).toEqual([]);
  });

  it('surfaces a revoked key while fetching an ID-only trade instead of dropping the event', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(401, v1Error('API_KEY_EXPIRED', 'API key has expired'));

    const error = await appTester(App.triggers.trade_updated.operation.perform, {
      authData: authData(),
      ...delivery(event('trade.updated', { tradeId: trade.id }))
    }).catch((e) => e);
    expect(error.name).toBe('ExpiredAuthError');
  });

  it('surfaces a 400 while fetching an ID-only trade instead of dropping the event', async () => {
    api().get(`/api/v1/trades/${trade.id}`).reply(400, v1Error('BAD_REQUEST', 'Invalid trade ID format'));

    const error = await appTester(App.triggers.trade_updated.operation.perform, {
      authData: authData(),
      ...delivery(event('trade.updated', { tradeId: trade.id }))
    }).catch((e) => e);
    expect(parseAppError(error)).toMatchObject({ code: 'BAD_REQUEST', status: 400 });
  });

  it('ignores test deliveries and other event types', async () => {
    const results = await appTester(App.triggers.new_trade.operation.perform, {
      authData: authData(),
      ...delivery({ id: 'evt-t', type: 'webhook.test', data: { message: 'hi' } })
    });
    expect(results).toEqual([]);
  });

  it('halts an unsigned delivery (fails closed)', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    const { rawRequest } = delivery(body);
    delete rawRequest.headers['Http-X-Tradetally-Signature'];

    await expect(
      appTester(App.triggers.new_trade.operation.perform, {
        authData: authData(),
        subscribeData: { id: 'wh_1', secret: SECRET },
        cleanedRequest: body,
        rawRequest
      })
    ).rejects.toMatchObject({ name: 'HaltedError' });
  });

  it('halts a delivery when no secret was stored at subscribe time', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    await expect(
      appTester(App.triggers.new_trade.operation.perform, {
        authData: authData(),
        ...delivery(body),
        subscribeData: { id: 'wh_1', secret: null }
      })
    ).rejects.toMatchObject({ name: 'HaltedError' });
  });

  it('halts a delivery without the raw request', async () => {
    await expect(
      appTester(App.triggers.new_trade.operation.perform, {
        authData: authData(),
        subscribeData: { id: 'wh_1', secret: SECRET },
        cleanedRequest: event('trade.created', { tradeId: trade.id, trade })
      })
    ).rejects.toMatchObject({ name: 'HaltedError' });
  });

  it('halts a replayed delivery whose timestamp is outside the window', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    await expect(
      appTester(App.triggers.new_trade.operation.perform, {
        authData: authData(),
        ...delivery(body, { timestamp: nowSeconds() - SIGNATURE_TOLERANCE_SECONDS - 60 })
      })
    ).rejects.toMatchObject({ name: 'HaltedError' });
  });

  it('uses the signed raw body, not a different parsed copy', async () => {
    const signed = event('trade.created', { tradeId: trade.id, trade });
    const forged = event('trade.created', { tradeId: trade.id, trade: { ...trade, symbol: 'GME' } });
    const results = await appTester(App.triggers.new_trade.operation.perform, {
      authData: authData(),
      ...delivery(signed),
      cleanedRequest: forged
    });
    expect(results[0].symbol).toBe('TSLA');
  });

  it('halts a delivery whose signature does not match', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    const error = await appTester(App.triggers.new_trade.operation.perform, {
      authData: authData(),
      ...delivery(body, { tamper: true })
    }).catch((e) => e);

    expect(error.name).toBe('HaltedError');
  });

  it('halts a delivery signed with a different secret', async () => {
    const body = event('trade.created', { tradeId: trade.id, trade });
    await expect(
      appTester(App.triggers.new_trade.operation.perform, {
        authData: authData(),
        ...delivery(body, { secret: 'whsec_other' })
      })
    ).rejects.toMatchObject({ name: 'HaltedError' });
  });

  it('lists recent trades for the Zap editor', async () => {
    api().get('/api/v1/trades/recent').query({ limit: 3 }).reply(200, { data: [trade], pagination: {} });

    const results = await appTester(App.triggers.new_trade.operation.performList, {
      authData: authData(),
      meta: { limit: 3 }
    });
    expect(results).toEqual([{ ...trade, event_id: null, event_created_at: null }]);
  });
});

describe('signature helpers', () => {
  it('finds headers with or without the Http- prefix, any case', () => {
    expect(findHeader({ 'Http-X-Tradetally-Signature': 'a' }, 'x-tradetally-signature')).toBe('a');
    expect(findHeader({ 'x-tradetally-signature': ['b'] }, 'X-TradeTally-Signature')).toBe('b');
    expect(findHeader({}, 'x-tradetally-signature')).toBeNull();
  });

  it('fails closed without a stored secret or raw request', () => {
    expect(verifySignature({ subscribeData: {}, rawRequest: { content: '{}' } })).toBe(false);
    expect(verifySignature({ subscribeData: { secret: SECRET } })).toBe(false);
  });

  it('accepts a timestamp inside the window on either side and rejects one outside', () => {
    const body = { type: 'trade.created' };
    const at = (offset) => verifySignature(delivery(body, { timestamp: nowSeconds() + offset }));
    expect(at(0)).toBe(true);
    expect(at(-(SIGNATURE_TOLERANCE_SECONDS - 30))).toBe(true);
    expect(at(SIGNATURE_TOLERANCE_SECONDS - 30)).toBe(true);
    expect(at(-(SIGNATURE_TOLERANCE_SECONDS + 30))).toBe(false);
    expect(at(SIGNATURE_TOLERANCE_SECONDS + 30)).toBe(false);
    expect(verifySignature(delivery(body, { timestamp: '2026-11-20T19:10:02Z' }))).toBe(false);
  });

  it('matches the backend signing scheme byte for byte', () => {
    const content = '{"id":"evt-1","type":"trade.created"}';
    const ts = String(nowSeconds());
    const sig = crypto.createHmac('sha256', SECRET).update(`${ts}.${content}`).digest('hex');
    expect(verifySignature({
      subscribeData: { secret: SECRET },
      rawRequest: {
        content,
        headers: { 'Http-X-Tradetally-Timestamp': ts, 'Http-X-Tradetally-Signature': `sha256=${sig}` }
      }
    })).toBe(true);
  });

  it('rejects a raw request that has no signature headers', () => {
    expect(verifySignature({ subscribeData: { secret: SECRET }, rawRequest: { content: '{}', headers: {} } })).toBe(false);
  });
});
