jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  error: jest.fn()
}));

const { FinnhubStreamService } = require('../../src/services/finnhubStreamService');

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    FakeSocket.instances.push(this);
  }
  send(payload) { this.sent.push(JSON.parse(payload)); }
  close() { this.closed = true; }
  open() { this.onopen?.(); }
  message(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  drop(code = 1006) { this.onclose?.({ code }); }
}
FakeSocket.instances = [];

describe('FinnhubStreamService', () => {
  const env = { ...process.env };
  let clock;
  let stream;

  beforeEach(() => {
    jest.useFakeTimers();
    FakeSocket.instances = [];
    process.env.FINNHUB_WEBSOCKET_ENABLED = 'true';
    process.env.FINNHUB_API_KEY = 'test-key';
    process.env.FINNHUB_WEBSOCKET_MAX_SYMBOLS = '2';
    delete process.env.MARKET_DATA_PROVIDER;
    clock = 1_000_000;
    stream = new FinnhubStreamService({ WebSocketImpl: FakeSocket, now: () => clock });
  });

  afterEach(() => {
    stream.stop();
    jest.useRealTimers();
    process.env = { ...env };
  });

  test('is off unless explicitly enabled, and off for the FMP provider', () => {
    delete process.env.FINNHUB_WEBSOCKET_ENABLED;
    expect(stream.isEnabled()).toBe(false);
    expect(stream.start()).toBe(false);

    process.env.FINNHUB_WEBSOCKET_ENABLED = 'true';
    process.env.MARKET_DATA_PROVIDER = 'fmp';
    expect(stream.isEnabled()).toBe(false);
  });

  test('subscribes the first N symbols and diffs later changes', () => {
    stream.start();
    const socket = FakeSocket.instances[0];
    expect(stream.setSymbols(['aapl', 'MSFT', 'NVDA'])).toEqual(['AAPL', 'MSFT']);
    expect(socket.sent).toEqual([]); // not connected yet

    socket.open();
    expect(socket.sent).toEqual([
      { type: 'subscribe', symbol: 'AAPL' },
      { type: 'subscribe', symbol: 'MSFT' }
    ]);

    socket.sent = [];
    stream.setSymbols(['MSFT', 'TSLA']);
    expect(socket.sent).toEqual([
      { type: 'unsubscribe', symbol: 'AAPL' },
      { type: 'subscribe', symbol: 'TSLA' }
    ]);
  });

  test('keeps the latest trade per symbol and reports coverage by recent trades', () => {
    stream.start();
    const socket = FakeSocket.instances[0];
    stream.setSymbols(['AAPL', 'MSFT']);
    socket.open();

    socket.message({ type: 'trade', data: [
      { s: 'AAPL', p: 200, t: 2 },
      { s: 'AAPL', p: 199, t: 1 },
      { s: 'NVDA', p: 10, t: 3 } // not subscribed
    ] });

    expect(stream.isCovered('AAPL', 60_000)).toBe(true);
    expect(stream.isCovered('MSFT', 60_000)).toBe(false);
    expect([...stream.drainTrades()]).toEqual([['AAPL', { price: 200, time: 2 }]]);
    expect(stream.drainTrades().size).toBe(0);

    clock += 61_000;
    expect(stream.isCovered('AAPL', 60_000)).toBe(false);
  });

  test('reconnects with backoff after a drop and resubscribes', () => {
    stream.start();
    stream.setSymbols(['AAPL']);
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].message({ type: 'trade', data: [{ s: 'AAPL', p: 1, t: 1 }] });

    FakeSocket.instances[0].drop();
    expect(stream.isConnected()).toBe(false);
    expect(stream.isCovered('AAPL', 60_000)).toBe(false);

    jest.advanceTimersByTime(1000);
    const second = FakeSocket.instances[1];
    second.open();
    expect(second.sent).toEqual([{ type: 'subscribe', symbol: 'AAPL' }]);
  });

  test('drops a silent connection', () => {
    stream.start();
    FakeSocket.instances[0].open();
    clock += 3 * 60 * 1000;
    jest.advanceTimersByTime(30_000);

    expect(FakeSocket.instances[0].closed).toBe(true);
    jest.advanceTimersByTime(1000);
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
