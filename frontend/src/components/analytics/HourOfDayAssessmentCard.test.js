import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import HourOfDayAssessmentCard from '@/components/analytics/HourOfDayAssessmentCard.vue'

const h = { reasons: ['Reason one', 'Reason two'] }
const box = tone => mount(HourOfDayAssessmentCard, { props: { h, label: '09:00', tone } })

describe('HourOfDayAssessmentCard', () => {
  it.each([
    ['avoid', 'callout-danger', 'badge-danger', 'Avoid'],
    ['caution', 'callout-warning', 'badge-warning', 'Caution'],
    ['focus', 'callout-success', 'badge-success', 'Focus'],
    ['promising', 'card-dense', 'badge-success', 'Promising'],
    ['unclear', 'card-dense', 'badge-neutral', 'Unclear']
  ])('renders %s tone', (tone, boxClass, badgeClass, text) => {
    const w = box(tone)
    expect(w.classes()).toContain(boxClass)
    expect(w.find('.' + badgeClass).text()).toBe(text)
  })

  it('shows the label and each reason as a list item', () => {
    const w = box('avoid')
    expect(w.text()).toContain('09:00')
    expect(w.findAll('li').map(l => l.text())).toEqual(['Reason one', 'Reason two'])
  })
})
