import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const { apiMock, showSuccess } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), put: vi.fn() },
  showSuccess: vi.fn()
}))

vi.mock('@/services/api', () => ({ default: apiMock }))
vi.mock('@/composables/useNotification', () => ({ useNotification: () => ({ showSuccess }) }))

import ErrorReportingSettings from './ErrorReportingSettings.vue'

const offStatus = {
  enabled: false,
  locked_by_env: null,
  endpoint: 'https://telemetry.tradetally.io/v1/report',
  install_id: null,
  last_sent_at: null,
  last_payload: null,
  pending_payload: null
}

const onStatus = {
  ...offStatus,
  enabled: true,
  install_id: '3f2a9c1e-77aa-4b1c-9d2e-0c1b2a3d4e5f',
  pending_payload: {
    schema_version: 1,
    errors: [{ fingerprint: '9c1e77aa4b1c9d2e', route: '/api/trades/:id', count: 3 }]
  }
}

describe('ErrorReportingSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('is off by default and shows no payload', async () => {
    apiMock.get.mockResolvedValue({ data: offStatus })
    const wrapper = mount(ErrorReportingSettings)
    await flushPromises()

    expect(wrapper.get('button[role="switch"]').attributes('aria-checked')).toBe('false')
    expect(wrapper.text()).toContain('Never sent')
    expect(wrapper.text()).not.toContain('Next report')
  })

  it('opts in with an explicit request and shows the exact pending report', async () => {
    apiMock.get.mockResolvedValue({ data: offStatus })
    apiMock.put.mockResolvedValue({ data: onStatus })
    const wrapper = mount(ErrorReportingSettings)
    await flushPromises()

    await wrapper.get('button[role="switch"]').trigger('click')
    await flushPromises()

    expect(apiMock.put).toHaveBeenCalledWith('/admin/telemetry', { enabled: true })
    expect(wrapper.text()).toContain('Next report (exactly what will be sent)')
    expect(wrapper.text()).toContain('/api/trades/:id')
    expect(wrapper.text()).toContain('3 across 1 distinct error')
  })

  it('locks the switch when an environment variable forces it off', async () => {
    apiMock.get.mockResolvedValue({ data: { ...offStatus, locked_by_env: 'DO_NOT_TRACK' } })
    const wrapper = mount(ErrorReportingSettings)
    await flushPromises()

    expect(wrapper.get('button[role="switch"]').attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('DO_NOT_TRACK')
  })
})
