import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'

const SVELTE_IMPORT = './tests/support/svelte.mjs'
const userArgs = process.argv.slice(2)

// Preserve direct CLI passthrough (e.g. `npm test -- tests/foo.test.js`).
if (userArgs.length > 0) {
  const child = spawn(process.execPath, ['--import', SVELTE_IMPORT, '--test', ...userArgs], { stdio: 'inherit' })
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    process.exit(code ?? 1)
  })
} else {
  const files = readdirSync('tests').filter(name => name.endsWith('.test.js')).sort()

  // Tests that touch DOM/happy-dom, mutate globals/env/timers, share module singletons,
  // open real sockets/servers, or run long multi-actor demos stay in isolated child processes.
  const ISOLATED_RE = /support\/dom\.mjs|happy-dom|\bdocument\.|\bwindow\.|\bHTMLElement\b|globalThis\.\w+\s*=|Object\.defineProperty\s*\(\s*globalThis|Date\.now\s*=|process\.env\.|IrisEscrow|setupPeople|resetPeople|cacheProfileMetadata|clearProfileCache|mintRefused|mock\.timers|mock\.method\s*\(\s*(?:Date|globalThis)\b|WebSocketServer|createServer/
  const SLOW_ISOLATED = [
    'orders-ui.test.js',
    'composer-view.test.js',
    'escrow-trade.test.js',
    'messaging.test.js',
    'transport-demo-public.test.js',
    'transport-demo-integration.test.js',
    'chat-controls-ndr.test.js',
    'wallet.test.js',
    'transport-demo-persistence.test.js',
    'device-sync.test.js',
    'messaging-transport.test.js',
    'account-ui.test.js',
    'escrow-order-page.test.js',
    'profile-page.test.js',
    'web-optimizations.test.js',
    'profiles.test.js',
  ]
  const SLOW_PURE = [
    'orders.test.js',
    'map-discovery.test.js',
    'chat-controls.test.js',
    'shipping.test.js',
    'feed-filter-inference.test.js',
    'listing-discovery.test.js',
    'public-index.test.js',
    'private-matches.test.js',
    'uploads.test.js',
    'messaging-local-first.test.js',
    'graph-bootstrap.test.js',
  ]
  const rank = (list, name) => {
    const idx = list.indexOf(name)
    return idx === -1 ? list.length : idx
  }

  const isolated = []
  const pure = []
  for (const name of files) {
    const src = readFileSync(join('tests', name), 'utf8')
    if (name.startsWith('transport-demo-') || ISOLATED_RE.test(src)) isolated.push(join('tests', name))
    else pure.push(join('tests', name))
  }
  isolated.sort((a, b) => rank(SLOW_ISOLATED, a.slice(6)) - rank(SLOW_ISOLATED, b.slice(6)) || a.localeCompare(b))
  pure.sort((a, b) => rank(SLOW_PURE, a.slice(6)) - rank(SLOW_PURE, b.slice(6)) || a.localeCompare(b))

  const cpus = Math.max(2, availableParallelism())
  const maxWorkers = Math.min(Math.max(2, cpus - 2), 10)
  const pureShardCount = Math.min(4, Math.max(1, Math.floor(maxWorkers / 2)), pure.length)
  const shards = Array.from({ length: pureShardCount }, () => [])
  pure.forEach((file, index) => shards[index % pureShardCount].push(file))

  // Start the balanced pure shards + slowest isolated files first for minimal tail latency.
  const queue = [
    ...shards.map((shard, index) => ({ label: `pure-${index + 1}`, args: ['--test-isolation=none', ...shard] })),
    ...isolated.map(file => ({ label: file, args: [file] })),
  ]

  const runJob = ({ label, args }) => new Promise(resolve => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--import', SVELTE_IMPORT, '--test', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', (code, signal) => {
      resolve({ label, code: code ?? 1, signal, stdout, stderr, ms: Date.now() - started })
    })
  })

  const parseSummary = text => {
    const pick = key => {
      const m = text.match(new RegExp(`ℹ ${key}\\s+(\\d+)`, 'g'))
      if (!m) return 0
      const last = m.at(-1).match(/(\d+)/)
      return last ? Number(last[1]) : 0
    }
    return {
      tests: pick('tests'),
      suites: pick('suites'),
      pass: pick('pass'),
      fail: pick('fail'),
      cancelled: pick('cancelled'),
      skipped: pick('skipped'),
      todo: pick('todo'),
    }
  }

  const startedAll = Date.now()
  const results = []
  let nextIndex = 0
  const worker = async () => {
    while (nextIndex < queue.length) {
      const job = queue[nextIndex++]
      results.push(await runJob(job))
    }
  }
  await Promise.all(Array.from({ length: Math.min(maxWorkers, queue.length) }, worker))

  const totals = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }
  let failed = false

  for (const result of results) {
    const stats = parseSummary(result.stdout)
    for (const key of Object.keys(totals)) totals[key] += stats[key]
    if (result.code !== 0 || result.signal) {
      failed = true
      process.stdout.write(`\n--- [${result.label}] FAILED (exit ${result.code}${result.signal ? `, ${result.signal}` : ''}) ---\n`)
      process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
  }

  const elapsedMs = Date.now() - startedAll
  process.stdout.write(
    `ℹ tests ${totals.tests}\n` +
    `ℹ suites ${totals.suites}\n` +
    `ℹ pass ${totals.pass}\n` +
    `ℹ fail ${totals.fail}\n` +
    `ℹ cancelled ${totals.cancelled}\n` +
    `ℹ skipped ${totals.skipped}\n` +
    `ℹ todo ${totals.todo}\n` +
    `ℹ duration_ms ${elapsedMs}\n`,
  )

  if (failed || totals.fail > 0 || totals.cancelled > 0) process.exit(1)
}
