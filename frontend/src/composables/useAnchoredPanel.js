import { ref, watch, onUnmounted } from 'vue'

let counter = 0

/**
 * A panel teleported to <body> and placed under (or above) a field, as the
 * date and time pickers use. It stays inside the viewport at any width, closes
 * on a click or focus outside the field and panel, and follows scrolling.
 *
 * Mark the field's wrapper with `data-anchored="<uid>"` and the panel with
 * `data-anchored-panel="<uid>"`.
 */
export function useAnchoredPanel(anchorRef, { width = 288, height = 320, onClose } = {}) {
  const uid = `ap-${++counter}`
  const open = ref(false)
  const panelStyle = ref({})

  function computePosition() {
    const el = anchorRef.value
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 8
    const panelWidth = Math.min(width, window.innerWidth - margin * 2)
    const left = Math.min(Math.max(rect.left, margin), window.innerWidth - panelWidth - margin)
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < height + margin && rect.top > spaceBelow
    panelStyle.value = {
      position: 'fixed',
      left: `${left}px`,
      width: `${panelWidth}px`,
      ...(openUp
        ? { bottom: `${window.innerHeight - rect.top + 4}px`, maxHeight: `${Math.min(height, rect.top - margin)}px` }
        : { top: `${rect.bottom + 4}px`, maxHeight: `${Math.min(height, Math.max(spaceBelow - margin, 160))}px` })
    }
  }

  const isInside = node =>
    !!node?.closest?.(`[data-anchored="${uid}"], [data-anchored-panel="${uid}"]`)

  function show() {
    if (open.value) return
    computePosition()
    open.value = true
  }

  function hide() {
    if (!open.value) return
    open.value = false
    onClose?.()
  }

  // Focus leaving both the field and the panel closes it. A null
  // relatedTarget (clicking empty page) is handled by the click listener.
  function onFocusOut(event) {
    if (open.value && event.relatedTarget && !isInside(event.relatedTarget)) hide()
  }

  function onDocumentClick(event) {
    if (open.value && !isInside(event.target)) hide()
  }

  function onReposition() {
    if (open.value) computePosition()
  }

  watch(open, isOpen => {
    const method = isOpen ? 'addEventListener' : 'removeEventListener'
    document[method]('mousedown', onDocumentClick, true)
    window[method]('scroll', onReposition, true)
    window[method]('resize', onReposition)
  })

  onUnmounted(() => {
    document.removeEventListener('mousedown', onDocumentClick, true)
    window.removeEventListener('scroll', onReposition, true)
    window.removeEventListener('resize', onReposition)
  })

  return { uid, open, panelStyle, show, hide, onFocusOut, isInside, computePosition }
}
