// One short-lived exchange per check or submission. The requester signs both
// legs with a disposable key. Only the encrypted session knows the trader.
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure'
import { Relay } from 'nostr-tools/relay'

const REQUEST = 21091, RESPONSE = 21092
const TOPIC = 'iris-escrow-tee-v1'
const PART = 24000, MAX_PARTS = 64
export const now = () => Math.floor(Date.now() / 1000)
export const hex = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)

export function check(ok, message = 'Invalid escrow packet') {
  if (!ok) throw Object.assign(Error(message), { safeMessage: message })
}

export function connect(url) {
  check(new URL(url).protocol === 'wss:', 'Use a wss relay')
  return Relay.connect(url, { enableReconnect: false, timeout: 10000 })
}

function address(provider) {
  return provider ? [['t', TOPIC], ['p', provider]] : [['t', TOPIC + '-discover']]
}

export function request(secret, provider, payload) {
  return finalizeEvent({
    kind: REQUEST, created_at: now(), tags: address(provider),
    content: JSON.stringify(payload)
  }, secret)
}

function fresh(event, kind) {
  return event.kind === kind && Number.isSafeInteger(event.created_at) &&
    event.created_at >= now() - 60 && event.created_at <= now() + 10 && verifyEvent(event)
}

export function responses(secret, id, result) {
  const data = Buffer.from(JSON.stringify(result)).toString('base64')
  const count = Math.ceil(data.length / PART)
  check(count <= MAX_PARTS)
  return Array.from({ length: count }, (_, i) => finalizeEvent({
    kind: RESPONSE, created_at: now(), tags: [['e', id], ['part', String(i), String(count)]],
    content: data.slice(i * PART, (i + 1) * PART)
  }, secret))
}

export function collect(provider, id) {
  const parts = new Map()
  let count
  return event => {
    check(event.pubkey === provider && fresh(event, RESPONSE))
    const [[e, ref], [part, index, total]] = event.tags
    check(e === 'e' && ref === id && part === 'part' && event.content.length <= PART)
    count ??= Number(total)
    const i = Number(index)
    check(count === Number(total) && Number.isInteger(count) && count > 0 && count <= MAX_PARTS &&
      Number.isInteger(i) && i >= 0 && i < count)
    check(!parts.has(i) || parts.get(i) === event.content)
    parts.set(i, event.content)
    if (parts.size !== count) return
    const data = Array.from({ length: count }, (_, n) => parts.get(n)).join('')
    return JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
  }
}

export async function exchange(relay, provider, event) {
  // During discovery take a single responder. A relay can deny service but
  // its choice cannot pass the client's independent hardware and invite checks.
  let receive = provider && collect(provider, event.id)
  const { promise, resolve, reject } = Promise.withResolvers()
  const subscription = relay.subscribe([{ kinds: [RESPONSE], ...(provider && { authors: [provider] }), '#e': [event.id] }], {
    onevent(part) {
      try {
        if (!receive) {
          provider = part.pubkey
          receive = collect(provider, event.id)
        }
        if (part.pubkey !== provider) return
        const value = receive(part)
        if (value !== undefined) resolve({ ...value, provider })
      } catch (error) { reject(error) }
    },
    onclose: () => reject(Error('Relay subscription closed'))
  })
  const timer = setTimeout(() => reject(Error('Escrow request timed out')), 45000)
  try {
    relay.publish(event).catch(() => reject(Error('Relay rejected request')))
    return await promise
  } finally {
    clearTimeout(timer)
    subscription.close()
  }
}

export function listen(relay, secret, provider, handle) {
  const seen = new Map()
  let active = 0
  return relay.subscribe([
    { kinds: [REQUEST], '#t': [TOPIC], '#p': [provider], since: now() - 60 },
    { kinds: [REQUEST], '#t': [TOPIC + '-discover'], since: now() - 60 }
  ], {
    async onevent(event) {
      if (active >= 8) return
      active++
      try {
        for (const [id, until] of seen) if (until < now()) seen.delete(id)
        if (seen.has(event.id) || seen.size >= 256 || event.content.length > 24000 ||
            !fresh(event, REQUEST)) return
        const packet = JSON.parse(event.content)
        const tags = JSON.stringify(event.tags)
        if (tags !== JSON.stringify(address(provider)) &&
            !(packet.op === 'challenge' && tags === JSON.stringify(address()))) return
        seen.set(event.id, event.created_at + 60)
        const result = await handle(event, packet)
        await Promise.all(responses(secret, event.id, result).map(part => relay.publish(part)))
      } catch {
        // Never echo parse errors, evidence, keys or model output to relays or logs.
      } finally { active-- }
    }
  })
}
