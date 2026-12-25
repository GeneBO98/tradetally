import { onBeforeUnmount, ref } from 'vue'
import api from '@/services/api'

// Quick at first so short work feels immediate, then slower: a local model can
// take many minutes, and the API limits how often one browser may ask.
const pollDelay = attempt => Math.min(1000 * 1.4 ** attempt, 15000)
// How long to keep asking when the server cannot be reached at all. Work it
// reports as running is waited for as long as it takes.
const CONTACT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Work that carries on when the user leaves the page. `start` begins it,
 * `resume` picks it up again (call it when the page opens), and the outcome
 * goes to `onDone` or `onFailed` either way. Leaving only stops the asking.
 *
 * @param {string} kind - Matches the kind the route was registered with
 * @param {Object} options
 * @param {Function} options.onDone - (body, { resumed, input })
 * @param {Function} options.onFailed - (error, { resumed, input }), where error has the shape of an API error
 * @param {boolean} options.keep - Return the result on every visit until `clear()` or the next start, for results stored nowhere else
 */
export function useBackgroundTask(kind, { onDone, onFailed, keep = false }) {
  const running = ref(false)
  // Text the user typed for the work now running, when the server keeps it.
  const input = ref(null)
  let shown = null
  // Whichever start or resume came last owns the state; older ones stop.
  let turn = 0
  onBeforeUnmount(() => { turn++ })

  const read = async subject =>
    (await api.get(`/background-tasks/${kind}`, { params: { subject } })).data?.task || null
  const forget = run_id => { api.delete(`/background-tasks/${run_id}`).catch(() => {}) }

  async function settle(task, resumed) {
    const context = { resumed, input: task.input }
    running.value = false
    if (task.status === 'done') {
      if (keep) shown = task.run_id
      else forget(task.run_id)
      await onDone(task.response_body, context)
    } else {
      forget(task.run_id)
      await onFailed({ response: { status: task.response_status, data: task.response_body } }, context)
    }
  }

  async function follow(mine, subject, resumed) {
    let lastContact = Date.now()
    for (let attempt = 0; ; attempt++) {
      await new Promise(resolve => setTimeout(resolve, pollDelay(attempt)))
      if (mine !== turn) return
      let task
      try {
        task = await read(subject)
        lastContact = Date.now()
      } catch (error) {
        if (mine !== turn) return
        const refused = [401, 403, 404].includes(error.response?.status)
        if (!refused && Date.now() - lastContact < CONTACT_TIMEOUT_MS) continue
        running.value = false
        return onFailed(error, { resumed, input: input.value })
      }
      if (mine !== turn) return
      if (task?.status === 'running') continue
      if (task) return settle(task, resumed)
      // Another window showed the outcome first.
      running.value = false
      return onFailed({ response: { data: { error: 'This finished in another window. Reload the page to see the result.' } } }, { resumed, input: input.value })
    }
  }

  /**
   * Begin the work. `onStarted` gets the server's reply, with
   * `already_running` set when this joined work that was under way.
   */
  async function start(url, payload, { subject = '', onStarted, ...config } = {}) {
    const mine = ++turn
    running.value = true
    shown = null
    let response
    try {
      response = await api.post(url, payload, { ...config, params: { ...config.params, background: true, subject } })
    } catch (error) {
      if (mine !== turn) return
      // The connection dropped, so the work may have begun all the same.
      const task = error.response ? null : await read(subject).catch(() => null)
      if (mine !== turn) return
      if (task?.status === 'running') return follow(mine, subject, false)
      running.value = false
      return onFailed(error, { resumed: false, input: null })
    }
    if (mine !== turn) return
    // A server without background work answers with the result itself.
    if (!response.data?.background) {
      running.value = false
      return onDone(response.data, { resumed: false, input: null })
    }
    onStarted?.(response.data)
    return follow(mine, subject, false)
  }

  /** Pick up work left running, or an outcome not shown yet. */
  async function resume(subject = '') {
    const mine = ++turn
    running.value = false
    input.value = null
    let task
    try {
      task = await read(subject)
    } catch {
      return
    }
    if (mine !== turn || !task) return
    input.value = task.input
    if (task.status !== 'running') return settle(task, true)
    running.value = true
    return follow(mine, subject, true)
  }

  /** The kept result has been used or replaced. */
  function clear() {
    if (shown) forget(shown)
    shown = null
  }

  return { running, input, start, resume, clear }
}
