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

// Only exchange the signed agreement digest inside the ratchet. The judge
// cannot invent the other trader's agreement or use it for another instance.
const PIN_KIND = 21093
const commitment = (provider, id) => JSON.stringify(['iris-escrow-pin-v1', provider, id])
function checkPin(receipt, author, provider, id) {
  check(receipt.kind === PIN_KIND && receipt.pubkey === author && receipt.tags.length === 0 &&
    receipt.content === commitment(provider, id) && verifyEvent(receipt), 'Invalid trade confirmation')
}

function confirmations(provider) {
  const pins = new Map()
  function expire() {
    for (const [key, pin] of pins) if (pin.until <= now()) pins.delete(key)
  }
  setInterval(expire, 60000).unref()
  return (author, { id, peer, receipt }) => {
    check(hex(id) && hex(peer) && author !== peer)
    checkPin(receipt, author, provider, id)
    expire()
    const key = id + author
    check(pins.has(key) || pins.size < 512)
    pins.set(key, { peer, receipt, until: now() + 3600 })
    const other = pins.get(id + peer)
    return { id, receipt: other?.peer === author ? other.receipt : undefined }
  }
}

export function service(secret, key, quote, review) {
  const provider = getPublicKey(secret)
  const pending = new Map()
  const confirm = confirmations(provider)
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
    const result = input.action === 'pin'
      ? confirm(peer.inviteeIdentity, input)
      : await review(peer.inviteeIdentity, input)
    return { message: send(session, { ...result, challenge }) }
  }
}

export async function review(relay, provider, verify, input, secret, tradePin, retry = false) {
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
  const { facts, model, expires, haps } = await verify(document, nonce)
  authenticate(facts, challenge.id, offer.id, signature)
  const until = Math.min(challenge.created_at + 60, expires, facts.freshnessExpiresAt.getTime() / 1000)
  check(until > now(), 'Expired verification')
  check(hex(haps?.release) && Number.isSafeInteger(haps.minimum) && haps.minimum > 0 &&
    Number.isSafeInteger(haps.audits) && haps.audits >= haps.minimum, 'Missing Haps approval')
  const proof = { haps, provider, cpu: facts.enclaveMeasurement.platform,
    gpu: 'NVIDIA GH100 signature', gpu_policy: 'Measured boot checks firmware and confidential mode',
    config: facts.config.digest, runtime: facts.runtime.digest, platform: facts.platform.digest, model }
  if (!input) return proof
  const author = getPublicKey(secret)
  const { id, confirmed, confirm } = await tradePin(input, author, provider, haps)
  const peer = input.buyer === author ? input.seller : input.buyer
  check(!retry || confirmed, 'Missing saved trade confirmation')
  // Repeat explicit pins so the peer can recover a lost or expired receipt.
  const exchangePins = !confirmed || input.action === 'pin'
  const { session, event: acceptance } = await Invite.fromEvent(offer).accept(author, secret)
  const payload = exchangePins ? {
    action: 'pin', id, peer, receipt: finalizeEvent({
      kind: PIN_KIND, created_at: now(), tags: [], content: commitment(provider, id)
    }, secret)
  } : input
  const message = send(session, { ...payload, challenge: challenge.id })
  const packet = request(route, provider, { op: 'review', challenge: challenge.id, acceptance, message })
  check(until > now() && packet.content.length <= 24000, 'Expired verification or oversized evidence')
  const reply = await exchange(relay, provider, packet)
  const result = receive(session, reply.message)
  check(result.challenge === challenge.id && result.id === id)
  if (exchangePins) {
    if (result.receipt) {
      checkPin(result.receipt, peer, provider, id)
      if (!confirmed) await confirm()
    } else if (!confirmed) return { proof, id, agreement: 'waiting' }
    if (input.action === 'pin') return { proof, id, agreement: 'confirmed' }
    // A first submit can also collect the other signature. Send the actual
    // statement only on a fresh, independently verified session.
    return review(relay, provider, verify, input, secret, tradePin, true)
  }
  return { proof, id, advisory: result.status }
}
