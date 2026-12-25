import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useTradesStore } from '@/stores/trades'
import DataExportImport from '@/components/settings/DataExportImport.vue'
import SettingsView from './SettingsView.vue'

const { get, post, notify } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(),
  notify: { showSuccess: vi.fn(), showError: vi.fn(), showWarning: vi.fn(), showDangerConfirmation: vi.fn() }
}))
vi.mock('@/services/api', () => ({ default: { get, post, put: vi.fn(), delete: vi.fn().mockResolvedValue({}) } }))
vi.mock('@/composables/useNotification', () => ({ useNotification: () => notify }))
vi.mock('@/composables/useAnalytics', () => ({ useAnalytics: () => ({ track: vi.fn() }) }))
vi.mock('vue-router', async importOriginal => ({
  ...await importOriginal(),
  useRoute: () => ({ name: 'settings', path: '/settings', fullPath: '/settings', query: {}, params: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))

const imported = { tradesAdded: 12, tagsAdded: 3, equityAdded: 1 }
let trades
async function visit(task = null) {
  get.mockImplementation(async url => ({ data: url === '/background-tasks/data_import' ? { task } : {} }))
  const wrapper = shallowMount(SettingsView, { global: { stubs: { RouterLink: true } } })
  await flushPromises()
  return wrapper
}

describe('Settings: data import', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    useAuthStore().user = { id: 'u1', role: 'user', tier: 'pro' }
    trades = useTradesStore()
    trades.fetchTrades = vi.fn().mockResolvedValue()
    trades.fetchAnalytics = vi.fn().mockResolvedValue()
  })

  it('reports an import that finished while the user was away and refreshes the trades', async () => {
    await visit({ run_id: 'r1', status: 'done', response_status: 200, response_body: imported })
    expect(notify.showSuccess).toHaveBeenCalledWith('Import Complete', 'Successfully imported 12 trades, 3 tags, and 1 equity records')
    expect(trades.fetchTrades).toHaveBeenCalledOnce()
    expect(trades.fetchAnalytics).toHaveBeenCalledOnce()
  })

  it('opens on an import that is still running', async () => {
    const wrapper = await visit({ run_id: 'r1', status: 'running' })
    expect(wrapper.findComponent(DataExportImport).props('importLoading')).toBe(true)
    wrapper.unmount()
  })

  it('does not fail an import for being slow, and keeps the file when an earlier one is still running', async () => {
    const wrapper = await visit()
    await wrapper.findAll('button').find(b => b.text() === 'Data Management').trigger('click')
    const panel = wrapper.findComponent(DataExportImport)
    const file = new File(['{}'], 'export.json')
    panel.vm.$emit('file-select', { target: { files: [file] } })
    post.mockResolvedValue({ data: { background: true, already_running: true } })
    get.mockResolvedValue({ data: { task: { run_id: 'r0', status: 'done', response_status: 200, response_body: imported } } })
    vi.useFakeTimers()
    try {
      panel.vm.$emit('import')
      await vi.advanceTimersByTimeAsync(1500)
    } finally {
      vi.useRealTimers()
    }
    expect(post.mock.calls[0][2]).toMatchObject({ timeout: 300000, params: { background: true } })
    expect(notify.showWarning).toHaveBeenCalledWith('Import Already Running', expect.any(String))
    expect(notify.showError).not.toHaveBeenCalled()
    expect(notify.showSuccess).toHaveBeenCalledOnce()
    expect(panel.props('selectedFile')).toStrictEqual(file)
  })
})
