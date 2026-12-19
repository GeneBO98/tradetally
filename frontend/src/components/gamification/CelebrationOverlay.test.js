import { mount, flushPromises } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import CelebrationOverlay from './CelebrationOverlay.vue'

vi.mock('@/composables/useCelebrationSound', () => ({
  primeCelebrationAudio: vi.fn(),
  playLevelUpFanfare: vi.fn(),
  playAchievementChime: vi.fn(),
  playPop: vi.fn()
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

function mountAchievements(queue) {
  const matchMedia = window.matchMedia
  window.matchMedia = query => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} })
  const wrapper = mount(CelebrationOverlay, { props: { queue }, global: { plugins: [createPinia()] } })
  return { wrapper, restore: () => { window.matchMedia = matchMedia } }
}

const achievements = [
  { id: 'a1', name: 'First trade', points: 10, difficulty: 'bronze' },
  { id: 'a2', name: 'Journaled', points: 15, difficulty: 'bronze' }
]

it.each([
  ['the legacy current-state shape', { currentXP: 300, currentLevel: 4, currentLevelMinXP: 250, nextLevelMinXP: 400 }],
  ['a payload missing levels', { oldXP: 10, newXP: 40 }]
])('falls back to the points total for %s', async (_label, payload) => {
  const queue = [{ type: 'xp_update', payload }, ...achievements.map(achievement => ({ type: 'achievement', payload: { achievement } }))]
  const { wrapper, restore } = mountAchievements(queue)
  await flushPromises()
  const text = wrapper.text()
  expect(text).toContain('Total earned')
  expect(text).toContain('+25 XP')
  expect(text).not.toMatch(/undefined|NaN/)
  wrapper.unmount()
  restore()
})

it('shows the current level with the earned points when there is no XP gain to animate', async () => {
  const queue = [
    { type: 'xp_update', payload: { oldXP: 300, newXP: 300, deltaXP: 0, oldLevel: 4, newLevel: 4, currentLevelMinXPBefore: 250, nextLevelMinXPBefore: 400 } },
    ...achievements.map(achievement => ({ type: 'achievement', payload: { achievement } }))
  ]
  const { wrapper, restore } = mountAchievements(queue)
  await flushPromises()
  const text = wrapper.text()
  expect(text).toContain('Level 4')
  expect(text).toContain('+25 XP')
  expect(text).not.toMatch(/undefined|NaN|Level up/i)
  wrapper.unmount()
  restore()
})
