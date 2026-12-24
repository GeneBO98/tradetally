const {
  normalizeDelivery,
  parseBody,
  parseTimeMs,
  IntakeValidationError,
  MAX_ITEMS
} = require('../../../src/services/tradeIntake/payload');

function expectValidationError(fn, matcher) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(IntakeValidationError);
    if (matcher) matcher(error);
    return;
  }
  throw new Error('expected IntakeValidationError');
}

describe('trade intake payload normalization', () => {
  const { webhook_quantities } = require('../../../../tests/fixtures/trading-calculation-contracts.json');
  test.each(webhook_quantities)('validates $input before converting to a JS number', ({ input, expected }) => {
    for (const raw of [input, JSON.stringify(input)]) {
      const body = parseBody(`{"symbol":"AAPL","side":"long","qty":${raw},"entry_price":10,"entry_time":"2026-03-02T14:30:00Z"}`);
      if (expected === null) {
        expectValidationError(() => normalizeDelivery(body), error => {
          expect(error.details[0]).toMatchObject({ index: 0, field: 'quantity' });
        });
      } else {
        expect(normalizeDelivery(body)[0].quantity).toBe(expected);
      }
    }
  });

  test('rounds to the smallest stored quantity and rejects anything that rounds to zero', () => {
    const fill = { symbol: 'AAPL', action: 'buy', price: 100 };
    expect(normalizeDelivery({ ...fill, quantity: '0.000000005' })[0].quantity).toBe(1e-8);
    expectValidationError(() => normalizeDelivery({ ...fill, quantity: '0.000000004' }));
  });

  test('accepts a TradingView strategy alert body with string values', () => {
    const [item] = normalizeDelivery({
      symbol: 'NASDAQ:AAPL',
      action: 'BUY',
      quantity: '10',
      price: '189.25',
      time: '2026-03-02T14:30:00Z',
      orderId: 'Long Entry',
      prevMarketPosition: 'flat',
      tags: 'tv, breakout'
    });

    expect(item).toMatchObject({
      type: 'execution',
      symbol: 'AAPL',
      exchange: 'NASDAQ',
      instrumentType: 'stock',
      action: 'buy',
      quantity: 10,
      price: 189.25,
      time: '2026-03-02T14:30:00.000Z',
      orderId: 'Long Entry',
      prevMarketPosition: 'flat',
      tags: ['tv', 'breakout'],
      broker: 'webhook'
    });
    expect(item.key).toMatch(/^[0-9a-f]{64}$/);
  });

  test('infers futures, crypto and forex from TradingView tickers and exchanges', () => {
    const items = normalizeDelivery([
      { symbol: 'ES1!', exchange: 'CME_MINI', action: 'sell', quantity: 1, price: 5000, time: '2026-03-02T14:30:00Z' },
      { symbol: 'BTCUSDT', exchange: 'BINANCE', action: 'buy', quantity: '0.25', price: 60000, time: '2026-03-02T14:30:00Z' },
      { symbol: 'EURUSD', exchange: 'OANDA', action: 'buy', quantity: 1000, price: 1.08, time: '2026-03-02T14:30:00Z' },
      { symbol: 'SPY', exchange: 'AMEX', action: 'buy', quantity: 1, price: 500, time: '2026-03-02T14:30:00Z', instrumentType: 'futures' }
    ]);
    expect(items.map(item => item.instrumentType)).toEqual(['future', 'crypto', 'forex', 'future']);
  });

  test('tells CFDs from forex and records the currency they are quoted in', () => {
    const fill = { action: 'buy', quantity: 1, price: 100, time: '2026-03-02T14:30:00Z' };
    const items = normalizeDelivery([
      { ...fill, symbol: 'NAS100USD', exchange: 'OANDA' }, { ...fill, symbol: 'NAS100', exchange: 'BLACKBULL' },
      { ...fill, symbol: 'OANDA:DE30EUR' }, { ...fill, symbol: 'USDJPY', exchange: 'FX' },
      { ...fill, symbol: 'GOLD', exchange: 'TVC' }, { ...fill, symbol: 'GOLD', exchange: 'NYSE' },
      { ...fill, symbol: 'UK100', instrumentType: 'cfd', exchange: 'PEPPERSTONE' }
    ]);
    expect(items.map(item => [item.instrumentType, item.currency])).toEqual([
      ['cfd', null], ['cfd', null], ['cfd', 'EUR'], ['forex', 'JPY'], ['cfd', null], ['stock', null], ['cfd', 'GBP']]);
  });

  test('rejects Object.prototype member names as instrument types', () => {
    for (const instrumentType of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expectValidationError(
        () => normalizeDelivery({ symbol: 'AAPL', action: 'buy', quantity: 1, price: 1, time: '2026-03-02T14:30:00Z', instrumentType }),
        error => expect(error.details[0]).toMatchObject({ field: 'instrumentType' })
      );
    }
  });

  test('defaults the execution time to the receive time when omitted', () => {
    const [item] = normalizeDelivery(
      { symbol: 'MSFT', side: 'sell', qty: 5, price: 400 },
      { receivedAt: '2026-03-02T15:00:00.000Z' }
    );
    expect(item.time).toBe('2026-03-02T15:00:00.000Z');
  });

  test('parses ISO, zone-less, epoch seconds and epoch milliseconds as UTC', () => {
    expect(parseTimeMs('2026-03-02T14:30:00Z')).toBe(Date.UTC(2026, 2, 2, 14, 30));
    expect(parseTimeMs('2026-03-02 14:30:00')).toBe(Date.UTC(2026, 2, 2, 14, 30));
    expect(parseTimeMs(1772461800)).toBe(1772461800000);
    expect(parseTimeMs('1772461800000')).toBe(1772461800000);
    expect(parseTimeMs('yesterday')).toBeNull();
  });

  test('detects whole trades and normalizes side aliases', () => {
    const [item] = normalizeDelivery({
      symbol: 'TSLA',
      side: 'sell',
      quantity: 3,
      entry_price: '250',
      exit_price: '240',
      entry_time: '2026-03-02T14:30:00Z',
      exit_time: '2026-03-02T15:30:00Z',
      commission: '1.5',
      account: 12345
    });
    expect(item).toMatchObject({
      type: 'trade', side: 'short', entryPrice: 250, exitPrice: 240, commission: 1.5, account: '12345'
    });
  });

  test('accepts { items: [...] } batches and keeps item indexes', () => {
    const items = normalizeDelivery({ items: [
      { symbol: 'AAPL', action: 'buy', quantity: 1, price: 1, time: '2026-03-02T14:30:00Z' },
      { symbol: 'AAPL', action: 'sell', quantity: 1, price: 2, time: '2026-03-02T14:31:00Z' }
    ] });
    expect(items.map(item => item.index)).toEqual([0, 1]);
  });

  test('rejects the whole delivery and lists every problem', () => {
    expectValidationError(() => normalizeDelivery([
      { symbol: 'AAPL', action: 'buy', quantity: '{{strategy.order.contracts}}', price: 1 },
      { symbol: 'AAPL', action: 'long', quantity: 0, price: 'na' }
    ]), error => {
      expect(error.message).toBe('4 validation errors; nothing was saved');
      expect(error.details).toEqual(expect.arrayContaining([
        expect.objectContaining({ index: 0, field: 'quantity', message: expect.stringContaining('placeholder') }),
        expect.objectContaining({ index: 1, field: 'action', message: expect.stringContaining('"buy" or "sell"') }),
        expect.objectContaining({ index: 1, field: 'quantity', message: 'quantity must be greater than 0' }),
        expect.objectContaining({ index: 1, field: 'price', message: expect.stringContaining('must be a number') })
      ]));
    });
  });

  test('requires exit price and exit time together for trades', () => {
    expectValidationError(() => normalizeDelivery({
      type: 'trade', symbol: 'AAPL', side: 'long', quantity: 1, entryPrice: 10, entryTime: '2026-03-02T14:30:00Z', exitPrice: 11
    }), error => {
      expect(error.details[0]).toMatchObject({ field: 'exitTime' });
    });
  });

  test('rejects empty, oversized and non-object deliveries', () => {
    expectValidationError(() => normalizeDelivery([]));
    expectValidationError(() => normalizeDelivery('text'));
    const many = Array.from({ length: MAX_ITEMS + 1 }, () => ({ symbol: 'A', action: 'buy', quantity: 1, price: 1 }));
    expectValidationError(() => normalizeDelivery(many), error => {
      expect(error.message).toContain(`at most ${MAX_ITEMS} items`);
    });
  });

  test('rejects a zero execution price before anything is written', () => {
    expectValidationError(() => normalizeDelivery({ symbol: 'AAPL', action: 'buy', quantity: 1, price: '0' }), error => {
      expect(error.details[0]).toMatchObject({ field: 'price', message: 'price must be greater than 0' });
    });
  });

  test('rejects times far in the future', () => {
    expectValidationError(() => normalizeDelivery({
      symbol: 'AAPL', action: 'buy', quantity: 1, price: 1, time: '2099-01-01T00:00:00Z'
    }));
  });

  describe('idempotency keys', () => {
    const fill = { symbol: 'AAPL', action: 'buy', quantity: 1, price: 10, time: '2026-03-02T14:30:00Z' };

    test('an explicit id wins over economics', () => {
      const [a] = normalizeDelivery({ ...fill, id: 'fill-1' });
      const [b] = normalizeDelivery({ ...fill, id: 'fill-1', price: 11 });
      expect(a.key).toBe(b.key);
    });

    test('a repeated TradingView order id alone does not collapse different fills', () => {
      // {{strategy.order.id}} is the strategy.entry name and repeats on every signal.
      const [a] = normalizeDelivery({ ...fill, orderId: 'Long' });
      const [b] = normalizeDelivery({ ...fill, orderId: 'Long', time: '2026-03-03T14:30:00Z' });
      expect(a.key).not.toBe(b.key);
    });

    test('a shared trade id on fills is not an idempotency key', () => {
      const [entry] = normalizeDelivery({ ...fill, tradeId: 'pos-7' });
      const [exit] = normalizeDelivery({ ...fill, action: 'sell', price: 12, time: '2026-03-02T15:30:00Z', tradeId: 'pos-7' });
      expect(entry.externalId).toBeNull();
      expect(entry.key).not.toBe(exit.key);
      const [trade] = normalizeDelivery({ type: 'trade', symbol: 'AAPL', side: 'long', quantity: 1, entryPrice: 10, entryTime: '2026-03-02T14:30:00Z', tradeId: 'pos-7' });
      expect(trade.externalId).toBe('pos-7');
    });

    test('notes and tags do not change the fingerprint', () => {
      const [a] = normalizeDelivery({ ...fill, notes: 'one' });
      const [b] = normalizeDelivery({ ...fill, notes: 'two', tags: ['x'] });
      expect(a.key).toBe(b.key);
    });
  });

  describe('parseBody', () => {
    test('explains unquoted placeholders in non-JSON bodies', () => {
      expectValidationError(() => parseBody('{"price": {{strategy.order.price}}}'), error => {
        expect(error.message).toContain('not valid JSON');
        expect(error.message).toContain('placeholders');
      });
    });

    test('rejects an empty body', () => {
      expectValidationError(() => parseBody('  '), error => {
        expect(error.message).toContain('empty');
      });
    });
  });
});
