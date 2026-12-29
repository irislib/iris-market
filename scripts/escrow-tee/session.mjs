import { randomNonce, toHex } from '@tinfoilsh/verifier'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure'
import {
  Invite, createSessionFromAccept, decryptInviteResponse, hasMetadataPrivacyVersion,
  INVITE_EVENT_KIND, INVITE_RESPONSE_KIND, MESSAGE_EVENT_KIND, CHAT_MESSAGE_KIND
} from 'nostr-double-ratchet'
import { request, exchange, check, hex, now } from './nostr.mjs'
import { authenticate, endorse } from './tinfoil.mjs'
import { caseId } from './cases.mjs'

function send(session, data) {
  return session.sendEvent({ kind: CHAT_MESSAGE_KIND, content: JSON.stringify(data) }).event
}

function receive(session, event) {
  check(event.kind === MESSAGE_EVENT_KIND && verifyEvent(event))
  const message = session.receiveEvent(event)
  check(message?.kind === CHAT_MESSAGE_KIND)
  return JSON.parse(message.content)
}

export function service(secret, key, quote, review) {
  const provider = getPublicKey(secret)
  const pending = new Map()
  return async (event, packet) => {
    for (const [id, item] of pending) if (item.until <= now()) pending.delete(id)
    if (packet.op === 'challenge') {
      check(hex(packet.nonce) && pending.size < 128)
      const document = await quote(packet.nonce)
      const invite = Invite.createNew(provider, provider)
      const offer = finalizeEvent(invite.getEvent(), secret)
      pending.set(event.id, { invite, author: event.pubkey, until: now() + 60 })
      return { document, offer, signature: endorse(key, event.id, offer.id) }
    }
    const { challenge, acceptance, message } = packet
    const item = pending.get(challenge)
    check(packet.op === 'review' && item && item.author === event.pubkey)
    pending.delete(challenge)
    const { invite } = item
    check(acceptance.kind === INVITE_RESPONSE_KIND && verifyEvent(acceptance) &&
      hasMetadataPrivacyVersion(acceptance) && acceptance.tags.some(([k, v]) =>
        k === 'p' && v === invite.inviterEphemeralPublicKey))
    // The profile itself accepts, with no delegated identity supplied by the caller.
    const peer = await decryptInviteResponse({
      envelopeContent: acceptance.content, envelopeSenderPubkey: acceptance.pubkey,
      inviterEphemeralPrivateKey: invite.inviterEphemeralPrivateKey,
      inviterPrivateKey: secret, inviterPublicKey: provider, sharedSecret: invite.sharedSecret
    })
    check(!peer.ownerPublicKey && peer.inviteeSessionPublicKey === message.pubkey)
    const session = createSessionFromAccept({
      theirPublicKey: peer.inviteeSessionPublicKey, ourSessionPrivateKey: invite.inviterEphemeralPrivateKey,
      sharedSecret: invite.sharedSecret, isSender: false
    })
    const input = receive(session, message)
    check(input.challenge === challenge)
    const result = await review(peer.inviteeIdentity, input)
    return { message: send(session, { ...result, challenge }) }
  }
}

export async function review(relay, provider, verify, input, secret) {
  check(hex(provider) || (!input && provider === undefined), 'Expected provider public key')
  if (input) {
    check([input.buyer, input.seller].includes(getPublicKey(secret)), 'Wrong trader key')
    caseId(input)
  }
  const route = generateSecretKey()
  const nonce = randomNonce()
  const challenge = request(route, provider, { op: 'challenge', nonce: toHex(nonce) })
  const { offer, signature, document, provider: responder } = await exchange(relay, provider, challenge)
  provider ??= responder
  check(offer.kind === INVITE_EVENT_KIND && offer.pubkey === provider && verifyEvent(offer))
  const { facts, model, expires } = await verify(document, nonce)
  authenticate(facts, challenge.id, offer.id, signature)
  const until = Math.min(challenge.created_at + 60, expires, facts.freshnessExpiresAt.getTime() / 1000)
  check(until > now(), 'Expired verification')
  const proof = { provider, cpu: facts.enclaveMeasurement.platform,
    gpu: 'NVIDIA GH100 signature', gpu_policy: 'Measured boot checks firmware and confidential mode',
    config: facts.config.digest, runtime: facts.runtime.digest, platform: facts.platform.digest, model }
  if (!input) return proof
  const { session, event: acceptance } = await Invite.fromEvent(offer).accept(getPublicKey(secret), secret)
  const message = send(session, { ...input, challenge: challenge.id })
  const packet = request(route, provider, { op: 'review', challenge: challenge.id, acceptance, message })
  check(until > now() && packet.content.length <= 24000, 'Expired verification or oversized evidence')
  const reply = await exchange(relay, provider, packet)
  const result = receive(session, reply.message)
  check(result.challenge === challenge.id && result.id === caseId(input))
  return { proof, id: result.id, advisory: result.status }
}
