import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ModalAlert from './ModalAlert.vue'
import { useNotification } from '@/composables/useNotification'

const { askConfirmation, askText, showCriticalError, clearModalAlert, modalAlert } = useNotification()
const dialog = () => document.body.querySelector('[role="dialog"]')
const button = name => [...dialog().querySelectorAll('button')].find(b => b.textContent.trim() === name)

describe('ModalAlert ask helpers', () => {
  let wrapper
  const mountAlert = () => { wrapper = mount(ModalAlert, { attachTo: document.body }) }

  afterEach(() => {
    clearModalAlert()
    wrapper?.unmount()
    document.body.innerHTML = ''
  })

  it('resolves true when a confirmation is accepted and false when it is cancelled', async () => {
    mountAlert()
    const accepted = askConfirmation('Archive group?', 'History is kept.', { confirmText: 'Archive' })
    await flushPromises()
    expect(dialog().textContent).toContain('Archive group?')
    button('Archive').click()
    expect(await accepted).toBe(true)
    await flushPromises()
    expect(dialog()).toBeNull()

    const declined = askConfirmation('Delete rule?', 'It will be removed.', { danger: true })
    await flushPromises()
    button('Cancel').click()
    expect(await declined).toBe(false)
  })

  it('focuses Cancel for a destructive question and the main button otherwise, then returns focus', async () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    mountAlert()

    const destructive = askConfirmation('Delete rule?', 'It will be removed.', { danger: true })
    await flushPromises()
    expect(document.activeElement).toBe(button('Cancel'))
    button('Cancel').click()
    await destructive
    await flushPromises()
    expect(document.activeElement).toBe(opener)

    const plain = askConfirmation('Archive group?', 'History is kept.', { confirmText: 'Archive' })
    await flushPromises()
    expect(document.activeElement).toBe(button('Archive'))
    button('Archive').click()
    await plain
  })

  it('returns the typed text, or null when the text question is cancelled', async () => {
    mountAlert()
    const named = askText('Duplicate template', 'Enter a name for the copy.', { defaultValue: 'Plan (Copy)', confirmText: 'Duplicate' })
    await flushPromises()
    const input = dialog().querySelector('input[type="text"]')
    expect(input.value).toBe('Plan (Copy)')
    expect(document.activeElement).toBe(input)
    input.value = 'Morning plan'
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(await named).toBe('Morning plan')

    const cancelled = askText('Name this passkey', 'A name helps.')
    await flushPromises()
    button('Cancel').click()
    expect(await cancelled).toBeNull()
  })

  it('closes on Escape without letting the key reach a modal underneath', async () => {
    mountAlert()
    const underneath = vi.fn()
    document.addEventListener('keydown', underneath)
    const answer = askConfirmation('Clear allocation?', 'Tags stay.', { danger: true })
    await flushPromises()

    button('Cancel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(await answer).toBe(false)
    expect(underneath).not.toHaveBeenCalled()
    document.removeEventListener('keydown', underneath)
  })

  it('settles a pending question as cancelled when another dialog replaces it', async () => {
    mountAlert()
    const answer = askText('Name this passkey', 'A name helps.')
    showCriticalError('Session expired', 'Please sign in again.')
    expect(await answer).toBeNull()
    expect(modalAlert.value.title).toBe('Session expired')
  })
})
