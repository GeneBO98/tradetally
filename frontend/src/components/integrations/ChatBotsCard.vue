<template>
  <section
    v-if="status && status.enabled"
    class="card"
    data-tour="integration-chat-bots"
    aria-labelledby="chat-bots-heading"
  >
    <div class="card-body">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 id="chat-bots-heading" class="heading-section">Telegram and Discord</h3>
          <p class="mt-2 max-w-3xl text-sm leading-6 text-gray-600 dark:text-gray-400">
            Check your P&amp;L, see recent trades, add journal notes and get a share card from a private chat with the TradeTally bot. Optionally receive a daily recap after your session.
          </p>
        </div>
        <CollapseToggle :open="open" label="Telegram and Discord" controls="integrations-chat-bots-body" @toggle="toggle" />
      </div>

      <div v-show="open" id="integrations-chat-bots-body">

      <div
        v-for="platform in platformList"
        :key="platform.key"
        class="mt-6 border-t border-gray-200 pt-5 dark:border-gray-700"
        :data-testid="`chat-bots-${platform.key}`"
      >
        <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h4 class="heading-card">{{ platform.label }}</h4>
            <p v-if="platform.link" class="mt-1 text-sm text-gray-600 dark:text-gray-400">
              Connected{{ platform.link.username ? ` as ${platform.link.username}` : '' }}.
            </p>
            <p v-else class="mt-1 text-sm text-gray-600 dark:text-gray-400">Not connected.</p>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <button
              v-if="!platform.link"
              type="button"
              class="btn-primary"
              :disabled="busy[platform.key]"
              :data-testid="`chat-bots-${platform.key}-connect`"
              @click="connect(platform.key)"
            >
              Connect {{ platform.label }}
            </button>
            <button
              v-else
              type="button"
              class="text-sm font-medium text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300"
              :disabled="busy[platform.key]"
              :data-testid="`chat-bots-${platform.key}-disconnect`"
              @click="confirmDisconnect(platform.key)"
            >
              Disconnect
            </button>
          </div>
        </div>

        <!-- Pending link instructions -->
        <div
          v-if="!platform.link && pending[platform.key]"
          class="mt-4 rounded-lg border border-gray-200 p-4 dark:border-gray-700"
          :data-testid="`chat-bots-${platform.key}-pending`"
        >
          <template v-if="platform.key === 'telegram'">
            <p class="text-sm text-gray-900 dark:text-gray-100">
              Open Telegram and press Start in the chat with the bot to finish linking.
            </p>
            <a
              :href="pending.telegram.deepLink"
              target="_blank"
              rel="noopener noreferrer"
              class="btn-secondary mt-3 inline-flex"
              data-testid="chat-bots-telegram-open"
            >
              Open Telegram
            </a>
          </template>
          <template v-else>
            <ol class="list-decimal space-y-3 pl-5 text-sm text-gray-900 dark:text-gray-100">
              <li>
                Add the TradeTally app to your Discord account.
                <a
                  v-if="pending.discord.installUrl"
                  :href="pending.discord.installUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="btn-link ml-1"
                  data-testid="chat-bots-discord-install"
                >
                  Add to Discord
                </a>
              </li>
              <li>
                In a direct message with the app, run this command:
                <div class="mt-2 flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    readonly
                    class="input w-full font-mono text-xs"
                    :value="pending.discord.command"
                    aria-label="Discord link command"
                    data-testid="chat-bots-discord-command"
                    @focus="$event.target.select()"
                  />
                  <button type="button" class="btn-secondary shrink-0" @click="copyCommand">
                    {{ copied ? 'Copied' : 'Copy' }}
                  </button>
                </div>
              </li>
            </ol>
          </template>
          <p class="mt-3 text-xs text-gray-500 dark:text-gray-400">
            This link works once and expires in 10 minutes.
          </p>
          <button
            type="button"
            class="btn-link mt-2"
            :data-testid="`chat-bots-${platform.key}-check`"
            @click="loadStatus"
          >
            I have linked it
          </button>
        </div>

        <!-- Delivery problem -->
        <div
          v-if="platform.link && platform.link.deliveryError"
          class="callout-danger mt-4"
          :data-testid="`chat-bots-${platform.key}-delivery-error`"
        >
          <p class="text-sm">
            <template v-if="platform.key === 'discord'">
              Messages to this chat are not being delivered. Make sure you have not blocked the app and that direct messages from it are allowed. This notice clears when the next recap or alert reaches you.
            </template>
            <template v-else>
              Messages to this chat are not being delivered. Make sure you have not blocked the bot, then send it /help.
            </template>
          </p>
        </div>

        <!-- Settings -->
        <fieldset
          v-if="platform.link"
          class="mt-4"
          :disabled="saving[platform.key]"
        >
          <legend class="sr-only">{{ platform.label }} notifications</legend>

          <label class="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              class="checkbox mt-0.5"
              :checked="platform.link.recapEnabled"
              :data-testid="`chat-bots-${platform.key}-recap`"
              @change="updateSetting(platform.key, 'recapEnabled', $event.target.checked)"
            />
            <span>
              <span class="block text-sm text-gray-900 dark:text-gray-100">Daily recap</span>
              <span class="block text-xs text-gray-500 dark:text-gray-400">
                A P&amp;L summary on days you closed trades.
              </span>
            </span>
          </label>

          <div v-if="platform.link.recapEnabled" class="ml-7 mt-3 max-w-xs">
            <label class="label" :for="`chat-bots-${platform.key}-recap-time`">Send after</label>
            <input
              :id="`chat-bots-${platform.key}-recap-time`"
              type="time"
              class="input w-full"
              :value="platform.link.recapTime"
              :data-testid="`chat-bots-${platform.key}-recap-time`"
              @change="onTimeChange(platform.key, $event)"
            />
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
              In your profile timezone ({{ status.timezone || 'UTC' }}).
            </p>
          </div>

          <label
            class="mt-4 flex items-start gap-3"
            :class="status.tradeAlertsAvailable ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'"
          >
            <input
              type="checkbox"
              class="checkbox mt-0.5"
              :checked="platform.link.tradeAlertsEnabled"
              :disabled="!status.tradeAlertsAvailable && !platform.link.tradeAlertsEnabled"
              :data-testid="`chat-bots-${platform.key}-alerts`"
              @change="updateSetting(platform.key, 'tradeAlertsEnabled', $event.target.checked)"
            />
            <span>
              <span class="block text-sm text-gray-900 dark:text-gray-100">Trade-closed alerts</span>
              <span class="block text-xs text-gray-500 dark:text-gray-400">
                A message when a trade closes. Large imports and broker syncs send one summary.
              </span>
              <span
                v-if="!status.tradeAlertsAvailable"
                class="block text-xs text-gray-500 dark:text-gray-400"
                :data-testid="`chat-bots-${platform.key}-alerts-pro`"
              >
                Trade-closed alerts are part of Pro.
              </span>
            </span>
          </label>
        </fieldset>
      </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import CollapseToggle from '@/components/common/CollapseToggle.vue'
import { useCollapsibleSection } from '@/composables/useCollapsibleSection'
import { computed, onMounted, reactive, ref } from 'vue'
import api from '@/services/api'
import { useNotification } from '@/composables/useNotification'

const { open, toggle } = useCollapsibleSection('integrations.chat-bots')

const { showConfirmation, showError, showSuccess } = useNotification()

const LABELS = { telegram: 'Telegram', discord: 'Discord' }

const status = ref(null)
const pending = reactive({ telegram: null, discord: null })
const busy = reactive({ telegram: false, discord: false })
const saving = reactive({ telegram: false, discord: false })
const copied = ref(false)

const platformList = computed(() => {
  const platforms = status.value?.platforms || {}
  return ['telegram', 'discord']
    .filter((key) => platforms[key]?.enabled)
    .map((key) => ({ key, label: LABELS[key], link: platforms[key].link || null }))
})

function errorMessage(error, fallback) {
  return error?.response?.data?.message || error?.response?.data?.error || fallback
}

async function loadStatus() {
  try {
    const response = await api.get('/chat-bots/status')
    status.value = response.data
    for (const key of ['telegram', 'discord']) {
      if (response.data?.platforms?.[key]?.link) pending[key] = null
    }
  } catch {
    // Not available on this server: render nothing.
    status.value = null
  }
}

function setLink(key, link) {
  const platforms = { ...(status.value?.platforms || {}) }
  platforms[key] = { ...platforms[key], link }
  status.value = { ...status.value, platforms }
}

async function connect(key) {
  busy[key] = true
  try {
    const response = await api.post(`/chat-bots/${key}/link-code`)
    pending[key] = response.data
    copied.value = false
  } catch (error) {
    showError(LABELS[key], errorMessage(error, `Could not start connecting ${LABELS[key]}.`))
  } finally {
    busy[key] = false
  }
}

function confirmDisconnect(key) {
  showConfirmation(
    `Disconnect ${LABELS[key]}`,
    `The bot stops answering in this ${LABELS[key]} account and recaps and alerts stop. You can connect again at any time.`,
    async () => {
      busy[key] = true
      try {
        await api.delete(`/chat-bots/${key}`)
        setLink(key, null)
        showSuccess(LABELS[key], `${LABELS[key]} disconnected.`)
      } catch (error) {
        showError(LABELS[key], errorMessage(error, `Could not disconnect ${LABELS[key]}.`))
      } finally {
        busy[key] = false
      }
    }
  )
}

async function copyCommand() {
  try {
    await navigator.clipboard.writeText(pending.discord?.command || '')
    copied.value = true
  } catch {
    showError('Discord', 'Could not copy. Select the command and copy it manually.')
  }
}

async function updateSetting(key, field, value) {
  const current = status.value?.platforms?.[key]?.link
  if (!current) return
  setLink(key, { ...current, [field]: value })
  saving[key] = true
  try {
    const response = await api.put(`/chat-bots/${key}/settings`, { [field]: value })
    setLink(key, response.data.link)
  } catch (error) {
    setLink(key, current)
    showError(LABELS[key], errorMessage(error, 'Could not save the setting.'))
  } finally {
    saving[key] = false
  }
}

function onTimeChange(key, event) {
  const value = event.target.value
  if (/^\d{2}:\d{2}$/.test(value)) updateSetting(key, 'recapTime', value)
}

onMounted(loadStatus)
</script>
