const {
  buildExecutionDailyPnlRows
} = require('../../src/utils/executionPnlByDate');

describe('buildExecutionDailyPnlRows', () => {
  test('splits a multi-day position across its realized exit dates', () => {
    const rows = buildExecutionDailyPnlRows([
      {
        trade_id: 'multi-day-position',
        position_key: 'account|AAPL|position',
        symbol: 'AAPL',
        side: 'long',
        pnl: 500,
        derived_r_value: 2,
        instrument_type: 'stock',
        executions: [
          {
            action: 'buy',
            quantity: 100,
            price: 100,
            datetime: '2026-07-16T14:30:00Z',
            realized_pnl: null,
            exit_date: null
          },
          {
            action: 'sell',
            quantity: 40,
            price: 105,
            datetime: '2026-07-20T15:00:00Z',
            realized_pnl: 200,
            exit_date: '2026-07-20'
          },
          {
            action: 'sell',
            quantity: 60,
            price: 105,
            datetime: '2026-07-23T15:00:00Z',
            realized_pnl: 300,
            exit_date: '2026-07-23'
          }
        ]
      },
      {
        trade_id: 'losing-position',
        position_key: 'account|MSFT|position',
        symbol: 'MSFT',
        side: 'long',
        pnl: -100,
        derived_r_value: -0.5,
        instrument_type: 'stock',
        exit_time: '2026-07-23T18:00:00Z',
        executions: []
      }
    ], 'America/Chicago', {
      startDate: '2026-07-20',
      endDate: '2026-07-23'
    });

    expect(rows).toEqual([
      {
        trade_date: '2026-07-20',
        daily_pnl: 200,
        daily_gross_pnl: 200,
        cumulative_pnl: 200,
        r_value: 0.8,
        cumulative_r_value: 0.8,
        trade_count: 1,
        r_trade_count: 1
      },
      {
        trade_date: '2026-07-23',
        daily_pnl: 200,
        daily_gross_pnl: 200,
        cumulative_pnl: 400,
        r_value: 0.7,
        cumulative_r_value: 1.5,
        trade_count: 2,
        r_trade_count: 2
      }
    ]);
  });

  test('rolls exits up by period and counts each trade once per period', () => {
    const { weekStartOf } = require('../../src/utils/tradeDay');
    const trade = {
      trade_id: 'two-exits-one-week',
      symbol: 'AAPL',
      side: 'long',
      pnl: 500,
      instrument_type: 'stock',
      executions: [
        { action: 'buy', quantity: 100, price: 100, datetime: '2026-07-16T14:30:00Z' },
        { action: 'sell', quantity: 40, price: 105, datetime: '2026-07-20T15:00:00Z', realized_pnl: 200, exit_date: '2026-07-20' },
        { action: 'sell', quantity: 60, price: 105, datetime: '2026-07-23T15:00:00Z', realized_pnl: 300, exit_date: '2026-07-23' }
      ]
    };

    const rows = buildExecutionDailyPnlRows([trade], 'America/Chicago', { bucket: weekStartOf });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trade_date: '2026-07-20',
      daily_pnl: 500,
      cumulative_pnl: 500,
      trade_count: 1,
      r_trade_count: 0
    });
  });

  test('includes an open position partial close reconstructed by the P&L engine', () => {
    const rows = buildExecutionDailyPnlRows([
      {
        trade_id: 'open-short-option',
        symbol: 'AVAV',
        side: 'short',
        pnl: null,
        instrument_type: 'option',
        contract_size: 100,
        executions: [
          {
            action: 'sell',
            quantity: 2,
            price: 0.9,
            datetime: '2026-07-16T14:30:00Z'
          },
          {
            action: 'buy',
            quantity: 1,
            price: 0.4,
            datetime: '2026-07-20T15:00:00Z'
          }
        ]
      }
    ], 'America/Chicago');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      trade_date: '2026-07-20',
      daily_pnl: 50,
      cumulative_pnl: 50,
      trade_count: 1
    }));
  });

  test('counts a grouped multi-leg position once per day', () => {
    const rows = buildExecutionDailyPnlRows([
      {
        trade_id: 'leg-1',
        position_key: 'spread-1',
        side: 'long',
        pnl: 100,
        exit_time: '2026-07-23T15:00:00Z',
        executions: []
      },
      {
        trade_id: 'leg-2',
        position_key: 'spread-1',
        side: 'short',
        pnl: -25,
        exit_time: '2026-07-23T15:00:00Z',
        executions: []
      }
    ], 'UTC', { groupByPosition: true });

    expect(rows[0]).toEqual(expect.objectContaining({
      trade_date: '2026-07-23',
      daily_pnl: 75,
      trade_count: 1
    }));
  });
});

test('offsetting exits still contribute R to each day', () => {
  const rows = buildExecutionDailyPnlRows([{
    side: 'long', risk_amount: 200, derived_r_value: 0, executions: [
      { entry_price: 100, exit_price: 110, quantity: 10, exit_time: '2026-01-02T12:00:00Z' },
      { entry_price: 100, exit_price: 90, quantity: 10, exit_time: '2026-01-03T12:00:00Z' }
    ]
  }], 'UTC');
  expect(rows.map(row => row.r_value)).toEqual([0.5, -0.5]);
});

test('legacy futures use a recognized multiplier or preserve reported results', () => {
  const trade = { instrument_type: 'future', side: 'long', exit_time: '2026-01-02T16:00:00Z',
    executions: [{ entry_price: 1, exit_price: 1.01, quantity: 1, exit_time: '2026-01-02T16:00:00Z' }] };
  const rows = buildExecutionDailyPnlRows([{ ...trade, symbol: '6EH26' }], 'UTC');
  expect(rows[0].daily_pnl).toBeCloseTo(1250);
  const unknown = buildExecutionDailyPnlRows([{ ...trade, symbol: 'UNKNOWN', pnl: 123 }], 'UTC');
  expect(unknown[0].daily_pnl).toBe(123);
});

describe('a closed trade counts its saved profit once', () => {
  const total = (trade, field = 'daily_pnl') => buildExecutionDailyPnlRows([trade], 'UTC').map(row => [row.trade_date, row[field]]);
  const buy = { action: 'buy', price: 10, quantity: 10, datetime: '2026-01-02T15:00:00Z' };
  const sell = { action: 'sell', price: 12, quantity: 4, datetime: '2026-01-02T16:00:00Z' };
  const trade = { side: 'long', instrument_type: 'stock', pnl: 20, exit_price: 12, exit_time: '2026-01-03T16:00:00Z',
    executions: [buy, sell, { ...sell, quantity: 2, datetime: '2026-01-03T16:00:00Z' }] };

  test('the last exit carries what missing fills left out', () => {
    expect(total(trade)).toEqual([['2026-01-02', 8], ['2026-01-03', 12]]);
    expect(total(trade, 'daily_gross_pnl')).toEqual([['2026-01-02', 8], ['2026-01-03', 12]]);
  });

  test('an open position shows only what it has realized', () => {
    expect(total({ ...trade, exit_price: null, exit_time: null })).toEqual([['2026-01-02', 8], ['2026-01-03', 4]]);
  });

  test('a profit saved before costs keeps the result after them', () => {
    const executions = [buy, { ...sell, quantity: 10 }];
    expect(total({ ...trade, commission: 3, executions })[0][1]).toBeCloseTo(17);
  });

  test('a file profit left on an opening fill is not another exit', () => {
    const executions = [
      { side: 'sell', quantity: 1, exitPrice: 14, exitTime: '2026-01-02T15:00:00Z', pnl: 578, realized_pnl: null, gross_realized_pnl: null, exit_date: null },
      { action: 'buy', quantity: 1, price: 0, datetime: '2026-01-05T21:00:00Z', realized_pnl: 1400, gross_realized_pnl: 1400, exit_date: '2026-01-05' }];
    expect(total({ side: 'short', instrument_type: 'option', pnl: 1400, exit_price: 0, executions })).toEqual([['2026-01-05', 1400]]);
  });
});
