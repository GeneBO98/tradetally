import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  push: vi.fn(),
  query: {}
}))

vi.mock('@/services/api', () => ({ default: mocks.api }))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
  useRoute: () => ({ query: mocks.query, fullPath: '/oauth/authorize' })
}))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: true, user: { email: 'trader@example.com' } })
}))

import AuthorizeView from './AuthorizeView.vue'

const MCP = 'https://app.example.com/api/mcp'

function consent(client = {}) {
  return {
    needs_consent: true,
    client: {
      name: 'Claude', description: null, logo_url: null, website_url: 'https://claude.ai/',
      self_registered: true, redirect_host: 'claude.ai', loopback_redirect: false, client_id_host: 'claude.ai',
      ...client
    },
    scopes: ['trades:read', 'analytics:read', 'mystery:scope'],
    resource: MCP,
    state: 'st',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback'
  }
}

async function mountView(data) {
  mocks.api.get.mockResolvedValue({ data })
  const wrapper = mount(AuthorizeView)
  await flushPromises()
  return wrapper
}

describe('AuthorizeView consent for MCP clients', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(mocks.query, {
      response_type: 'code',
      client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      scope: 'trades:read analytics:read openid',
      state: 'st',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256'
    })
  })

  it('lists every granted scope, including ones without a label', async () => {
    const wrapper = await mountView(consent())
    const text = wrapper.text()
    expect(text).toContain('Read your trades and journal')
    expect(text).toContain('Read your performance analytics')
    expect(text).toContain('mystery:scope')
  })

  it('shows where the code is sent and warns for loopback redirects', async () => {
    const remote = await mountView(consent())
    expect(remote.find('[data-testid="oauth-redirect-info"]').text()).toContain('claude.ai')
    expect(remote.find('[data-testid="oauth-loopback-warning"]').exists()).toBe(false)

    const local = await mountView(consent({ redirect_host: '127.0.0.1:8787', loopback_redirect: true, client_id_host: null }))
    expect(local.find('[data-testid="oauth-redirect-info"]').text()).toContain('127.0.0.1:8787')
    expect(local.find('[data-testid="oauth-loopback-warning"]').exists()).toBe(true)
  })

  it('approves the scopes and resource the consent screen showed, with PKCE', async () => {
    mocks.api.post.mockResolvedValue({ data: {} })
    const wrapper = await mountView(consent())
    await wrapper.find('button.btn-primary').trigger('click')
    await flushPromises()
    expect(mocks.api.post).toHaveBeenCalledWith('/oauth/authorize', expect.objectContaining({
      scope: 'trades:read analytics:read mystery:scope',
      resource: MCP,
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      approved: true
    }))
  })
})
