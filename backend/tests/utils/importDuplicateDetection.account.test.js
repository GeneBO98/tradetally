const {
  buildExistingTradeIndex,
  classifyImportTrade
} = require('../../src/utils/importDuplicateDetection');

function existingRow(overrides = {}) {
  return {
    id: overrides.id || 'existing-1',
    symbol: 'MES',
    entry_time: '2026-09-08T14:02:58.000Z',
    entry_price: '7688.50000000',
    exit_price: '7688.00000000',
    pnl: '-2.50000000',
    quantity: '1.00000000',
    side: 'long',
    executions: [{
      datetime: '2026-09-08T14:02:58.000Z',
      entryTime: '2026-09-08T14:02:58.000Z',
      entryPrice: 7688.5,
      quantity: 1,
      side: 'long'
    }],
    instrument_type: 'future',
    conid: null,
    account_identifier: 'RTSL00000000000',
    ...overrides
  };
}

function newTrade(overrides = {}) {
  return {
    symbol: 'MES',
    entryTime: '2026-09-08T14:02:58.000Z',
    exitTime: '2026-09-08T14:03:02.000Z',
    entryPrice: 7688.5,
    exitPrice: 7688,
    pnl: -2.5,
    quantity: 1,
    side: 'long',
    instrumentType: 'future',
    accountIdentifier: 'RTSL00000000000',
    executionData: [{
      datetime: '2026-09-08T14:02:58.000Z',
      quantity: 1,
      price: 7688.5
    }],
    ...overrides
  };
}

describe('account-aware import duplicate detection', () => {
  test('does not dedupe identical executions across different accounts', () => {
    const index = buildExistingTradeIndex([existingRow({ account_identifier: 'RTSL00000000000' })]);
    const trade = newTrade({ accountIdentifier: 'SUMD00000000001' });
    expect(classifyImportTrade(trade, index, null).is_duplicate).toBe(false);
  });

  test('dedupes identical executions within the same account', () => {
    const index = buildExistingTradeIndex([existingRow({ account_identifier: 'RTSL00000000000' })]);
    const trade = newTrade({ accountIdentifier: 'RTSL00000000000' });
    expect(classifyImportTrade(trade, index, null).is_duplicate).toBe(true);
  });

  test('trades without an account keep legacy cross-account matching', () => {
    const index = buildExistingTradeIndex([existingRow({ account_identifier: 'RTSL00000000000' })]);
    const trade = newTrade({ accountIdentifier: null });
    expect(classifyImportTrade(trade, index, null).is_duplicate).toBe(true);
  });

  test('partial-close update target is scoped to the same account', () => {
    const index = buildExistingTradeIndex([
      existingRow({ id: 'other-account', account_identifier: 'SUMD00000000001' })
    ]);
    const trade = newTrade({
      accountIdentifier: 'RTSL00000000000',
      executionData: [
        { datetime: '2026-09-08T14:02:58.000Z', quantity: 1, price: 7688.5 },
        { datetime: '2026-09-08T14:03:02.000Z', quantity: 1, price: 7688 }
      ]
    });
    const result = classifyImportTrade(trade, index, null);
    expect(result.is_duplicate).toBe(false);
    expect(result.update_target).toBeNull();
  });
});

test('snake_case uploads scope matching by account and keep partial exits as updates', () => {
  const entry_time = '2026-09-08T14:02:58.000Z';
  const row = existingRow({ account_identifier: 'A', executions: [{ entry_time, quantity: 1 }] });
  const index = buildExistingTradeIndex([row]);
  const trade = { symbol: 'MES', instrument_type: 'future', entry_time, account_identifier: 'A',
    executions: [{ entry_time, quantity: 1 }] };
  expect(classifyImportTrade(trade, index).is_duplicate).toBe(true);
  expect(classifyImportTrade({ ...trade, account_identifier: 'B' }, index).is_duplicate).toBe(false);
  expect(classifyImportTrade({ ...trade, execution_data: [...trade.executions,
    { exit_time: '2026-09-08T14:04:00.000Z', quantity: 0.25 }] }, index).update_target.id).toBe(row.id);
});

test('a zero-price exit is closed, including across a one-second bucket boundary', () => {
  const index = buildExistingTradeIndex([existingRow({ executions: [], exit_price: 0, pnl: -15 })]);
  const trade = newTrade({ entryTime: '2026-09-08T14:02:57.999Z', exitPrice: 0, pnl: -15 });
  expect(classifyImportTrade(trade, index).is_duplicate).toBe(true);
  expect(classifyImportTrade({ ...trade, exitPrice: null }, index).is_duplicate).toBe(false);
  expect(classifyImportTrade({ ...trade, pnl: -16 }, index).is_duplicate).toBe(false);
});

test('a same-symbol history only compares records near the entry or a matching fill', () => {
  const { getCandidates } = require('../../src/utils/importDuplicateDetection');
  const rows = Array.from({ length: 5000 }, (_, i) => {
    const time = new Date(Date.UTC(2026, 1, 1) + i * 5000).toISOString();
    return existingRow({ id: i + 1, entry_time: time, executions: [{ datetime: time }] });
  });
  const index = buildExistingTradeIndex(rows);
  const trade = newTrade({ entryTime: rows[2500].entry_time, executionData: rows[2500].executions });
  expect(getCandidates(index, trade)).toHaveLength(1);
  expect(classifyImportTrade(trade, index).is_duplicate).toBe(true);
});
