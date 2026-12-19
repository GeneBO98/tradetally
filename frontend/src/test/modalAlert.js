// Test helpers for the shared ModalAlert dialog. Components open it through
// useNotification(), so a test answers it here instead of mocking the
// browser's confirm or prompt.
import { flushPromises } from '@vue/test-utils'
import { useNotification } from '@/composables/useNotification'

export const openModal = () => useNotification().modalAlert.value

export async function confirmModal(text) {
  const modal = openModal()
  if (!modal) throw new Error('No ModalAlert dialog is open')
  if (text !== undefined) modal.input.value = text
  modal.onConfirm()
  await flushPromises()
}

export async function cancelModal() {
  const modal = openModal()
  if (!modal) throw new Error('No ModalAlert dialog is open')
  modal.onCancel()
  await flushPromises()
}

export const resetModal = () => useNotification().clearModalAlert()
