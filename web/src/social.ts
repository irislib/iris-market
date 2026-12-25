import { decode } from 'nostr-tools/nip19'

const isKey = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

function lookupError(code, message) {
  return Object.assign(new Error(message), { name: 'SocialLookupError', code })
}

/** Accept a public npub or hexadecimal key. Never accept or derive a private key. */
export function normalizePublicKey(input: string): string {
  if (typeof input !== 'string' || input.length > 256) throw lookupError('invalid-key', 'Enter a public npub or hexadecimal key.')
  const value = input.trim()
  if (/^[0-9a-fA-F]{64}$/.test(value)) return value.toLowerCase()
  if (/^npub1/i.test(value)) {
    try {
      const decoded = decode(value)
      if (decoded.type === 'npub' && isKey(decoded.data)) return decoded.data
    } catch { /* Malformed public keys are rejected without echoing the input. */ }
  }
  throw lookupError('invalid-key', 'Enter a public npub or hexadecimal key.')
}
