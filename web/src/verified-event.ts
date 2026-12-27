import type { Event as NostrEvent, VerifiedEvent } from 'nostr-tools/pure';
import { isWasmVerifierReady, verifyEvent as verifyEventWasm, verifyEventsBatchSync, warmupVerifier } from 'nostr-pubsub/verify';

const encoder = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
// Module-private registry of deeply frozen, sanitized wire events verified in
// this realm (or sanitized from our own same-origin nostr.worker.js which
// already ran Schnorr verification). External, mutable, serialized or
// storage-read objects are never members and always undergo full verification.
const verified = new WeakMap<VerifiedEvent, number>();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).length;
}

/** Eagerly instantiate the libsecp256k1 WASM verifier in the background. */
export function warmupEventVerifier(): Promise<boolean> {
  return warmupVerifier();
}

export function isWasmEventVerifierReady(): boolean {
  return isWasmVerifierReady();
}

function sanitizeEvent(input: unknown, maxBytes: number, maxTags: number): { event: NostrEvent; size: number } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as NostrEvent;
  if (
    !Number.isSafeInteger(raw.kind) ||
    !Number.isSafeInteger(raw.created_at) || raw.created_at < 0 ||
    typeof raw.id !== 'string' || !HEX64.test(raw.id) ||
    typeof raw.pubkey !== 'string' || !HEX64.test(raw.pubkey) ||
    typeof raw.sig !== 'string' || !HEX128.test(raw.sig) ||
    typeof raw.content !== 'string' ||
    !Array.isArray(raw.tags) || raw.tags.length > maxTags
  ) return null;
  const tags: string[][] = new Array(raw.tags.length);
  for (let i = 0; i < raw.tags.length; i++) {
    const tag = raw.tags[i];
    if (!Array.isArray(tag) || tag.length === 0 || !tag.every(v => typeof v === 'string')) return null;
    tags[i] = Object.freeze([...tag]) as unknown as string[];
  }
  const event: NostrEvent = {
    id: raw.id, pubkey: raw.pubkey, created_at: raw.created_at,
    kind: raw.kind, tags: Object.freeze(tags) as unknown as string[][],
    content: raw.content, sig: raw.sig,
  };
  const json = JSON.stringify(event);
  if (json.length > maxBytes) return null;
  const size = utf8Bytes(json);
  if (size > maxBytes) return null;
  return { event, size };
}

/** Verify and freeze a clean 7-field wire copy, or reuse an already-frozen verified one. */
export function verifyCleanEvent(input: unknown, maxBytes = 1024 * 1024, maxTags = 10000): VerifiedEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const cached = verified.get(input as VerifiedEvent);
  if (cached !== undefined) {
    const event = input as VerifiedEvent;
    return cached <= maxBytes && event.tags.length <= maxTags ? event : null;
  }
  const sanitized = sanitizeEvent(input, maxBytes, maxTags);
  if (!sanitized || !verifyEventWasm(sanitized.event)) return null;
  const frozen = Object.freeze(sanitized.event) as VerifiedEvent;
  verified.set(frozen, sanitized.size);
  return frozen;
}

/** Batch-verify and freeze clean 7-field wire copies via WASM batch verification (with JS fallback). */
export function verifyCleanEventsBatch(inputs: readonly unknown[], maxBytes = 1024 * 1024, maxTags = 10000): Array<VerifiedEvent | null> {
  const out: Array<VerifiedEvent | null> = new Array(inputs.length).fill(null);
  const pendingIndices: number[] = [];
  const pendingSanitized: Array<{ event: NostrEvent; size: number }> = [];
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue;
    const cached = verified.get(input as VerifiedEvent);
    if (cached !== undefined) {
      const event = input as VerifiedEvent;
      if (cached <= maxBytes && event.tags.length <= maxTags) out[i] = event;
      continue;
    }
    const sanitized = sanitizeEvent(input, maxBytes, maxTags);
    if (!sanitized) continue;
    pendingIndices.push(i);
    pendingSanitized.push(sanitized);
  }
  if (pendingSanitized.length) {
    const results = verifyEventsBatchSync(pendingSanitized.map(item => item.event));
    for (let j = 0; j < pendingSanitized.length; j++) {
      if (!results[j]) continue;
      const frozen = Object.freeze(pendingSanitized[j].event) as VerifiedEvent;
      verified.set(frozen, pendingSanitized[j].size);
      out[pendingIndices[j]] = frozen;
    }
  }
  return out;
}

/**
 * Sanitize and freeze an event already cryptographically verified by our own
 * same-origin `nostr.worker.js`. Never use for external, IDB, or relay inputs.
 */
export function trustSameOriginWorkerEvent(input: unknown, maxBytes = 1024 * 1024, maxTags = 10000): VerifiedEvent | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const cached = verified.get(input as VerifiedEvent);
  if (cached !== undefined) {
    const event = input as VerifiedEvent;
    return cached <= maxBytes && event.tags.length <= maxTags ? event : null;
  }
  const sanitized = sanitizeEvent(input, maxBytes, maxTags);
  if (!sanitized) return null;
  const frozen = Object.freeze(sanitized.event) as VerifiedEvent;
  verified.set(frozen, sanitized.size);
  return frozen;
}

/** Exact byte-equivalent comparison against an already-verified wire event. */
export function sameWireEvent(input: unknown, known: NostrEvent): boolean {
  if (input === known) return true;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  try {
    const a = input as NostrEvent;
    if (
      a.id !== known.id || a.pubkey !== known.pubkey || a.kind !== known.kind ||
      a.created_at !== known.created_at || a.sig !== known.sig || a.content !== known.content ||
      !Array.isArray(a.tags) || a.tags.length !== known.tags.length
    ) return false;
    return a.tags.every((at, i) => Array.isArray(at) && at.length === known.tags[i].length && at.every((v, j) => v === known.tags[i][j]));
  } catch {
    return false;
  }
}
