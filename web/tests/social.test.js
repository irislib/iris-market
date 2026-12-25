import test from 'node:test'
import assert from 'node:assert/strict'
import { getPublicKey } from 'nostr-tools/pure'
import { npubEncode, nsecEncode } from 'nostr-tools/nip19'
import { normalizePublicKey } from '../src/social.ts'

const secret = new Uint8Array(32).fill(1)
const pubkey = getPublicKey(secret)

test('public input accepts npub or hex without accepting private keys or profile hints', () => {
  assert.equal(normalizePublicKey(` ${pubkey.toUpperCase()} `), pubkey)
  assert.equal(normalizePublicKey(npubEncode(pubkey)), pubkey)
  for (const invalid of [null, '', 'x'.repeat(257), '0'.repeat(63), nsecEncode(secret), `nostr:${npubEncode(pubkey)}`, 'https://example.com/profile']) {
    assert.throws(() => normalizePublicKey(invalid), error => error.code === 'invalid-key' && (!invalid || !error.message.includes(String(invalid))))
  }
})
