import { describe, expect, it } from 'vitest'
import { moveColumnByKey, moveItem, serializeColumns } from './columnOrder'

const keys = list => list.map(item => item.key ?? item)

describe('moveItem', () => {
  const items = ['a', 'b', 'c', 'd', 'e']

  it('moves onto the row directly below', () => {
    expect(moveItem(items, 1, 2)).toEqual(['a', 'c', 'b', 'd', 'e'])
  })

  it('lands exactly on the row it was dropped on when moving down', () => {
    expect(moveItem(items, 0, 3)).toEqual(['b', 'c', 'd', 'a', 'e'])
  })

  it('can move an item to the last position', () => {
    expect(moveItem(items, 1, 4)).toEqual(['a', 'c', 'd', 'e', 'b'])
  })

  it('moves up onto the dropped-on row', () => {
    expect(moveItem(items, 4, 1)).toEqual(['a', 'e', 'b', 'c', 'd'])
    expect(moveItem(items, 2, 0)).toEqual(['c', 'a', 'b', 'd', 'e'])
  })

  it('returns an unchanged copy for no-op or invalid moves', () => {
    for (const [from, to] of [[2, 2], [-1, 2], [1, 9], [null, 1]]) {
      const result = moveItem(items, from, to)
      expect(result).toEqual(items)
      expect(result).not.toBe(items)
    }
  })

  it('does not mutate the input', () => {
    const input = [...items]
    moveItem(input, 0, 4)
    expect(input).toEqual(items)
  })
})

describe('moveColumnByKey', () => {
  const columns = [
    { key: 'symbol', visible: true },
    { key: 'entryDate', visible: true },
    { key: 'notes', visible: false },
    { key: 'pnl', visible: true },
    { key: 'side', visible: true }
  ]

  it('keeps hidden columns in place in the full list', () => {
    expect(keys(moveColumnByKey(columns, 'side', 'entryDate'))).toEqual(['symbol', 'side', 'entryDate', 'notes', 'pnl'])
  })

  it('ignores unknown keys', () => {
    expect(keys(moveColumnByKey(columns, 'missing', 'pnl'))).toEqual(keys(columns))
  })
})

describe('serializeColumns', () => {
  it('keeps only the stored fields', () => {
    expect(serializeColumns([{ key: 'pnl', label: 'Net P&L', visible: true, extra: 1 }]))
      .toEqual([{ key: 'pnl', label: 'Net P&L', visible: true, required: undefined }])
  })
})
