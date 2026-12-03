import { mount, flushPromises, RouterLinkStub } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn() }
}))

vi.mock('@/services/api', () => ({ default: mocks.api }))

import McpConnectorCard from './McpConnectorCard.vue'

const SERVER_URL = 'https://app.example.com/api/mcp'

function info(overrides = {}) {
  return {
    enabled: true,
    serverUrl: SERVER_URL,
    requiredTier: 'pro',
    tierOk: true,
    scopes: ['trades:read', 'analytics:read', 'accounts:read'],
    tools: [
      { name: 'get_performance_summary', title: 'Performance summary', description: 'Aggregate statistics for closed trades.' },
      { name: 'list_trades', title: 'List trades', description: 'List individual trades matching filters.' }
    ],
    ...overrides
  }
}

async function mountCard(data = info()) {
  mocks.api.get.mockResolvedValue({ data })
  const wrapper = mount(McpConnectorCard, { global: { stubs: { RouterLink: RouterLinkStub } } })
  await flushPromises()
  return wrapper
}

describe('McpConnectorCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders nothing when the server is disabled or the endpoint is missing', async () => {
    const disabled = await mountCard({ enabled: false })
    expect(disabled.find('[data-tour="integration-mcp"]').exists()).toBe(false)

    mocks.api.get.mockRejectedValue({ response: { status: 404 } })
    const missing = mount(McpConnectorCard, { global: { stubs: { RouterLink: RouterLinkStub } } })
    await flushPromises()
    expect(missing.find('[data-tour="integration-mcp"]').exists()).toBe(false)
  })

  it('fetches its own status and shows the server URL', async () => {
    const wrapper = await mountCard()
    expect(mocks.api.get).toHaveBeenCalledWith('/mcp/info')
    expect(wrapper.find('[data-tour="integration-mcp"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mcp-server-url"]').element.value).toBe(SERVER_URL)
  })

  it('copies the URL', async () => {
    const writeText = vi.fn().mockResolvedValue()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = await mountCard()
    await wrapper.find('[data-testid="mcp-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(SERVER_URL)
    expect(wrapper.find('[data-testid="mcp-copy"]').text()).toBe('Copied')
  })

  it('explains a failed copy', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true })
    const wrapper = await mountCard()
    await wrapper.find('[data-testid="mcp-copy"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toMatch(/copy it manually/)
  })

  it('shows setup steps for Claude, ChatGPT and other apps', async () => {
    const wrapper = await mountCard()
    expect(wrapper.find('[data-testid="mcp-steps-claude"]').text()).toMatch(/Add custom connector/)
    expect(wrapper.find('[data-testid="mcp-steps-claude"]').text()).toContain(`claude mcp add --transport http tradetally ${SERVER_URL}`)
    expect(wrapper.find('[data-testid="mcp-steps-chatgpt"]').text()).toMatch(/Add custom MCP server/)
    expect(wrapper.find('[data-testid="mcp-steps-chatgpt"]').text()).toMatch(/Create as a plugin/)
    expect(wrapper.find('[data-testid="mcp-chatgpt-plans"]').text()).toMatch(/Business, Enterprise and Edu/)
    const config = JSON.parse(wrapper.find('[data-testid="mcp-cursor-config"]').text())
    expect(config.mcpServers.tradetally.url).toBe(SERVER_URL)
    expect(config.mcpServers.tradetally.headers.Authorization).toBe('Bearer ${env:TRADETALLY_API_KEY}')
  })

  it('lists the tools', async () => {
    const wrapper = await mountCard()
    const items = wrapper.findAll('[data-testid="mcp-tools"] li')
    expect(items).toHaveLength(2)
    expect(items[0].text()).toContain('Performance summary')
  })

  it('notes the plan requirement only when the account is below Pro', async () => {
    const pro = await mountCard()
    expect(pro.find('[data-testid="mcp-tier-note"]').exists()).toBe(false)
    const free = await mountCard(info({ tierOk: false }))
    expect(free.find('[data-testid="mcp-tier-note"]').text()).toMatch(/Pro plan/)
  })
})
