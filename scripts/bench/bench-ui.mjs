#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const DEFAULT_CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean)

function findChromeBinary() {
  for (const candidate of DEFAULT_CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH environment variable.')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl)
      this.ws.addEventListener('open', resolve)
      this.ws.addEventListener('error', (err) => reject(err.error || new Error('CDP WebSocket error')))
      this.ws.addEventListener('message', (event) => {
        const msg = JSON.parse(String(event.data))
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) {
            rej(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`))
          } else {
            res(msg.result)
          }
          return
        }
        if (msg.method && this.listeners.has(msg.method)) {
          for (const handler of this.listeners.get(msg.method)) {
            handler(msg.params)
          }
        }
      })
    })
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, [])
    }
    this.listeners.get(method).push(handler)
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val) },
        reject: (err) => { clearTimeout(timer); reject(err) }
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'Runtime evaluation failed'
      )
    }
    return result.result?.value
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Ignore close errors
      }
    }
  }
}

async function launchChrome(port) {
  const chromeBin = findChromeBinary()
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tradetally-bench-chrome-'))
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--window-size=1440,900',
    'about:blank'
  ]

  const proc = spawn(chromeBin, args, { stdio: 'ignore' })

  let targetWsUrl = null
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (res.ok) {
        const targets = await res.json()
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        if (page) {
          targetWsUrl = page.webSocketDebuggerUrl
          break
        }
      }
    } catch {
      // Wait for Chrome CDP socket
    }
    await sleep(100)
  }

  if (!targetWsUrl) {
    proc.kill('SIGKILL')
    throw new Error('Timed out waiting for headless Chrome DevTools endpoint')
  }

  return {
    proc,
    targetWsUrl,
    cleanup() {
      try {
        proc.kill('SIGTERM')
      } catch {
        // Ignore
      }
      setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }, 1500).unref()
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true })
      } catch {
        // Ignore
      }
    }
  }
}

function createNetworkTracker(cdp) {
  let active = null
  const inflight = new Map()

  cdp.on('Network.requestWillBeSent', (params) => {
    const url = params.request?.url || ''
    const method = params.request?.method || 'GET'
    const isApi = url.includes('/api/') && !url.includes('/notifications/stream')
    const isAsset = url.includes('/assets/')
    const entry = {
      id: params.requestId,
      url,
      method,
      isApi,
      isAsset,
      startTime: performance.now(),
      status: null,
      bytes: 0,
      done: false
    }
    inflight.set(params.requestId, entry)
    if (active) {
      active.requests.push(entry)
    }
  })

  cdp.on('Network.responseReceived', (params) => {
    const entry = inflight.get(params.requestId)
    if (entry) {
      entry.status = params.response?.status ?? null
    }
  })

  cdp.on('Network.loadingFinished', (params) => {
    const entry = inflight.get(params.requestId)
    if (entry) {
      entry.bytes = params.encodedDataLength || 0
      entry.done = true
      entry.endTime = performance.now()
      inflight.delete(params.requestId)
    }
  })

  cdp.on('Network.loadingFailed', (params) => {
    const entry = inflight.get(params.requestId)
    if (entry) {
      entry.failed = true
      entry.done = true
      entry.endTime = performance.now()
      inflight.delete(params.requestId)
    }
  })

  return {
    startStep() {
      active = { requests: [], startedAt: performance.now() }
      return active
    },
    getInflightApiCount() {
      let count = 0
      for (const req of inflight.values()) {
        if (req.isApi) count += 1
      }
      return count
    },
    summarizeStep(step) {
      const apiRequests = step.requests.filter((r) => r.isApi)
      const assetRequests = step.requests.filter((r) => r.isAsset)
      const apiBytes = apiRequests.reduce((sum, r) => sum + (r.bytes || 0), 0)
      const assetBytes = assetRequests.reduce((sum, r) => sum + (r.bytes || 0), 0)
      const apiEndpoints = {}
      for (const r of apiRequests) {
        try {
          const parsed = new URL(r.url)
          const key = `${r.method} ${parsed.pathname}`
          apiEndpoints[key] = (apiEndpoints[key] || 0) + 1
        } catch {
          // Ignore malformed URLs
        }
      }
      return {
        api_request_count: apiRequests.length,
        api_bytes: apiBytes,
        asset_request_count: assetRequests.length,
        asset_bytes: assetBytes,
        api_breakdown: apiEndpoints
      }
    }
  }
}

async function waitForCondition(cdp, predicateJs, { timeoutMs = 15000, pollMs = 25 } = {}) {
  const start = performance.now()
  while (performance.now() - start < timeoutMs) {
    const ok = await cdp.evaluate(predicateJs)
    if (ok) return performance.now() - start
    await sleep(pollMs)
  }
  return null
}

async function waitForNetworkQuiet(tracker, { quietMs = 350, timeoutMs = 10000 } = {}) {
  const start = performance.now()
  let quietSince = null
  while (performance.now() - start < timeoutMs) {
    if (tracker.getInflightApiCount() === 0) {
      if (quietSince === null) quietSince = performance.now()
      if (performance.now() - quietSince >= quietMs) {
        return performance.now() - start - quietMs
      }
    } else {
      quietSince = null
    }
    await sleep(25)
  }
  return performance.now() - start
}

async function resetLongTasks(cdp) {
  await cdp.evaluate(`(() => { window.__benchLongTasks = []; })()`)
}

async function readLongTasks(cdp) {
  return await cdp.evaluate(`(() => {
    const tasks = window.__benchLongTasks || [];
    const totalMs = tasks.reduce((sum, d) => sum + d, 0);
    const maxMs = tasks.reduce((m, d) => Math.max(m, d), 0);
    return { count: tasks.length, total_ms: Number(totalMs.toFixed(1)), max_ms: Number(maxMs.toFixed(1)) };
  })()`)
}

async function clickNavLink(cdp, targetPath, { expandGroupText = null, hoverFirstMs = 80 } = {}) {
  if (expandGroupText) {
    await cdp.evaluate(`(() => {
      const link = document.querySelector('a[href="${targetPath}"]');
      if (link && link.offsetParent !== null) return true;
      const buttons = Array.from(document.querySelectorAll('aside button, nav button'));
      const btn = buttons.find(b => (b.textContent || '').trim().includes(${JSON.stringify(expandGroupText)}));
      if (btn) btn.click();
      return Boolean(btn);
    })()`)
    await sleep(120)
  }

  // Hover first to measure real-world hover-to-click prefetch benefit
  const found = await cdp.evaluate(`(() => {
    const link = document.querySelector('a[href="${targetPath}"]');
    if (!link) return false;
    link.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    link.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    return true;
  })()`)

  if (found && hoverFirstMs > 0) {
    await sleep(hoverFirstMs)
  }

  return await cdp.evaluate(`(() => {
    const link = document.querySelector('a[href="${targetPath}"]');
    if (link) {
      link.click();
      return 'clicked_link';
    }
    // Fallback for older versions whose top nav didn't expose a direct link
    window.history.pushState({}, '', ${JSON.stringify(targetPath)});
    window.dispatchEvent(new PopStateEvent('popstate'));
    return 'history_push';
  })()`)
}

const SPINNER_FREE_PREDICATE = `(() => {
  const main = document.querySelector('main') || document.body;
  const textLen = (main.innerText || '').trim().length;
  const bigSpinner = main.querySelector('.spinner-lg, .animate-spin.h-12');
  return textLen > 40 && !bigSpinner;
})()`

async function measureNavigation(cdp, tracker, {
  targetPath,
  expectedPathPrefix = targetPath,
  expandGroupText = null,
  hoverFirstMs = 80,
  customReadyPredicate = null
}) {
  await resetLongTasks(cdp)
  const step = tracker.startStep()
  const t0 = performance.now()

  const method = await clickNavLink(cdp, targetPath, { expandGroupText, hoverFirstMs })
  const clickTs = performance.now()

  const readyPredicate = customReadyPredicate || `(() => {
    if (!window.location.pathname.startsWith(${JSON.stringify(expectedPathPrefix)})) return false;
    return ${SPINNER_FREE_PREDICATE};
  })()`

  const paintAfterClickMs = await waitForCondition(cdp, readyPredicate, { timeoutMs: 12000 })
  await waitForNetworkQuiet(tracker, { quietMs: 350, timeoutMs: 8000 })
  const settledMs = performance.now() - clickTs
  const net = tracker.summarizeStep(step)
  const longTasks = await readLongTasks(cdp)
  console.log(`[UI] ${targetPath} (${method}): paint=${paintAfterClickMs?.toFixed(1) ?? 'timeout'}ms, settled=${settledMs.toFixed(1)}ms, api=${net.api_request_count} req`)

  return {
    target: targetPath,
    nav_method: method,
    hover_ms: hoverFirstMs,
    paint_ms: paintAfterClickMs === null ? null : Number(paintAfterClickMs.toFixed(1)),
    settled_ms: Number(settledMs.toFixed(1)),
    total_from_hover_ms: Number((performance.now() - t0).toFixed(1)),
    long_tasks: longTasks,
    ...net
  }
}

export async function benchmarkUi({
  baseUrl = process.env.BENCH_UI_URL || 'http://127.0.0.1:4173',
  email = process.env.BENCH_EMAIL || 'demo@example.com',
  password = process.env.BENCH_PASSWORD || 'DemoUser25',
  chromePort = 9222 + Math.floor(Math.random() * 500)
} = {}) {
  const chrome = await launchChrome(chromePort)
  const cdp = new CDPClient(chrome.targetWsUrl)

  try {
    await cdp.connect()
    await cdp.send('Page.enable')
    await cdp.send('Network.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    // Install long-task & paint observers before any page script runs
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__benchLongTasks = [];
        window.__benchPaints = {};
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              window.__benchLongTasks.push(entry.duration);
            }
          }).observe({ type: 'longtask', buffered: true });
        } catch {}
        try {
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              window.__benchPaints[entry.name] = entry.startTime;
            }
          }).observe({ type: 'paint', buffered: true });
        } catch {}
        try {
          new PerformanceObserver((list) => {
            const entries = list.getEntries();
            if (entries.length) {
              window.__benchPaints.lcp = entries[entries.length - 1].startTime;
            }
          }).observe({ type: 'largest-contentful-paint', buffered: true });
        } catch {}
      })();`
    })

    const tracker = createNetworkTracker(cdp)
    const runtimeErrors = []
    cdp.on('Runtime.exceptionThrown', (params) => {
      const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Unknown JS exception'
      runtimeErrors.push(text)
      console.error('[UI ERROR]', text)
    })

    // 1. Navigate to /login and sign in via API inside browser context so cookies & CSRF are real
    await cdp.send('Page.navigate', { url: `${baseUrl}/login` })
    await waitForCondition(cdp, `document.readyState === 'complete' && Boolean(document.querySelector('form'))`, { timeoutMs: 15000 })

    // Perform login via UI form to exercise real auth flow
    await cdp.evaluate(`(() => {
      const emailInput = document.querySelector('input[type="email"], input[name="email"], #email');
      const passInput = document.querySelector('input[type="password"], input[name="password"], #password');
      if (!emailInput || !passInput) throw new Error('Login inputs not found');
      const setNative = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setNative(emailInput, ${JSON.stringify(email)});
      setNative(passInput, ${JSON.stringify(password)});
    })()`)

    // Measure login -> dashboard initial load
    await resetLongTasks(cdp)
    const loginStep = tracker.startStep()
    const loginStart = performance.now()
    await cdp.evaluate(`(() => {
      const btn = document.querySelector('button[type="submit"]');
      if (!btn) throw new Error('Login submit button not found');
      btn.click();
    })()`)

    const loginDashboardPaintMs = await waitForCondition(
      cdp,
      `window.location.pathname.startsWith('/dashboard') && ${SPINNER_FREE_PREDICATE}`,
      { timeoutMs: 15000 }
    )
    if (loginDashboardPaintMs === null) {
      const debug = await cdp.evaluate(`({ path: window.location.pathname, text: (document.body.innerText || '').slice(0, 300) })`)
      throw new Error(`Login did not reach ready /dashboard (stuck at ${debug.path}): ${debug.text}`)
    }
    await waitForNetworkQuiet(tracker, { quietMs: 400, timeoutMs: 8000 })
    const loginSettledMs = performance.now() - loginStart
    const loginSummary = tracker.summarizeStep(loginStep)
    console.log(`[UI] login -> /dashboard: paint=${loginDashboardPaintMs?.toFixed(1) ?? 'timeout'}ms, settled=${loginSettledMs.toFixed(1)}ms, api=${loginSummary.api_request_count} req`)
    const loginDashboard = {
      paint_ms: loginDashboardPaintMs === null ? null : Number(loginDashboardPaintMs.toFixed(1)),
      settled_ms: Number(loginSettledMs.toFixed(1)),
      long_tasks: await readLongTasks(cdp),
      ...loginSummary
    }

    // Also measure a cold full reload on /dashboard (logged-in boot!)
    await cdp.evaluate(`window.__benchPreReload = true`)
    await resetLongTasks(cdp)
    const reloadStep = tracker.startStep()
    const reloadStart = performance.now()
    await cdp.send('Page.reload', { ignoreCache: false })
    const reloadPaintMs = await waitForCondition(
      cdp,
      `!window.__benchPreReload && document.readyState === 'complete' && window.location.pathname.startsWith('/dashboard') && ${SPINNER_FREE_PREDICATE}`,
      { timeoutMs: 15000 }
    )
    await waitForNetworkQuiet(tracker, { quietMs: 400, timeoutMs: 8000 })
    const reloadSettledMs = performance.now() - reloadStart
    const reloadSummary = tracker.summarizeStep(reloadStep)
    console.log(`[UI] boot reload /dashboard: paint=${reloadPaintMs?.toFixed(1) ?? 'timeout'}ms, settled=${reloadSettledMs.toFixed(1)}ms, api=${reloadSummary.api_request_count} req`)
    const reloadVitals = await cdp.evaluate(`(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      return {
        ttfb_ms: nav ? Number(nav.responseStart.toFixed(1)) : null,
        dom_interactive_ms: nav ? Number(nav.domInteractive.toFixed(1)) : null,
        fcp_ms: window.__benchPaints?.['first-contentful-paint'] ? Number(window.__benchPaints['first-contentful-paint'].toFixed(1)) : null,
        lcp_ms: window.__benchPaints?.lcp ? Number(window.__benchPaints.lcp.toFixed(1)) : null
      };
    })()`)
    const bootDashboardReload = {
      paint_ms: reloadPaintMs === null ? null : Number(reloadPaintMs.toFixed(1)),
      settled_ms: Number(reloadSettledMs.toFixed(1)),
      vitals: reloadVitals,
      long_tasks: await readLongTasks(cdp),
      ...reloadSummary
    }

    // 2. Cold SPA route navigations
    const coldNavs = {}
    coldNavs.to_trades = await measureNavigation(cdp, tracker, { targetPath: '/trades' })

    // Interaction: open Filters modal on /trades
    const tradesInteractions = {}
    {
      await resetLongTasks(cdp)
      const step = tracker.startStep()
      const start = performance.now()
      const clicked = await cdp.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('main button'));
        const filterBtn = btns.find(b => /filter/i.test((b.textContent || '').trim()) || /filter/i.test(b.getAttribute('aria-label') || ''));
        if (!filterBtn) return false;
        filterBtn.click();
        return true;
      })()`)
      if (clicked) {
        await sleep(250)
        await waitForNetworkQuiet(tracker, { quietMs: 350, timeoutMs: 5000 })
        const elapsed = performance.now() - start
        tradesInteractions.open_filters_modal = {
          elapsed_ms: Number(elapsed.toFixed(1)),
          long_tasks: await readLongTasks(cdp),
          ...tracker.summarizeStep(step)
        }
        // Close filters modal
        await cdp.evaluate(`(() => {
          const closeBtn = document.querySelector('[aria-label="Close filters"], [role="dialog"] button[aria-label*="Close"]');
          if (closeBtn) closeBtn.click();
          else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        })()`)
        await sleep(150)
      }
    }

    // Interaction: click Next page on /trades if available
    {
      const hasNext = await cdp.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('main button'));
        const nextBtn = btns.find(b => /^next$/i.test((b.textContent || '').trim()) && !b.disabled);
        return Boolean(nextBtn);
      })()`)
      if (hasNext) {
        await resetLongTasks(cdp)
        const step = tracker.startStep()
        const start = performance.now()
        await cdp.evaluate(`(() => {
          const btns = Array.from(document.querySelectorAll('main button'));
          const nextBtn = btns.find(b => /^next$/i.test((b.textContent || '').trim()) && !b.disabled);
          if (nextBtn) nextBtn.click();
        })()`)
        await waitForNetworkQuiet(tracker, { quietMs: 350, timeoutMs: 8000 })
        tradesInteractions.paginate_next = {
          elapsed_ms: Number((performance.now() - start).toFixed(1)),
          long_tasks: await readLongTasks(cdp),
          ...tracker.summarizeStep(step)
        }
      }
    }

    // Cold navigation: click first trade row -> /trades/:id
    {
      const hasTradeRow = await cdp.evaluate(`Boolean(document.querySelector('main tbody tr td.cursor-pointer, main tbody tr, main a[href^="/trades/"]'))`)
      if (hasTradeRow) {
        await resetLongTasks(cdp)
        const step = tracker.startStep()
        const start = performance.now()
        await cdp.evaluate(`(() => {
          const link = document.querySelector('main a[href^="/trades/"]:not([href="/trades/new"])');
          if (link) { link.click(); return; }
          const clickableCell = document.querySelector('main tbody tr td.cursor-pointer');
          if (clickableCell) { clickableCell.click(); return; }
          const row = document.querySelector('main tbody tr');
          if (row) {
            const cell = row.querySelectorAll('td')[1] || row;
            cell.click();
          }
        })()`)
        const paintMs = await waitForCondition(
          cdp,
          `/^\\/trades\\/[^/]+$/.test(window.location.pathname) && window.location.pathname !== '/trades/new' && Boolean(document.querySelector('main h1'))`,
          { timeoutMs: 12000 }
        )
        await waitForNetworkQuiet(tracker, { quietMs: 350, timeoutMs: 8000 })
        const detailNet = tracker.summarizeStep(step)
        console.log(`[UI] /trades/:id (row click): paint=${paintMs?.toFixed(1) ?? 'timeout'}ms, settled=${(performance.now() - start).toFixed(1)}ms, api=${detailNet.api_request_count} req`)
        coldNavs.to_trade_detail = {
          paint_ms: paintMs === null ? null : Number(paintMs.toFixed(1)),
          settled_ms: Number((performance.now() - start).toFixed(1)),
          long_tasks: await readLongTasks(cdp),
          ...detailNet
        }
      }
    }

    // Cold navigation: -> /metrics (Analytics)
    coldNavs.to_metrics = await measureNavigation(cdp, tracker, {
      targetPath: '/metrics',
      expandGroupText: 'Reports'
    })

    // Cold navigation: -> /calendar
    coldNavs.to_calendar = await measureNavigation(cdp, tracker, { targetPath: '/calendar' })

    // Interaction: change year on /calendar
    const calendarInteractions = {}
    {
      await resetLongTasks(cdp)
      const step = tracker.startStep()
      const start = performance.now()
      const clickedPrevYear = await cdp.evaluate(`(() => {
        const yearHeading = Array.from(document.querySelectorAll('main span, main h2, main div')).find(
          el => /^20\\d{2}$/.test((el.textContent || '').trim()) && el.previousElementSibling?.tagName === 'BUTTON'
        );
        if (yearHeading) {
          yearHeading.previousElementSibling.click();
          return true;
        }
        return false;
      })()`)
      if (clickedPrevYear) {
        await waitForNetworkQuiet(tracker, { quietMs: 350, timeoutMs: 8000 })
        const calNet = tracker.summarizeStep(step)
        console.log(`[UI] calendar change_year: elapsed=${(performance.now() - start).toFixed(1)}ms, api=${calNet.api_request_count} req`)
        calendarInteractions.change_year = {
          elapsed_ms: Number((performance.now() - start).toFixed(1)),
          long_tasks: await readLongTasks(cdp),
          ...calNet
        }
      }
    }

    // Cold navigation: -> /diary (Journal)
    coldNavs.to_diary = await measureNavigation(cdp, tracker, { targetPath: '/diary' })

    // Cold navigation: -> /settings
    coldNavs.to_settings = await measureNavigation(cdp, tracker, { targetPath: '/settings' })

    // 3. Warm revisits (re-navigating across already visited views)
    const warmNavs = {}
    warmNavs.revisit_dashboard = await measureNavigation(cdp, tracker, { targetPath: '/dashboard' })
    warmNavs.revisit_trades = await measureNavigation(cdp, tracker, { targetPath: '/trades' })
    warmNavs.revisit_metrics = await measureNavigation(cdp, tracker, { targetPath: '/metrics', expandGroupText: 'Reports' })
    warmNavs.revisit_calendar = await measureNavigation(cdp, tracker, { targetPath: '/calendar' })
    warmNavs.revisit_diary = await measureNavigation(cdp, tracker, { targetPath: '/diary' })

    return {
      base_url: baseUrl,
      runtime_errors: runtimeErrors,
      login_to_dashboard: loginDashboard,
      boot_dashboard_reload: bootDashboardReload,
      cold_navigations: coldNavs,
      warm_revisits: warmNavs,
      interactions: {
        trades: tradesInteractions,
        calendar: calendarInteractions
      }
    }
  } finally {
    cdp.close()
    chrome.cleanup()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  benchmarkUi()
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('[ERROR] UI benchmark failed:', err)
      process.exit(1)
    })
}
