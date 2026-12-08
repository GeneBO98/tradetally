import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'

const notifyChanged = vi.fn()
vi.mock('@/stores/uiPreferences', () => ({
  useUiPreferencesStore: () => ({ notifyChanged })
}))

import { useCollapsibleSection, COLLAPSED_SECTIONS_KEY } from './useCollapsibleSection'

describe('useCollapsibleSection', () => {
  beforeEach(() => {
    localStorage.clear()
    notifyChanged.mockClear()
  })

  it('defaults to open and persists a collapse', async () => {
    const { open, toggle } = useCollapsibleSection('a.section')
    expect(open.value).toBe(true)
    toggle()
    await nextTick()
    expect(JSON.parse(localStorage.getItem(COLLAPSED_SECTIONS_KEY))).toEqual({ 'a.section': true })
    expect(notifyChanged).toHaveBeenLastCalledWith(COLLAPSED_SECTIONS_KEY, { 'a.section': true })
  })

  it('restores the saved state and clears the entry when back to default', async () => {
    localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify({ 'a.section': true, other: true }))
    const { open, toggle } = useCollapsibleSection('a.section')
    expect(open.value).toBe(false)
    toggle()
    await nextTick()
    expect(JSON.parse(localStorage.getItem(COLLAPSED_SECTIONS_KEY))).toEqual({ other: true })
  })

  it('supports sections that start collapsed', async () => {
    const { open, toggle } = useCollapsibleSection('b.section', { defaultOpen: false })
    expect(open.value).toBe(false)
    toggle()
    await nextTick()
    expect(JSON.parse(localStorage.getItem(COLLAPSED_SECTIONS_KEY))).toEqual({ 'b.section': false })
  })

  it('ignores a corrupt stored value', () => {
    localStorage.setItem(COLLAPSED_SECTIONS_KEY, 'not json')
    expect(useCollapsibleSection('c.section').open.value).toBe(true)
  })
})
