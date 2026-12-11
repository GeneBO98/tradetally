import { ref, watch } from 'vue'
import { useUiPreferencesStore } from '@/stores/uiPreferences'

// Collapsed/expanded state for page sections, keyed by a stable section id.
// Stored as one map under the synced `collapsedSections` preference so the
// choice follows the user across devices (write-through like other prefs).
export const COLLAPSED_SECTIONS_KEY = 'collapsedSections'

function readCollapsedMap() {
  try {
    const raw = localStorage.getItem(COLLAPSED_SECTIONS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function useCollapsibleSection(sectionId, { defaultOpen = true } = {}) {
  const stored = readCollapsedMap()[sectionId]
  const open = ref(typeof stored === 'boolean' ? !stored : defaultOpen)

  watch(open, (isOpen) => {
    const map = readCollapsedMap()
    if (isOpen === defaultOpen) {
      delete map[sectionId]
    } else {
      map[sectionId] = !isOpen
    }
    try {
      if (Object.keys(map).length === 0) {
        localStorage.removeItem(COLLAPSED_SECTIONS_KEY)
      } else {
        localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify(map))
      }
    } catch {
      // Storage unavailable (private mode); state still works for this visit
    }
    try {
      useUiPreferencesStore().notifyChanged(COLLAPSED_SECTIONS_KEY, Object.keys(map).length ? map : null)
    } catch {
      // Store not available (isolated component tests)
    }
  })

  function toggle() {
    open.value = !open.value
  }

  return { open, toggle }
}
