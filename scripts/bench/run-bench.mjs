#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { measureBundle } from './bench-bundle.mjs'
import { benchmarkApi } from './bench-api.mjs'
import { benchmarkUi } from './bench-ui.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8'
}

function parseArgs(argv) {
  const opts = {
    label: 'current',
    targetDir: REPO_ROOT,
    outFile: null,
    skipBuild: false,
    skipUi: false,
    skipApi: false,
    iterations: 12,
    warmup: 2,
    email: process.env.BENCH_EMAIL || 'demo@example.com',
    password: process.env.BENCH_PASSWORD || 'DemoUser25'
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--label') opts.label = argv[++i]
    else if (arg === '--target-dir') opts.targetDir = path.resolve(argv[++i])
    else if (arg === '--out') opts.outFile = path.resolve(argv[++i])
    else if (arg === '--skip-build') opts.skipBuild = true
    else if (arg === '--skip-ui') opts.skipUi = true
    else if (arg === '--skip-api') opts.skipApi = true
    else if (arg === '--iterations') opts.iterations = Number(argv[++i])
    else if (arg === '--warmup') opts.warmup = Number(argv[++i])
    else if (arg === '--email') opts.email = argv[++i]
    else if (arg === '--password') opts.password = argv[++i]
  }
  return opts
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {}
  const out = {}
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.status < 500) return true
    } catch {
      // Wait for boot
    }
    await sleep(150)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

function startStaticAndProxyServer(distDir, apiPort, uiPort) {
  const indexHtmlPath = path.join(distDir, 'index.html')
  const indexHtml = fs.readFileSync(indexHtmlPath)

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/'

    // Proxy /api requests straight to the isolated benchmark backend
    if (reqUrl.startsWith('/api')) {
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: apiPort,
          path: reqUrl,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${apiPort}`
          }
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
          proxyRes.pipe(res)
        }
      )
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
        }
        res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }))
      })
      req.pipe(proxyReq)
      return
    }

    // Serve built static assets with gzip + immutable caching for hashed /assets/*
    const cleanPath = decodeURIComponent(reqUrl.split('?')[0])
    const candidate = path.join(distDir, cleanPath === '/' ? 'index.html' : cleanPath)
    const isSafe = candidate.startsWith(distDir)
    const filePath = isSafe && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : indexHtmlPath

    const ext = path.extname(filePath).toLowerCase()
    const mime = MIME_TYPES[ext] || 'application/octet-stream'
    const raw = filePath === indexHtmlPath ? indexHtml : fs.readFileSync(filePath)
    const acceptsGzip = (req.headers['accept-encoding'] || '').includes('gzip')
    const compressible = ext === '.html' || ext === '.js' || ext === '.css' || ext === '.svg' || ext === '.json'
    const cacheControl = cleanPath.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache'

    if (acceptsGzip && compressible) {
      const zipped = zlib.gzipSync(raw, { level: 6 })
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Encoding': 'gzip',
        'Content-Length': zipped.length,
        'Cache-Control': cacheControl
      })
      res.end(zipped)
    } else {
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': raw.length,
        'Cache-Control': cacheControl
      })
      res.end(raw)
    }
  })

  return new Promise((resolve, reject) => {
    server.listen(uiPort, '127.0.0.1', () => resolve(server))
    server.on('error', reject)
  })
}

async function startBackend(targetDir, apiPort, uiPort) {
  // Reuse the primary repo's backend/.env so worktrees connect to the exact same local DB
  const baseEnv = {
    ...parseEnvFile(path.join(REPO_ROOT, '.env')),
    ...parseEnvFile(path.join(REPO_ROOT, 'backend', '.env')),
    ...process.env
  }

  const env = {
    ...baseEnv,
    NODE_ENV: 'production',
    PORT: String(apiPort),
    FRONTEND_URL: `http://127.0.0.1:${uiPort}`,
    CORS_ORIGINS: `http://127.0.0.1:${uiPort}`,
    DISABLE_BACKGROUND_JOBS: 'true',
    RUN_MIGRATIONS: 'false',
    RATE_LIMIT_ENABLED: 'false',
    COOKIE_SECURE: 'false',
    APNS_KEY_PATH: '',
    APNS_KEY_ID: '',
    APNS_TEAM_ID: '',
    POSTHOG_API_KEY: '',
    POSTHOG_OTLP_LOGS_ENABLED: 'false'
  }

  const logChunks = []
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(targetDir, 'backend'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  child.stdout.on('data', (chunk) => {
    if (logChunks.length < 40) logChunks.push(chunk.toString())
  })
  child.stderr.on('data', (chunk) => {
    if (logChunks.length < 40) logChunks.push(chunk.toString())
  })

  try {
    await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 25000)
  } catch (err) {
    child.kill('SIGKILL')
    throw new Error(`Backend failed to start on port ${apiPort}: ${err.message}\n${logChunks.join('')}`)
  }

  return {
    proc: child,
    stop() {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }, 2000).unref()
    }
  }
}

function getGitInfo(targetDir) {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: targetDir, encoding: 'utf8' }).trim()
    const date = execFileSync('git', ['log', '-1', '--format=%cs'], { cwd: targetDir, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: targetDir, encoding: 'utf8' }).trim().length > 0
    return { sha: dirty ? `${sha}-dirty` : sha, date }
  } catch {
    return { sha: 'unknown', date: 'unknown' }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const git = getGitInfo(opts.targetDir)

  console.log(`[BENCH] Running benchmark "${opts.label}" in ${opts.targetDir} (${git.sha})`)

  if (!opts.skipBuild) {
    console.log('[BENCH] Building production frontend bundle...')
    execFileSync('pnpm', ['--dir', path.join(opts.targetDir, 'frontend'), 'build'], {
      cwd: opts.targetDir,
      env: {
        ...process.env,
        BROWSERSLIST: 'defaults',
        VITE_API_URL: '/api',
        VITE_POSTHOG_KEY: '',
        VITE_GROWTHBOOK_API_HOST: '',
        VITE_GROWTHBOOK_CLIENT_KEY: ''
      },
      stdio: 'inherit'
    })
  }

  const bundle = measureBundle(opts.targetDir)
  console.log(`[BENCH] Bundle measured: entry JS ${(bundle.chunks.entry_js?.gzip_bytes / 1024 || 0).toFixed(1)} KB gzip, total JS ${(bundle.total_js_gzip_bytes / 1024).toFixed(1)} KB gzip`)

  const apiPort = await getFreePort()
  const uiPort = await getFreePort()

  const backend = await startBackend(opts.targetDir, apiPort, uiPort)
  const staticServer = await startStaticAndProxyServer(path.join(opts.targetDir, 'frontend', 'dist'), apiPort, uiPort)

  try {
    let apiResult = null
    if (!opts.skipApi) {
      console.log(`[BENCH] Running API benchmark (${opts.iterations} warm iterations)...`)
      apiResult = await benchmarkApi({
        apiBase: `http://127.0.0.1:${apiPort}/api`,
        email: opts.email,
        password: opts.password,
        iterations: opts.iterations,
        warmup: opts.warmup
      })
    }

    let uiResult = null
    if (!opts.skipUi) {
      console.log(`[BENCH] Running real Chrome UI navigation & interaction benchmark...`)
      uiResult = await benchmarkUi({
        baseUrl: `http://127.0.0.1:${uiPort}`,
        email: opts.email,
        password: opts.password
      })
    }

    const report = {
      label: opts.label,
      git_sha: git.sha,
      git_date: git.date,
      timestamp: new Date().toISOString(),
      target_dir: opts.targetDir,
      bundle,
      api: apiResult,
      ui: uiResult
    }

    const resultsDir = path.join(REPO_ROOT, 'benchmarks', 'results')
    fs.mkdirSync(resultsDir, { recursive: true })
    const safeLabel = opts.label.replace(/[^a-zA-Z0-9._-]+/g, '-')
    const outPath = opts.outFile || path.join(resultsDir, `${safeLabel}-${git.sha}.json`)
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2))
    console.log(`[SUCCESS] Benchmark saved to ${outPath}`)
  } finally {
    staticServer.close()
    backend.stop()
  }
}

main().catch((err) => {
  console.error('[ERROR]', err)
  process.exit(1)
})
