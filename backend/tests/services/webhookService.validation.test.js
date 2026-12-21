const {
  buildWebhookRequestBody,
  createWebhookSecret,
  formatDiscordPayload,
  formatSlackPayload,
  validateEventTypes,
  validateProviderType,
  detectProviderTypeFromUrl
} = require('../../src/services/webhookService');

describe('webhook service validation helpers', () => {
  test('createWebhookSecret returns expected prefix', () => {
    const secret = createWebhookSecret();
    expect(secret.startsWith('whsec_')).toBe(true);
    expect(secret.length).toBeGreaterThan(20);
  });

  test('validateEventTypes accepts supported event types', () => {
    const result = validateEventTypes(['trade.created', 'trade.updated']);
    expect(result.valid).toBe(true);
    expect(result.invalid).toEqual([]);
  });

  test('validateEventTypes rejects unsupported event types', () => {
    const result = validateEventTypes(['trade.created', 'unsupported.event']);
    expect(result.valid).toBe(false);
    expect(result.invalid).toEqual(['unsupported.event']);
  });

  test('validateProviderType accepts supported provider types', () => {
    expect(validateProviderType('slack')).toBe('slack');
    expect(validateProviderType('DISCORD')).toBe('discord');
    expect(validateProviderType()).toBe('custom');
  });

  test('detectProviderTypeFromUrl infers Slack/Discord from the host', () => {
    expect(detectProviderTypeFromUrl('https://discord.com/api/webhooks/1/abc')).toBe('discord');
    expect(detectProviderTypeFromUrl('https://canary.discord.com/api/webhooks/1/abc')).toBe('discord');
    expect(detectProviderTypeFromUrl('https://discordapp.com/api/webhooks/1/abc')).toBe('discord');
    expect(detectProviderTypeFromUrl('https://hooks.slack.com/services/T/B/x')).toBe('slack');
    expect(detectProviderTypeFromUrl('https://example.com/webhooks/price-alerts')).toBeNull();
    expect(detectProviderTypeFromUrl('not a url')).toBeNull();
  });

  test('validateProviderType rejects unsupported provider types', () => {
    expect(() => validateProviderType('teams')).toThrow(/Invalid provider type/i);
  });

  test('formatSlackPayload builds a Slack-friendly message for price alerts', () => {
    const payload = formatSlackPayload({
      type: 'price_alert.triggered',
      occurredAt: '2026-04-23T15:00:00.000Z',
      payload: {
        symbol: 'AAPL',
        alertType: 'above',
        currentPrice: 205.15,
        targetPrice: 200,
        message: 'AAPL has reached $205.15, which is above your target of $200.00',
        triggeredAt: '2026-04-23T15:00:00.000Z'
      }
    });

    expect(payload.text).toContain('Price alert triggered');
    expect(payload.blocks[0].text.text).toContain('AAPL');
    expect(payload.blocks[1].text.text).toContain('above your target');
  });

  test('formatDiscordPayload builds a Discord embed for price alerts', () => {
    const payload = formatDiscordPayload({
      type: 'price_alert.triggered',
      occurredAt: '2026-04-23T15:00:00.000Z',
      payload: {
        symbol: 'TSLA',
        alertType: 'below',
        currentPrice: 150.12,
        targetPrice: 155,
        message: 'TSLA has dropped to $150.12, which is below your target of $155.00',
        triggeredAt: '2026-04-23T15:00:00.000Z'
      }
    });

    expect(payload.content).toContain('TSLA');
    expect(payload.embeds[0].title).toContain('TSLA');
    expect(payload.embeds[0].fields.some((field) => field.name === 'Current Price')).toBe(true);
  });

  test('buildWebhookRequestBody preserves the default signed envelope for custom webhooks', () => {
    const body = buildWebhookRequestBody(
      { provider_type: 'custom' },
      {
        id: 'evt-1',
        type: 'price_alert.triggered',
        occurredAt: '2026-04-23T15:00:00.000Z',
        payload: { symbol: 'MSFT' },
        metadata: { source: 'test' }
      }
    );

    expect(body).toEqual({
      id: 'evt-1',
      type: 'price_alert.triggered',
      createdAt: '2026-04-23T15:00:00.000Z',
      data: { symbol: 'MSFT' },
      metadata: { source: 'test' }
    });
  });

  describe('non price alert events', () => {
    const tradeEvent = {
      id: 'evt-trade',
      type: 'trade.created',
      occurredAt: '2026-04-23T15:00:00.000Z',
      payload: {
        tradeId: 't-1',
        trade: { symbol: 'NVDA', side: 'long', quantity: 10, entry_price: 120.5, pnl: 42 }
      }
    };

    test.each([
      ['trade.created', tradeEvent.payload, /Trade created: NVDA long/],
      ['trade.updated', { tradeId: 't-2', bulk: true, changedFields: ['tags'] }, /Trade updated/],
      ['trade.deleted', { tradeId: 't-3' }, /Trade deleted/],
      ['import.completed', { importId: 'i-1', broker: 'schwab', fileName: 'x.csv', imported: 12, failed: 0, duplicates: 3, status: 'completed' }, /Import completed: 12 trades imported/],
      ['broker_sync.completed', { connectionId: 'c-1', brokerType: 'ibkr', syncType: 'manual', status: 'completed', imported: 4 }, /Broker sync completed: IBKR \(4 imported\)/],
      ['enrichment.completed', { tradeIds: ['a', 'b'], count: 2, trigger: 'jobs_finished' }, /Trade enrichment completed for 2 trades/],
      ['webhook.test', { message: 'This is a webhook test delivery from TradeTally.' }, /webhook test delivery/],
      ['something.new', { foo: 'bar', nested: { a: 1 } }, /TradeTally event: something.new/]
    ])('%s gets its own Slack and Discord summary', (type, payload, summary) => {
      const event = { id: `evt-${type}`, type, occurredAt: '2026-04-23T15:00:00.000Z', payload };
      const slack = formatSlackPayload(event);
      const discord = formatDiscordPayload(event);

      expect(slack.text).toMatch(summary);
      expect(slack.text).not.toMatch(/Price alert/i);
      expect(discord.content).toMatch(summary);
      expect(discord.embeds[0].title).not.toMatch(/Price Alert/i);

      // Slack rejects empty section text; Discord rejects empty or
      // non-string field values.
      for (const block of slack.blocks) {
        expect(typeof block.text.text).toBe('string');
        expect(block.text.text.length).toBeGreaterThan(0);
      }
      for (const field of discord.embeds[0].fields) {
        expect(typeof field.value).toBe('string');
        expect(field.value.length).toBeGreaterThan(0);
      }
    });

    test('trade events include trade details when present', () => {
      const discord = formatDiscordPayload(tradeEvent);
      const fields = Object.fromEntries(discord.embeds[0].fields.map((field) => [field.name, field.value]));
      expect(fields).toMatchObject({ Symbol: 'NVDA', Side: 'long', Quantity: '10', 'Entry Price': '$120.50', 'P&L': '$42.00' });
    });
  });

  test("trade messages use the currency the trade's amounts are stored in", () => {
    const fieldsFor = (trade) => {
      const payload = formatDiscordPayload({ type: 'trade.updated', payload: { trade } });
      return Object.fromEntries(payload.embeds[0].fields.map((field) => [field.name, field.value]));
    };
    const native = { symbol: 'SAP', side: 'long', entry_price: '120.5', exit_price: '110', pnl: '-42', original_currency: 'EUR' };

    expect(fieldsFor(native)).toMatchObject({ 'Entry Price': '\u20ac120.50', 'Exit Price': '\u20ac110.00', 'P&L': '-\u20ac42.00' });
    // Converted to USD at import, so the stored figures are dollars.
    expect(fieldsFor({ ...native, original_entry_price_currency: '111' })).toMatchObject({ 'Entry Price': '$120.50', 'P&L': '-$42.00' });
  });
});
