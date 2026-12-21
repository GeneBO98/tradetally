import { describe, expect, it } from 'vitest'
import contracts from '../../../tests/fixtures/trading-calculation-contracts.json'
import { previewPnl } from './pnlPreview'

const fill = (action, quantity, price, datetime, commission = 0, fees = 0) => ({ action, quantity, price, datetime, commission, fees })

describe('previewPnl', () => {
  it('subtracts the costs entered on each fill, and only those', () => {
    const executions = [
      fill('buy', '100', '10', '2026-03-02T10:00', '1', '0.5'),
      fill('sell', '100', '11', '2026-03-02T11:00', '1', '0.5')
    ]
    // The trade-level fields hold the same costs when a trade is edited.
    expect(previewPnl({ side: 'long', executions, entryCommission: 1, exitCommission: 1, fees: 1 })).toBeCloseTo(97)
  })

  it('treats a rebate as money received', () => {
    expect(previewPnl({ side: 'long', executions: [
      fill('buy', 100, 10, '2026-03-02T10:00', -1), fill('sell', 100, 11, '2026-03-02T11:00')
    ] })).toBeCloseTo(101)
  })

  it('matches a partial exit to the oldest entry, whatever order the rows are in', () => {
    const executions = [
      fill('sell', 100, 15, '2026-03-02T12:00', 2),
      fill('buy', 100, 20, '2026-03-02T11:00', 1),
      fill('buy', 100, 10, '2026-03-02T10:00', 1)
    ]
    // (15 - 10) x 100, less the first buy's cost and the sale's cost.
    expect(previewPnl({ side: 'long', executions })).toBeCloseTo(497)
  })

  it('opens a short with sells', () => {
    expect(previewPnl({ side: 'short', executions: [
      fill('sell', 100, 20, '2026-03-02T10:00', 1), fill('buy', 50, 18, '2026-03-02T11:00', 1)
    ] })).toBeCloseTo(100 - 0.5 - 1)
  })

  it('subtracts the costs of grouped round trips that are closed', () => {
    expect(previewPnl({ side: 'long', multiplier: 100, executions: [
      { entryPrice: 1, exitPrice: 1.5, quantity: 2, commission: 1.3, fees: 0.2 },
      { entryPrice: 1, exitPrice: '', quantity: 2, commission: 1.3, fees: 0.2 }
    ] })).toBeCloseTo(98.5)
  })

  it('counts an option that expired worthless', () => {
    expect(previewPnl({ side: 'long', multiplier: 100, executions: [
      fill('buy', 1, 2, '2026-03-02T10:00'), fill('sell', 1, 0, '2026-03-20T16:00')
    ] })).toBeCloseTo(-200)
  })

  it('uses the trade-level fields for a simple trade', () => {
    expect(previewPnl({ side: 'short', entryPrice: '10', exitPrice: '9', quantity: '0.5', entryCommission: 0.1, exitCommission: 0.1, fees: 0.05 }))
      .toBeCloseTo(0.25)
  })

  it('has nothing to show until something is closed', () => {
    expect(previewPnl({ side: 'long', executions: [fill('buy', 100, 10, '2026-03-02T10:00', 1)] })).toBeNull()
    expect(previewPnl({ side: 'long', entryPrice: '10', exitPrice: '', quantity: 1 })).toBeNull()
    expect(previewPnl({ side: '', entryPrice: '10', exitPrice: '11', quantity: 1 })).toBeNull()
  })
})

// The preview has to show what the server will save for the same fills. Trades
// whose P&L the broker reported are left out: that figure does not come from
// the prices in the form.
const priced = contracts.pnl_engine_cases.filter(({ input }) => !input.executions.some(execution => execution.broker_pnl))

it.each(priced)('$id preview matches the saved P&L', ({ input, expected }) => {
  const multiplier = { option: input.contractSize, future: input.pointValue }[input.instrumentType] || 1
  expect(previewPnl({ side: input.side, executions: input.executions, multiplier })).toBeCloseTo(expected.aggregate.pnl, 2)
})
