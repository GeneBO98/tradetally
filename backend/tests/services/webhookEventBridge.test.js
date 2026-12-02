jest.mock('../../src/services/webhookService', () => ({
  ALLOWED_EVENT_TYPES: Object.freeze([
    'trade.created',
    'trade.updated',
    'trade.deleted',
    'import.completed',
    'broker_sync.completed',
    'price_alert.triggered',
    'enrichment.completed'
  ]),
  PRICE_ALERT_EVENT_TYPE: 'price_alert.triggered',
  webhookService: { handleDomainEvent: jest.fn().mockResolvedValue({}) }
}));

const { publish } = require('../../src/events/domainEvents');
const { webhookService } = require('../../src/services/webhookService');
const bridge = require('../../src/services/webhookEventBridge');

describe('webhookEventBridge', () => {
  const originalFlag = process.env.ENABLE_V1_WEBHOOKS;

  beforeEach(() => {
    jest.clearAllMocks();
    bridge.stop();
  });

  afterAll(() => {
    bridge.stop();
    if (originalFlag === undefined) delete process.env.ENABLE_V1_WEBHOOKS;
    else process.env.ENABLE_V1_WEBHOOKS = originalFlag;
  });

  test('delivers price alerts to price alert destinations with ENABLE_V1_WEBHOOKS unset', async () => {
    delete process.env.ENABLE_V1_WEBHOOKS;
    bridge.start();

    await publish('price_alert.triggered', { symbol: 'AAPL' }, { userId: 'u-1' });
    await publish('trade.created', { tradeId: 't-1' }, { userId: 'u-1' });

    expect(webhookService.handleDomainEvent).toHaveBeenCalledTimes(1);
    expect(webhookService.handleDomainEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'price_alert.triggered' }),
      { priceAlertDestinationsOnly: true }
    );
  });

  test('forwards every v1 event type when ENABLE_V1_WEBHOOKS=true', async () => {
    process.env.ENABLE_V1_WEBHOOKS = 'true';
    bridge.start();

    await publish('price_alert.triggered', { symbol: 'AAPL' }, { userId: 'u-1' });
    await publish('trade.created', { tradeId: 't-1' }, { userId: 'u-1' });

    expect(webhookService.handleDomainEvent).toHaveBeenCalledTimes(2);
    expect(webhookService.handleDomainEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'trade.created' }),
      {}
    );
  });
});
