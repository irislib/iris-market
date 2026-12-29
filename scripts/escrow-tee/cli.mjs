import { createPrivateKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'
import { check, connect, hex, listen } from './nostr.mjs'
import { keyPath, quote } from './tinfoil.mjs'
import { verifierFor } from './hardware.mjs'
import { review, service } from './session.mjs'
import { cases, infer } from './cases.mjs'

async function run([action, url, provider, directory, ...rest]) {
  if (action === 'serve' && url && !provider) {
    const key = createPrivateKey(await readFile(keyPath))
    check(key.asymmetricKeyType === 'ed25519')
    const secret = generateSecretKey()
    const relay = await connect(url)
    const pubkey = getPublicKey(secret)
    const sub = listen(relay, secret, pubkey, service(secret, key, quote, cases(infer)))
    relay.onclose = () => process.exit(1)
    sub.onclose = () => process.exit(1)
    console.log(JSON.stringify({ provider: pubkey }))
    return
  }
  const discover = action === 'verify' && provider === 'auto'
  if (!['verify', 'pin', 'submit', 'status'].includes(action) || (!discover && !hex(provider)) || !directory || rest.length) {
    check(false, 'Use serve <relay> or verify|pin|submit|status <relay> <provider-hex|auto-for-verify> <policy-directory>')
  }
  const { approval, tradePin } = await import('./haps.mjs')
  const { verify, pins } = await verifierFor(directory)
  let secret, input
  if (action !== 'verify') {
    const value = process.env.IRIS_MARKET_SECRET_KEY
    check(value && (hex(value) || value.startsWith('nsec1')), 'Set IRIS_MARKET_SECRET_KEY')
    secret = hex(value) ? Buffer.from(value, 'hex') : nip19.decode(value).data
    let body = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      body += chunk
      check(body.length <= 16000, 'Input too large')
    }
    const { release, trade_id, terms_hash, agreement, buyer, seller, evidence } = JSON.parse(body)
    input = { action, release, trade_id, terms_hash, agreement, buyer, seller }
    if (action === 'submit') {
      check(typeof evidence === 'string' && evidence.trim() && Buffer.byteLength(evidence) <= 3000,
        'Provide one statement of up to 3000 bytes')
      input.evidence = evidence
    }
  }
  const relay = await connect(url)
  try {
    const checkWorkload = async (document, nonce) => {
      const hardware = await verify(document, nonce)
      const haps = await approval(relay, directory, pins)
      return { ...hardware, haps }
    }
    const result = await review(relay, discover ? undefined : provider, checkWorkload, input, secret, tradePin)
    console.log(JSON.stringify(result))
  } finally { relay.close() }
}

run(process.argv.slice(2)).catch(error => {
  // Library exceptions can contain input fragments, including private statements.
  const reason = error.safeMessage ?? 'Escrow request failed. Check the policy, keys, relay and hardware evidence.'
  console.error(JSON.stringify({ error: reason }))
  process.exitCode = 1
})
