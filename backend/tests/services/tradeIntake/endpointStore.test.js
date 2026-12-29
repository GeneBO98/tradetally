jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));

const db = require('../../../src/config/database');
const { recordDelivery } = require('../../../src/services/tradeIntake/endpointStore');

const ERROR_MESSAGE = 7;
const RESULTS = 8;

async function deliver(delivery) {
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [], rowCount: 0 });
  await recordDelivery(42, { statusCode: 200, ...delivery });
  const [sql, params] = db.query.mock.calls[0];
  expect(sql).toMatch(/INSERT INTO trade_intake_deliveries/);
  return {
    params,
    results: JSON.parse(params[RESULTS]),
    errorMessage: params[ERROR_MESSAGE]
  };
}

function expectWellFormed(text) {
  expect(() => encodeURIComponent(text)).not.toThrow();
}

describe('recordDelivery text limits', () => {
  test('keeps a surrogate pair that fits in full inside a result error', async () => {
    const { results } = await deliver({ results: [{ index: 0, status: 'failed', error: `${'a'.repeat(197)}😀tail` }] });
    expect(results[0].error).toBe(`${'a'.repeat(197)}😀…`);
    expectWellFormed(results[0].error);
  });

  test('drops a split surrogate pair from a result error instead of leaving it lone', async () => {
    const { results } = await deliver({ results: [{ index: 0, status: 'failed', error: `${'a'.repeat(198)}😀tail` }] });
    expect(results[0].error).toBe(`${'a'.repeat(198)}…`);
    expectWellFormed(results[0].error);
  });

  test('keeps a surrogate pair that fits in full inside errorMessage', async () => {
    const { errorMessage } = await deliver({ errorMessage: `${'a'.repeat(297)}😀tail` });
    expect(errorMessage).toBe(`${'a'.repeat(297)}😀…`);
    expectWellFormed(errorMessage);
  });

  test('drops a split surrogate pair from errorMessage at the 300 limit', async () => {
    const { errorMessage } = await deliver({ errorMessage: `${'a'.repeat(298)}😀tail` });
    expect(errorMessage).toBe(`${'a'.repeat(298)}…`);
    expectWellFormed(errorMessage);
  });

  test('cuts ASCII text to the limit with an ellipsis', async () => {
    const { params, results, errorMessage } = await deliver({
      statusCode: 422,
      errorMessage: 'x'.repeat(400),
      results: [{ index: 0, status: 'failed', error: 'y'.repeat(250) }]
    });
    expect(params[0]).toBe(42);
    expect(params[1]).toBe(422);
    expect(errorMessage).toBe(`${'x'.repeat(299)}…`);
    expect(results[0].error).toBe(`${'y'.repeat(199)}…`);
  });

  test('leaves text at the limit and shorter text unchanged', async () => {
    const { results, errorMessage } = await deliver({
      errorMessage: 'short',
      results: [{ index: 0, status: 'failed', error: 'a'.repeat(200) }]
    });
    expect(errorMessage).toBe('short');
    expect(results[0].error).toBe('a'.repeat(200));
  });
});
