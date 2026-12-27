// Preloaded by `npm test`: synchronous in-thread hooks avoid spawning a loader
// worker thread, ignore route CSS imports in Node, and cache compiled `.svelte`
// modules on disk keyed by content + compiler version across processes & runs.
import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {createRequire, registerHooks, stripTypeScriptTypes} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
let compiler
let compilerVersion
const cacheDir = join(tmpdir(), 'iris-market-svelte-test-cache')
let cacheDirReady = false

function ensureCacheDir() {
  if (cacheDirReady) return
  try { mkdirSync(cacheDir, {recursive: true}) } catch {}
  cacheDirReady = true
}

function getCompiler() {
  if (!compiler) {
    compiler = require('svelte/compiler')
    compilerVersion = String(compiler.VERSION ?? '0')
  }
  return compiler
}

const svelteCode = (specifier, parentURL = '') =>
  specifier === 'svelte' || specifier.startsWith('svelte/') || specifier === 'esm-env' || parentURL.includes('/node_modules/svelte/') || parentURL.includes('/node_modules/esm-env/')

registerHooks({
  resolve(specifier, context, next) {
    if (!svelteCode(specifier, context.parentURL)) return next(specifier, context)
    return next(specifier, {...context, conditions: ['browser', ...context.conditions]})
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return {format: 'module', source: '', shortCircuit: true}
    if (!/\.svelte(?:\.[jt]s)?$/.test(url)) return next(url, context)
    const filename = fileURLToPath(url)
    const source = readFileSync(filename, 'utf8')
    const c = getCompiler()
    const key = createHash('sha256')
      .update(compilerVersion)
      .update('\0')
      .update(url.endsWith('.svelte') ? 'c' : url.endsWith('.ts') ? 'mt' : 'mj')
      .update('\0')
      .update(filename)
      .update('\0')
      .update(source)
      .digest('hex')
    const cachedPath = join(cacheDir, `${key}.mjs`)
    try {
      return {format: 'module', source: readFileSync(cachedPath, 'utf8'), shortCircuit: true}
    } catch { /* cache miss */ }
    const options = {filename, generate: 'client', dev: false}
    const {js} = url.endsWith('.svelte')
      ? c.compile(source, options)
      : c.compileModule(url.endsWith('.ts') ? stripTypeScriptTypes(source) : source, options)
    try {
      ensureCacheDir()
      const tmp = `${cachedPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
      writeFileSync(tmp, js.code)
      renameSync(tmp, cachedPath)
    } catch { /* disk cache is best-effort */ }
    return {format: 'module', source: js.code, shortCircuit: true}
  },
})
