// The Haps package is the reviewable judge source plus the exact workload
// commitments. Never package policy directories, wallets or machine lists.
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const files = [
  '.dockerignore', 'Dockerfile', 'package.json', 'package-lock.json',
  'cli.mjs', 'cases.mjs', 'hardware.mjs', 'nostr.mjs', 'session.mjs', 'tinfoil.mjs'
]

export async function stage(destination, pins) {
  const { config, runtime, platform, cpu, measurement } = pins
  if (![config, runtime, platform].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
      !['sev-snp', 'tdx'].includes(cpu) || typeof measurement !== 'string' || !/^[a-f0-9]{96}$/.test(measurement)) {
    throw Error('Expected three SHA-256 digests, CPU type and launch measurement')
  }
  await mkdir(destination, { mode: 0o700 })
  const put = (name, data) => writeFile(join(destination, name), data, { mode: 0o644, flag: 'wx' })
  for (const name of files) await put(name, await readFile(new URL(name, import.meta.url)))
  await put('workload.json', JSON.stringify({ config, runtime, platform, cpu, measurement }) + '\n')
}

// A release checkout contains only the approved commitments and the files
// needed to rebuild the data package. Haps fills in the source commit on audit.
if (import.meta.main) {
  const [, , action, source, destination] = process.argv
  if (action === 'prepare' && source && destination) {
    await stage(destination, JSON.parse(await readFile(source)))
    for (const [name, path] of [['haps.toml', './audit/haps.toml'], ['package-escrow.mjs', './package-escrow.mjs']]) {
      await writeFile(join(destination, name), await readFile(new URL(path, import.meta.url)), { flag: 'wx' })
    }
  } else if (action === 'build' && !source) {
    await stage('payload', JSON.parse(await readFile('workload.json')))
  } else throw Error('Use prepare <policy.json> <new directory> or build inside the release checkout')
}
