import { createPublicKey, sign, verify } from 'node:crypto'
import { get } from 'node:http'
import { KEY_SPKI_V1_FORMAT } from '@tinfoilsh/verifier'
import { check, hex } from './nostr.mjs'

const KEY = 'escrow-signing'
export const keyPath = '/run/tinfoil/keys/' + KEY + '/private_key.pem'

// Inside the measured container only. Never fetch a URL supplied by a requester.
export async function quote(nonce) {
  check(hex(nonce))
  const response = await new Promise((resolve, reject) => {
    get({
      socketPath: '/tinfoil/attestation.sock',
      path: '/.well-known/tinfoil-attestation?nonce=' + nonce,
      signal: AbortSignal.timeout(15000)
    }, resolve).on('error', reject)
  })
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    check(size <= 800000)
    chunks.push(chunk)
  }
  check(response.statusCode === 200 && size > 0, 'Attestation unavailable')
  return Buffer.concat(chunks).toString('base64')
}

// The Nostr invite ID commits to the provider, ephemeral key and all handshake
// parameters. The request ID commits to the challenge and disposable sender.
function binding(request, invite) {
  return Buffer.from(JSON.stringify(['iris-escrow-tee-v1', request, invite]))
}

export function endorse(key, request, invite) {
  check(key.asymmetricKeyType === 'ed25519')
  return sign(null, binding(request, invite), key).toString('base64')
}

export function authenticate(facts, request, invite, signature) {
  const der = facts.cryptoMaterialData(KEY, KEY_SPKI_V1_FORMAT)
  check(der && facts.freshnessExpiresAt?.getTime() > Date.now(), 'Missing or expired attested key')
  const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.from(der, 'hex') })
  check(key.asymmetricKeyType === 'ed25519' &&
    verify(null, binding(request, invite), key, Buffer.from(signature, 'base64')),
    'Enclave did not authorize this session')
}
