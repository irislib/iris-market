import {HashTree, nhashDecode, nhashEncode, sha256, toHex, type Hash} from '@hashtree/core'
import {finalizeEvent, generateSecretKey, type EventTemplate, type VerifiedEvent} from 'nostr-tools'

/** A key used only for this block: the server learns neither who sends a photo nor who it is for. */
function signOnce(draft: EventTemplate) {
  const once = generateSecretKey()
  try { return finalizeEvent(draft, once) } finally { once.fill(0) }
}

/** Files that are locked before they leave this device. Their address holds the key, so the server never sees the content.
 *  It sees who sends them only where `sign` uses the person's own key, which lets it keep files of people it knows. */
export function createLockedFiles({upload, media}: {upload: string; media: string}, fetchImpl: typeof fetch = globalThis.fetch, sign: (draft: EventTemplate) => VerifiedEvent = signOnce) {
  const fetching = fetchImpl.bind(globalThis)
  const timed = (milliseconds: number, signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(milliseconds), ...(signal ? [signal] : [])])

  async function put(hash: Hash, data: Uint8Array, signal?: AbortSignal) {
    const hex = toHex(hash), now = Math.floor(Date.now() / 1000)
    const approval = sign({kind: 24242, created_at: now, content: `upload ${hex}`, tags: [['t', 'upload'], ['x', hex], ['expiration', String(now + 300)]]})
    const response = await fetching(`${upload}/upload`, {method: 'PUT', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: timed(60_000, signal),
      headers: {Authorization: `Nostr ${btoa(JSON.stringify(approval))}`, 'Content-Type': 'application/octet-stream', 'X-SHA-256': hex}, body: new Blob([data as Uint8Array<ArrayBuffer>])})
    if (!response.ok) throw new Error('refused')
    return true
  }
  async function get(hash: Hash, left: {bytes: number}, signal?: AbortSignal) {
    const hex = toHex(hash)
    const response = await fetching(`${media}/${hex}.bin`, {credentials: 'omit', referrerPolicy: 'no-referrer', signal: timed(45_000, signal)})
    if (response.status === 404) return null
    if (!response.ok || Number(response.headers.get('content-length')) > left.bytes) throw new Error('unavailable')
    const data = new Uint8Array(await response.arrayBuffer())
    left.bytes -= data.length
    if (left.bytes < 0 || toHex(await sha256(data)) !== hex) throw new Error('damaged')
    return data
  }
  return {
    /** Returns the address that also opens the file. */
    async put(bytes: Uint8Array, signal?: AbortSignal) {
      const tree = new HashTree({store: {put: (hash, data) => put(hash, data, signal), get: async () => null, has: async () => false, delete: async () => false}})
      return nhashEncode((await tree.putFile(bytes)).cid)
    },
    async open(nhash: string, maxBytes: number, signal?: AbortSignal) {
      const left = {bytes: maxBytes + 1024 * 1024}
      const tree = new HashTree({store: {get: hash => get(hash, left, signal), put: async () => false, has: async () => false, delete: async () => false}})
      const bytes = await tree.readFile(nhashDecode(nhash), {maxBytes})
      if (!bytes) throw new Error('gone')
      return bytes
    },
  }
}

/** What the bytes are, whatever the sender calls them. */
export function photoType(bytes: Uint8Array) {
  const starts = (values: number[], at = 0) => values.every((value, index) => bytes[at + index] === value)
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
}
