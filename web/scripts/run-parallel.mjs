import { spawn } from 'node:child_process'
import { join } from 'node:path'

const bin = name => join(import.meta.dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name)
const groups = {
  check: [
    [bin('tsc'), '--noEmit'],
    [bin('svelte-check'), '--tsconfig', './tsconfig.json', '--threshold', 'error'],
  ],
  build: [
    [bin('vite'), 'build'],
    [bin('vite'), 'build', '--mode', 'downloads'],
  ],
}
const tasks = groups[process.argv[2]]
if (!tasks) {
  console.error('Usage: node scripts/run-parallel.mjs <check|build>')
  process.exit(2)
}

const results = await Promise.all(
  tasks.map(
    ([cmd, ...args]) =>
      new Promise(resolve => {
        const child = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
        child.on('error', error => { console.error(error); resolve(1) })
        child.on('close', code => resolve(code ?? 1))
      }),
  ),
)
process.exit(results.find(code => code !== 0) ?? 0)
