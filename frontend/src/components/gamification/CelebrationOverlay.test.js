import { mount, flushPromises } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import CelebrationOverlay from './CelebrationOverlay.vue'

vi.mock('@/composables/useCelebrationSound', () => ({
  primeCelebrationAudio: vi.fn(),
  playLevelUpFanfare: vi.fn()
}))

it('Escape dismisses the current level and remaining celebrations', async () => {
  const queue = [1, 2, 3].map(oldLevel => ({ type: 'level_up', payload: { oldLevel, newLevel: oldLevel + 1 } }))
  const wrapper = mount(CelebrationOverlay, { props: { queue }, global: { plugins: [createPinia()] } })
  await flushPromises()
  expect(wrapper.text()).toContain('Level Up')
  expect(queue.length).toBe(2)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await flushPromises()
  expect(queue).toEqual([])
  expect(wrapper.text()).toBe('')
  wrapper.unmount()
})
