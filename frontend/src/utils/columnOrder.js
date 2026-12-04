// Shared reordering for the trade list columns. Both the column customizer
// list and the table header drag use this, so a drop lands in the same place
// either way.

// Returns a copy of `items` with the item at `fromIndex` moved so it ends up
// at `toIndex` (the index of the item it was dropped on). Out-of-range or
// no-op moves return an unchanged copy.
export function moveItem(items, fromIndex, toIndex) {
  const result = [...items]
  if (
    !Number.isInteger(fromIndex) || !Number.isInteger(toIndex) ||
    fromIndex < 0 || fromIndex >= result.length ||
    toIndex < 0 || toIndex >= result.length ||
    fromIndex === toIndex
  ) {
    return result
  }

  const [moved] = result.splice(fromIndex, 1)
  // After the removal, toIndex already points at the slot the dropped-on item
  // occupied, in both directions, so no further adjustment is needed.
  result.splice(toIndex, 0, moved)
  return result
}

// Moves the column with key `fromKey` to the position of the column with key
// `toKey`. Hidden columns keep their place in the full list.
export function moveColumnByKey(columns, fromKey, toKey) {
  const fromIndex = columns.findIndex(c => c.key === fromKey)
  const toIndex = columns.findIndex(c => c.key === toKey)
  return moveItem(columns, fromIndex, toIndex)
}

// The shape stored in localStorage / UI preferences under 'tradeListColumns'.
export function serializeColumns(columns) {
  return columns.map(col => ({
    key: col.key,
    label: col.label,
    visible: col.visible,
    required: col.required
  }))
}
