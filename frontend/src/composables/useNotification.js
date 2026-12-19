import { ref } from 'vue'

const notification = ref(null)
const modalAlert = ref(null)

// Settles an open askConfirmation/askText dialog as cancelled when another
// dialog replaces it or it is cleared from outside, so its caller never hangs.
let pendingAsk = null
function cancelPendingAsk() {
  const cancel = pendingAsk
  pendingAsk = null
  if (cancel) cancel()
}

export function useNotification() {
  function showNotification(type, title, message = '', options = {}) {
    notification.value = {
      type,
      title,
      message,
      actions: options.actions || [],
      duration: options.duration
    }
  }

  function showSuccess(title, message, options = {}) {
    showNotification('success', title, message, options)
  }

  function showError(title, message, options = {}) {
    showNotification('error', title, message, options)
  }

  function showWarning(title, message, options = {}) {
    showNotification('warning', title, message, options)
  }

  // New method for critical errors that need immediate attention
  function showCriticalError(title, message, options = {}) {
    cancelPendingAsk()
    modalAlert.value = { 
      type: 'error', 
      title, 
      message,
      confirmText: options.confirmText || 'OK',
      onConfirm: options.onConfirm || clearModalAlert
    }
  }

  // New method for important warnings that need user acknowledgment
  function showImportantWarning(title, message, options = {}) {
    cancelPendingAsk()
    modalAlert.value = {
      type: 'warning',
      title,
      message,
      confirmText: options.confirmText || 'OK',
      cancelText: options.cancelText,
      linkUrl: options.linkUrl,
      linkText: options.linkText,
      onConfirm: options.onConfirm || clearModalAlert,
      onCancel: options.onCancel || clearModalAlert
    }
  }

  // New method for confirmation dialogs
  function showConfirmation(title, message, onConfirm, onCancel = null) {
    cancelPendingAsk()
    modalAlert.value = {
      type: 'confirm',
      title,
      message,
      confirmText: 'Confirm',
      cancelText: 'Cancel',
      onConfirm: () => {
        clearModalAlert()
        onConfirm()
      },
      onCancel: () => {
        clearModalAlert()
        if (onCancel) onCancel()
      }
    }
  }

  // Danger confirmation for destructive actions (delete, etc.)
  function showDangerConfirmation(title, message, onConfirm, options = {}) {
    cancelPendingAsk()
    modalAlert.value = {
      type: 'error',
      title,
      message,
      confirmText: options.confirmText || 'Delete',
      cancelText: options.cancelText || 'Cancel',
      checkboxLabel: options.checkboxLabel || null,
      checkboxChecked: options.checkboxChecked === true,
      asyncConfirmation: options.asyncConfirmation === true,
      pendingText: options.pendingText || 'Working...',
      isSubmitting: false,
      onConfirm: () => {
        const checkboxChecked = modalAlert.value?.checkboxChecked === true
        if (!options.asyncConfirmation) {
          clearModalAlert()
          onConfirm(checkboxChecked)
          return
        }

        const currentAlert = modalAlert.value
        if (!currentAlert || currentAlert.isSubmitting) return

        currentAlert.isSubmitting = true
        Promise.resolve()
          .then(() => onConfirm(checkboxChecked))
          .then(result => {
            if (modalAlert.value !== currentAlert) return
            if (result === false) {
              currentAlert.isSubmitting = false
              return
            }
            clearModalAlert()
          })
          .catch(() => {
            if (modalAlert.value === currentAlert) {
              currentAlert.isSubmitting = false
            }
          })
      },
      onCancel: () => {
        clearModalAlert()
        if (options.onCancel) options.onCancel()
      }
    }
  }

  // New method for success modals
  function showSuccessModal(title, message, options = {}) {
    cancelPendingAsk()
    modalAlert.value = {
      type: 'success',
      title,
      message,
      confirmText: options.confirmText || 'OK',
      onConfirm: options.onConfirm || clearModalAlert
    }
  }

  function clearNotification() {
    notification.value = null
  }

  function clearModalAlert() {
    cancelPendingAsk()
    modalAlert.value = null
  }

  function ask(build, cancelledValue) {
    cancelPendingAsk()
    return new Promise(resolve => {
      const finish = value => {
        pendingAsk = null
        clearModalAlert()
        resolve(value)
      }
      pendingAsk = () => resolve(cancelledValue)
      modalAlert.value = build(finish)
    })
  }

  // Themed replacement for the browser's confirm dialog. Resolves true or false, so a
  // handler can stay linear: `if (!(await askConfirmation(...))) return`.
  function askConfirmation(title, message, options = {}) {
    return ask(finish => ({
      type: options.danger ? 'error' : 'confirm',
      title,
      message,
      confirmText: options.confirmText || (options.danger ? 'Delete' : 'Confirm'),
      cancelText: options.cancelText || 'Cancel',
      onConfirm: () => finish(true),
      onCancel: () => finish(false)
    }), false)
  }

  // Themed replacement for the browser's prompt dialog. Resolves the entered text, or
  // null when cancelled.
  function askText(title, message, options = {}) {
    return ask(finish => ({
      type: 'confirm',
      title,
      message,
      input: {
        value: options.defaultValue || '',
        label: options.label || title,
        placeholder: options.placeholder || '',
        maxLength: options.maxLength || null
      },
      confirmText: options.confirmText || 'Save',
      cancelText: options.cancelText || 'Cancel',
      onConfirm: () => finish(modalAlert.value?.input?.value ?? ''),
      onCancel: () => finish(null)
    }), null)
  }

  return {
    notification,
    modalAlert,
    showNotification,
    showSuccess,
    showError,
    showWarning,
    showCriticalError,
    showImportantWarning,
    showConfirmation,
    showDangerConfirmation,
    showSuccessModal,
    askConfirmation,
    askText,
    clearNotification,
    clearModalAlert
  }
}
