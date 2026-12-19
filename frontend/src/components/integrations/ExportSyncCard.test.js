import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn()
  }
}))

vi.mock('@/services/api', () => ({ default: apiMock }))

import ExportSyncCard from './ExportSyncCard.vue'
import { pick, selectHandle, optionsOf, selectedValue } from '@/test/baseSelect'

function status(providers) {
  return { data: { enabled: true, providers } }
}

describe('ExportSyncCard', () => {
  let assignSpy

  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, '', '/integrations')
    assignSpy = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, search: '', assign: assignSpy }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders nothing when the integration is disabled', async () => {
    apiMock.get.mockResolvedValue({ data: { enabled: false } })
    const wrapper = mount(ExportSyncCard)
    await flushPromises()
    expect(wrapper.find('[data-tour="integration-export-sync"]').exists()).toBe(false)
    expect(wrapper.html()).toBe('<!--v-if-->')
  })

  it('shows only configured providers and redirects to the provider on connect', async () => {
    apiMock.get.mockResolvedValue(status({
      google_sheets: { enabled: true, connected: false },
      notion: { enabled: false }
    }))
    apiMock.post.mockResolvedValue({ data: { authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=x' } })

    const wrapper = mount(ExportSyncCard)
    await flushPromises()

    expect(wrapper.find('[data-tour="integration-export-sync"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Google Sheets')
    expect(wrapper.find('[data-provider="notion"]').exists()).toBe(false)

    await wrapper.get('[data-provider="google_sheets"] button').trigger('click')
    await flushPromises()
    expect(apiMock.post).toHaveBeenCalledWith('/export-sync/google_sheets/connect')
    expect(assignSpy).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=x')
  })

  it('shows the open link, last sync and triggers sync now', async () => {
    apiMock.get.mockResolvedValue(status({
      google_sheets: {
        enabled: true,
        connected: true,
        status: 'active',
        targetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit',
        lastSyncAt: '2026-11-30T12:00:00Z',
        lastSyncStatus: 'success',
        lastSyncCount: 3
      },
      notion: { enabled: true, connected: false }
    }))
    apiMock.post.mockResolvedValue({ data: { success: true, queued: true } })

    const wrapper = mount(ExportSyncCard)
    await flushPromises()

    const row = wrapper.get('[data-provider="google_sheets"]')
    expect(row.get('a').attributes('href')).toBe('https://docs.google.com/spreadsheets/d/abc/edit')
    expect(row.get('a').attributes('rel')).toBe('noopener noreferrer')
    expect(row.text()).toContain('(3 changes)')

    const syncButton = row.findAll('button').find(button => button.text() === 'Sync now')
    await syncButton.trigger('click')
    await flushPromises()
    expect(apiMock.post).toHaveBeenCalledWith('/export-sync/google_sheets/sync')
    expect(wrapper.get('[data-provider="google_sheets"]').text()).toContain('Syncing')
    wrapper.unmount()
  })

  it('asks for confirmation before disconnecting', async () => {
    apiMock.get.mockResolvedValue(status({
      google_sheets: { enabled: true, connected: false },
      notion: { enabled: true, connected: true, status: 'active', targetUrl: 'https://www.notion.so/db' }
    }))
    apiMock.delete.mockResolvedValue({ data: { success: true, disconnected: true } })

    const wrapper = mount(ExportSyncCard)
    await flushPromises()

    const findDisconnect = () => wrapper.get('[data-provider="notion"]').findAll('button').find(button => /disconnect/i.test(button.text()))
    await findDisconnect().trigger('click')
    expect(apiMock.delete).not.toHaveBeenCalled()
    expect(findDisconnect().text()).toBe('Confirm disconnect')

    await findDisconnect().trigger('click')
    await flushPromises()
    expect(apiMock.delete).toHaveBeenCalledWith('/export-sync/notion')
    expect(wrapper.text()).toContain('Notion disconnected')
  })

  it('offers reconnect when the target is broken', async () => {
    apiMock.get.mockResolvedValue(status({
      google_sheets: {
        enabled: true,
        connected: true,
        status: 'broken',
        lastSyncStatus: 'error',
        lastSyncError: 'The TradeTally spreadsheet was deleted'
      },
      notion: { enabled: false }
    }))
    const wrapper = mount(ExportSyncCard)
    await flushPromises()
    const row = wrapper.get('[data-provider="google_sheets"]')
    expect(row.text()).toContain('The TradeTally spreadsheet was deleted')
    expect(row.findAll('button').some(button => button.text() === 'Reconnect')).toBe(true)
    expect(row.find('a').exists()).toBe(false)
  })

  it('offers reconnect, not sync, for a spreadsheet whose setup did not finish', async () => {
    apiMock.get.mockResolvedValue(status({
      google_sheets: { enabled: true, connected: true, status: 'needs_setup' },
      notion: { enabled: false }
    }))
    const wrapper = mount(ExportSyncCard)
    await flushPromises()
    const row = wrapper.get('[data-provider="google_sheets"]')
    expect(row.text()).toContain('Setup did not finish. Reconnect to create the spreadsheet.')
    const buttons = row.findAll('button').map(button => button.text())
    expect(buttons).toContain('Reconnect')
    expect(buttons).not.toContain('Sync now')
  })

  it('lets the user pick a Notion page when setup is needed', async () => {
    apiMock.get.mockImplementation(async url => {
      if (url === '/export-sync/notion/pages') {
        return { data: { pages: [{ id: '11111111-1111-1111-1111-111111111111', title: 'Journal' }, { id: '22222222-2222-2222-2222-222222222222', title: 'Trading' }] } }
      }
      return status({ google_sheets: { enabled: false }, notion: { enabled: true, connected: true, status: 'needs_setup' } })
    })
    apiMock.post.mockResolvedValue({ data: { success: true } })

    const wrapper = mount(ExportSyncCard)
    await flushPromises()

    const select = selectHandle(wrapper, '#export-sync-notion-page')
    expect(select.labels()).toContain('Journal')
    await select.setValue('22222222-2222-2222-2222-222222222222')
    await wrapper.findAll('button').find(button => button.text() === 'Create database').trigger('click')
    await flushPromises()
    expect(apiMock.post).toHaveBeenCalledWith('/export-sync/notion/setup', { pageId: '22222222-2222-2222-2222-222222222222' })
    wrapper.unmount()
  })

  it('shows the OAuth callback result for its own provider', async () => {
    window.location.search = '?provider=google_sheets&error=scope_denied'
    apiMock.get.mockResolvedValue(status({ google_sheets: { enabled: true, connected: false }, notion: { enabled: false } }))
    const wrapper = mount(ExportSyncCard)
    await flushPromises()
    expect(wrapper.text()).toContain('Google Drive file access was not granted')
  })

  it('explains the Pro requirement when connect is refused', async () => {
    apiMock.get.mockResolvedValue(status({ google_sheets: { enabled: true, connected: false }, notion: { enabled: false } }))
    apiMock.post.mockRejectedValue({ response: { status: 403, data: { error: 'Pro tier required' } } })
    const wrapper = mount(ExportSyncCard)
    await flushPromises()
    await wrapper.get('[data-provider="google_sheets"] button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('requires a Pro subscription')
    expect(assignSpy).not.toHaveBeenCalled()
  })
})
