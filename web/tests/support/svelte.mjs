// Preloaded by `npm test`: synchronous in-thread hooks avoid spawning a loader
// worker thread and lazy-load `svelte/compiler` only when a test imports `.svelte`.
import {readFileSync} from 'node:fs'
import {createRequire, registerHooks, stripTypeScriptTypes} from 'node:module'
import {fileURLToPath} from 'node:url'

const require = createRequire(import.meta.url)
let compiler
const svelteCode = (specifier, parentURL = '') =>
  specifier === 'svelte' || specifier.startsWith('svelte/') || specifier === 'esm-env' || parentURL.includes('/node_modules/svelte/') || parentURL.includes('/node_modules/esm-env/')

registerHooks({
  resolve(specifier, context, next) {
    if (!svelteCode(specifier, context.parentURL)) return next(specifier, context)
    return next(specifier, {...context, conditions: ['browser', ...context.conditions]})
  },
  load(url, context, next) {
    if (!/\.svelte(?:\.[jt]s)?$/.test(url)) return next(url, context)
    compiler ??= require('svelte/compiler')
    const filename = fileURLToPath(url)
    const source = readFileSync(filename, 'utf8')
    const options = {filename, generate: 'client', dev: false}
    const {js} = url.endsWith('.svelte')
      ? compiler.compile(source, options)
      : compiler.compileModule(url.endsWith('.ts') ? stripTypeScriptTypes(source) : source, options)
    return {format: 'module', source: js.code, shortCircuit: true}
  },
})
