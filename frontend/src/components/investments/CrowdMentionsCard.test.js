import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

vi.mock('@/services/api', () => ({ default: { get: vi.fn() } }))

import api from '@/services/api'
import CrowdMentionsCard from './CrowdMentionsCard.vue'

const answer = data => api.get.mockResolvedValue({ data })
const render = async (symbol = 'AAPL') => {
  const wrapper = mount(CrowdMentionsCard, { props: { symbol } })
  await flushPromises()
  return wrapper
}

describe('CrowdMentionsCard', () => {
  beforeEach(() => {
    api.get.mockReset()
  })

  it('shows nothing when the server has no key', async () => {
    answer({ configured: false })

    expect((await render()).text()).toBe('')
    expect(api.get).toHaveBeenCalledWith('/symbols/crowd-mentions', { params: { symbol: 'AAPL' } })
  })

  it('lists the days with a dash for a missing value', async () => {
    answer({
      configured: true,
      symbol: 'AAPL',
      days: [{ date: '2026-03-09', mentions: 70, sentiment: null }, { date: '2026-03-08', mentions: 60, sentiment: 46 }]
    })

    const rows = (await render()).findAll('tbody tr').map(row => row.findAll('td').map(cell => cell.text()))

    expect(rows).toEqual([['2026-03-09', '70', '-'], ['2026-03-08', '60', '46']])
  })

  it('shows the message from the server', async () => {
    answer({ configured: true, symbol: 'AAPL', error: 'The request limit of the key is reached.' })

    expect((await render()).text()).toContain('request limit of the key is reached')
  })

  it('says when there is no data for the ticker', async () => {
    answer({ configured: true, symbol: 'ZZZZ', days: [] })

    expect((await render('ZZZZ')).text()).toContain('No data for ZZZZ')
  })

  it('stays hidden when the request to the server fails', async () => {
    api.get.mockRejectedValue(new Error('offline'))

    expect((await render()).text()).toBe('')
  })
})
