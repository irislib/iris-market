import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyEvent } from 'nostr-tools/pure'
import { caseId } from './cases.mjs'
import { check, hex } from './nostr.mjs'
import { stage } from './package-escrow.mjs'

const executable = fileURLToPath(new URL('audit/target/debug/iris-escrow-audit' +
  (process.platform === 'win32' ? '.exe' : ''), import.meta.url))

// Same exact-release fact snapshots and legacy addresses as Haps feedback.
// Do not send profile IDs, auditor lists or private trade data in the query.
export async function findings(relay, expected, localRelease) {
  check(hex(expected), 'Pin an exact Haps release ID')
  let release = localRelease
  const claims = []
  const { resolve, reject, promise } = Promise.withResolvers()
  const filters = [
    { kinds: [37368], '#d': [expected], limit: 513 },
    { kinds: [30078], '#d': ['haps/attestation/' + expected], limit: 513 }
  ]
  if (!release) filters.push({ kinds: [30078], ids: [expected] })
  const sub = relay.subscribe(filters, {
    // The library synthesizes EOSE on timeout. Fail earlier than that.
    eoseTimeout: 30000,
    oneose: resolve,
    onclose: () => reject(Error('Subscription closed')),
    onevent(event) {
      try {
        check(verifyEvent(event))
        if (event.id === expected) release = event
        else {
          check(Buffer.byteLength(JSON.stringify(event)) <= 32768 && claims.length < 512,
            'Incomplete Haps feedback. Too many or oversized claims')
          claims.push(event)
        }
      } catch (error) { reject(error) }
    }
  })
  const timer = setTimeout(() => reject(Error('Missing Haps feedback')), 10000)
  try {
    await promise
    check(release?.id === expected && verifyEvent(release), 'Missing or invalid Haps release')
    return { release, claims }
  } finally {
    clearTimeout(timer)
    sub.close()
  }
}

function authorize(path, request) {
  // Avoid passing the trader's secret or the full process environment.
  const env = {}
  for (const name of ['HOME', 'HAPS_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [path], { env, timeout: 15000, maxBuffer: 4096 }, (error, stdout) => {
      try {
        check(error?.code !== 'ENOENT', 'Build the escrow audit helper with Cargo first')
        check(!error, 'Haps denied this workload. Check release contents, rebuild audits, mutes and warnings')
        const result = JSON.parse(stdout)
        check(result.release === request.expected && result.audits >= request.minimum)
        resolve(result)
      } catch (failure) { reject(failure) }
    })
    child.stdin.on('error', () => reject(Error('Haps helper unavailable')))
    child.stdin.end(JSON.stringify(request))
  })
}

export async function approval(relay, directory, pins) {
  const { release: expected, minimum_audits: minimum = 1 } = pins.haps ?? {}
  check(hex(expected) && Number.isSafeInteger(minimum) && minimum >= 1, 'Invalid Haps policy')
  const local = await readFile(join(directory, 'release.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const events = await findings(relay, expected, local === undefined ? undefined : JSON.parse(local))
  const scratch = await mkdtemp(join(tmpdir(), 'iris-escrow-'))
  try {
    const payload = join(scratch, 'payload')
    await stage(payload, pins)
    return { ...await authorize(payload, { expected, minimum, ...events }), minimum }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// A different policy directory cannot silently change an already agreed
// release, provider, or minimum. Files are local to the trader's device.
export async function tradePin(input, author, provider, approval, root = join(homedir(), '.iris-market', 'escrow-pins')) {
  const id = caseId(input)
  check([input.buyer, input.seller].includes(author) && hex(provider) &&
    approval.release === input.release, 'Wrong trader, provider or release')
  const name = createHash('sha256').update(author + input.trade_id).digest('hex')
  const path = join(root, name)
  if (input.action === 'pin') {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const record = JSON.stringify({ id, provider, release: approval.release, minimum: approval.minimum })
    await writeFile(path, record, { flag: 'wx', mode: 0o600, flush: true }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
  }
  const record = await readFile(path, 'utf8').catch(() => null)
  check(record, 'Pin this agreement before submitting evidence')
  const saved = JSON.parse(record)
  check(saved.id === id && saved.provider === provider && saved.release === approval.release &&
    approval.minimum >= saved.minimum, 'This trade already has a different agreement or stronger audit policy')
  // The counterparty's signed receipt stays inside the encrypted session.
  // Remember only the digest for which the signature was checked.
  const marker = path + '.confirmed'
  const value = await readFile(marker, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  check(value === undefined || value === id, 'Invalid saved trade confirmation')
  return {
    id, confirmed: value === id,
    confirm: () => writeFile(marker, id, { mode: 0o600, flush: true })
  }
}
