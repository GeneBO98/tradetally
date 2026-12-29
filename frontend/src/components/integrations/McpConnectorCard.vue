<template>
  <section
    v-if="info && info.enabled"
    class="card"
    data-tour="integration-mcp"
    aria-labelledby="mcp-connector-heading"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 id="mcp-connector-heading" class="heading-section">AI assistants (MCP)</h3>
          <p class="mt-2 max-w-3xl text-sm leading-6 text-gray-600 dark:text-gray-400">
            Connect TradeTally to Claude, ChatGPT, Cursor or any app that supports remote MCP servers, then ask questions about your own trades, journal and performance. The connection is read-only: assistants can look at your data but cannot change it.
          </p>
        </div>
        <CollapseToggle :open="open" label="AI assistants" controls="integrations-mcp-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-mcp-body">

      <p
        v-if="!info.tierOk"
        class="mt-3 text-sm text-gray-700 dark:text-gray-300"
        data-testid="mcp-tier-note"
      >
        Connecting an assistant needs the Pro plan. You can set it up now, but questions will only be answered once your account is on Pro.
      </p>

      <div class="mt-5">
        <label for="mcp-server-url" class="label">Server URL</label>
        <div class="flex flex-col gap-2 sm:flex-row">
          <input
            id="mcp-server-url"
            type="text"
            readonly
            class="input w-full font-mono text-xs"
            :value="info.serverUrl"
            data-testid="mcp-server-url"
            @focus="$event.target.select()"
          />
          <button type="button" class="btn-secondary shrink-0" data-testid="mcp-copy" @click="copyUrl">
            {{ copied ? 'Copied' : 'Copy URL' }}
          </button>
        </div>
        <p v-if="copyFailed" class="mt-2 text-xs text-red-600 dark:text-red-400" role="alert">
          Could not copy. Select the URL and copy it manually.
        </p>
      </div>

      <div class="mt-6 grid gap-6 lg:grid-cols-2">
        <div data-testid="mcp-steps-claude">
          <h4 class="heading-sub">Claude</h4>
          <ol class="mt-2 list-decimal space-y-1 pl-5 text-sm text-gray-700 dark:text-gray-300">
            <li>In Claude, open Customize, then Connectors.</li>
            <li>Choose Add, then Add custom connector.</li>
            <li>Name it TradeTally, paste the server URL and choose Add.</li>
            <li>Choose Connect, sign in to TradeTally and approve the access.</li>
            <li>In a chat, open the + menu, then Connectors, and turn TradeTally on.</li>
          </ol>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            On Team and Enterprise plans an owner adds the connector under Organization settings, then Connectors, and each member connects their own account.
          </p>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            Claude Code: <code class="font-mono">claude mcp add --transport http tradetally {{ info.serverUrl }}</code>, then run /mcp to sign in.
          </p>
        </div>

        <div data-testid="mcp-steps-chatgpt">
          <h4 class="heading-sub">ChatGPT</h4>
          <ol class="mt-2 list-decimal space-y-1 pl-5 text-sm text-gray-700 dark:text-gray-300">
            <li>On chatgpt.com, open Plugins, choose the + button, then Add custom MCP server.</li>
            <li>Name it TradeTally and paste the server URL under Connection.</li>
            <li>Set Authentication to OAuth.</li>
            <li>Choose I understand and want to continue, then Create as a plugin, and install it.</li>
            <li>In a new chat, type @ and pick TradeTally. Sign in to TradeTally and approve the access when ChatGPT asks.</li>
          </ol>
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400" data-testid="mcp-chatgpt-plans">
            ChatGPT allows custom MCP servers on Business, Enterprise and Edu workspaces, on the web only, and on Business only admins and owners can add them. Pro accounts can connect it with read and fetch permissions. If your ChatGPT shows Apps in settings instead of Plugins, use Apps, then Create, and pick OAuth.
          </p>
        </div>
      </div>

      <div class="mt-6" data-testid="mcp-steps-other">
        <h4 class="heading-sub">Cursor and other apps</h4>
        <p class="mt-2 text-sm text-gray-700 dark:text-gray-300">
          Add the server URL as a remote (HTTP) MCP server and sign in when asked. If the app cannot sign in, create a read-only API key on your
          <router-link to="/profile" class="text-primary-700 hover:text-primary-800 dark:text-primary-400">profile page</router-link>
          and send it as a bearer token, for example in Cursor's mcp.json:
        </p>
        <pre class="mt-2 overflow-x-auto rounded-lg bg-gray-50 p-3 font-mono text-xs text-gray-800 dark:bg-gray-900/40 dark:text-gray-200" data-testid="mcp-cursor-config">{{ cursorConfig }}</pre>
      </div>

      <div v-if="tools.length" class="mt-6">
        <h4 class="heading-sub">What assistants can look up</h4>
        <ul class="mt-2 divide-y divide-gray-200 dark:divide-gray-700" data-testid="mcp-tools">
          <li v-for="tool in tools" :key="tool.name" class="py-2">
            <p class="text-sm font-medium text-gray-900 dark:text-gray-100">{{ tool.title }}</p>
            <p class="text-xs text-gray-600 dark:text-gray-400">{{ tool.description }}</p>
          </li>
        </ul>
      </div>

      <p class="mt-4 text-xs text-gray-500 dark:text-gray-400">
        Each connection only sees your own journal. Remove the connector in the assistant's settings to stop it, or delete the API key you gave it.
      </p>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onMounted, ref } from 'vue'
import api from '@/services/api'

const { open, toggle } = useCollapsibleSection('integrations.mcp')

const info = ref(null)
const copied = ref(false)
const copyFailed = ref(false)

const tools = computed(() => (Array.isArray(info.value?.tools) ? info.value.tools : []))

const cursorConfig = computed(() => JSON.stringify({
  mcpServers: {
    tradetally: {
      url: info.value?.serverUrl || '',
      headers: { Authorization: 'Bearer ${env:TRADETALLY_API_KEY}' }
    }
  }
}, null, 2))

async function loadInfo() {
  try {
    const response = await api.get('/mcp/info')
    info.value = response.data
  } catch {
    // Not available on this server: render nothing.
    info.value = null
  }
}

async function copyUrl() {
  copyFailed.value = false
  try {
    await navigator.clipboard.writeText(info.value.serverUrl)
    copied.value = true
  } catch {
    copyFailed.value = true
  }
}

onMounted(loadInfo)
</script>
