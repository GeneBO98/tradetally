import { flushPromises } from '@vue/test-utils'
import { effectScope, reactive } from 'vue'
import { expect, it, vi } from 'vitest'
import api from '@/services/api'
import { usePasskeyInvitation } from './usePasskeyInvitation'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))

it.each([
  [true, [{ id: 1 }], false],
  [false, [], false],
  [false, [{ id: 1 }], true]
])('checks signup=%s and trades=%j before offering a passkey', async (signupSession, trades, expected) => {
  const scope = effectScope()
  const auth = reactive({ isAuthenticated: false, user: null, signupSession })
  const pending = scope.run(() => usePasskeyInvitation(auth, { initialized: true }))
  api.get.mockReset().mockImplementation(url => Promise.resolve({ data: url === '/trades' ? { trades } : { passkeys: [] } }))
  auth.isAuthenticated = true
  auth.user = { id: 'user' }
  await flushPromises()
  expect(pending.value).toBe(expected)
  if (!expected) expect(api.get).not.toHaveBeenCalledWith('/auth/passkey')
  auth.isAuthenticated = false
  expect(pending.value).toBe(false)
  scope.stop()
})
