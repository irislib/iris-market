/**
 * An optional copy of a person's orders and messages on our file server, which only their twelve words open.
 * Nothing is kept there until somebody turns it on, and each device has a copy of its own. Signing in with the
 * words brings the records back by itself. The apps do the same, see
 * `crates/market-core/src/server_copy.rs`; `shared/server-copy.json` holds the shared examples.
 *
 * The records are spread over sixteen files, so a new message changes one of them. Each file is locked with a key
 * that is made from its own content. A small signed note lists the files and is itself locked. Its author is a key
 * from the words that nothing links to the profile, and money codes are never part of it. The files are sent with
 * the person's own key, so that a server can keep those of people it knows longer.
 *
 * Turning the copy off replaces the note with an empty one. That takes away the only keys of the files, which may
 * stay online: anybody can hold a file that was sent once, so no server can promise to delete it.
 */
import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils.js'
import {finalizeEvent, getPublicKey, nip44, type Event, type EventTemplate, type Filter, type VerifiedEvent} from 'nostr-tools'
import {copyEntry, copySecret, profileSecret} from '../recovery-words.ts'
import {copyId, type Copies} from './device-sync.ts'
import type {Vault} from './vault.ts'

const KIND = 30078, KEY = 'market/server-copy/v1', MAX_FILE = 16 * 1024 * 1024, MAX_ENTRIES = 32
/** A server may drop files nobody asked for in a while, so they go out again. */
const REFRESH = 7 * 86_400, SOON = 10_000, LATER = 6 * 3_600_000, RETRY = 5 * 60_000
/** How long a device trusts that nobody turned its copy off from another one. Seconds. */
const CHECK = 3600
const NHASH = /^nhash1[02-9ac-hj-np-z]{20,400}$/, ENTRY = /^[a-f0-9]{32}$/

/** What the person sees about their copies. */
export interface ServerCopy {
  on: boolean
  saving: boolean
  /** Seconds. */
  savedAt?: number
  /** The last try did not work. The next one comes by itself. */
  failed: boolean
  /** Turned off, but the server still has it. */
  leaving: boolean
  /** Earlier orders and messages are coming in from a copy. */
  reading: boolean
  /** A copy brought this person's history here, and nobody has said yet whether this device goes on keeping one. */
  offer: boolean
  /** Orders or messages came from it when somebody signed in here. */
  came: boolean
  /** Copies of the person's other devices. */
  others: {entry: string; at: number}[]
}
interface Index {v: 1; at: number; /** The address of each file, which also opens it. */ files: string[]; off?: true}
interface Saved {
  on: boolean
  leaving?: boolean
  read?: boolean
  /** Another device had a copy when somebody signed in here. */
  offer?: boolean
  came?: boolean
  at?: number
  /** When the note was signed. The next one has to be newer. */
  signed?: number
  files: Record<string, {digest: string; address: string; at: number}>
  /** Records came from a copy before this device had followed the list of the person's devices. */
  cameFirst?: boolean
}
export type OpenCopyFiles = (sign: (draft: EventTemplate) => VerifiedEvent) => CopyFiles
export interface CopyFiles {
  put(bytes: Uint8Array): Promise<string>
  open(nhash: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>
}
export interface CopyTransport {
  query(filters: Filter[], options?: {signal?: AbortSignal; waitForMost?: boolean}): Promise<{events: Event[]; sources?: {complete: boolean}[]}>
  publish(event: Event): Promise<{remoteAccepted: boolean}>
}

/** The records of all kinds in one text per file. The same records always make the same text. */
export function copyTexts(entry: string, sources: Record<string, Copies>) {
  const parts = new Map<string, [string, string, unknown][]>()
  for (const [scope, copies] of Object.entries(sources)) for (const record of copies.list()) {
    const value = record.value() as {expires?: number} | undefined
    // What should disappear is not put away anywhere else.
    if (!value || value.expires) continue
    const id = copyId(record.key), part = parts.get(id[0]) ?? []
    part.push([id, scope, value]); parts.set(id[0], part)
  }
  return new Map([...parts].map(([part, records]) => [part, JSON.stringify({v: 1, from: entry, records: records.sort(([a], [b]) => a < b ? -1 : 1).map(([, scope, value]) => [scope, value])})]))
}
export function readCopyText(bytes: Uint8Array): [string, unknown][] {
  const text = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes))
  if (text?.v !== 1 || !Array.isArray(text.records)) throw new Error('This copy is from a newer version.')
  return text.records.filter((record: unknown) => Array.isArray(record) && record.length === 2 && typeof record[0] === 'string')
}
const lock = (key: Uint8Array) => nip44.v2.utils.getConversationKey(key, getPublicKey(key))
export function signIndex(key: Uint8Array, entry: string, index: Index, at: number) {
  return finalizeEvent({kind: KIND, created_at: at, tags: [['d', entry]], content: nip44.v2.encrypt(JSON.stringify(index), lock(key))}, key)
}
export function readIndex(key: Uint8Array, event: Event): Index | undefined {
  try {
    const index = JSON.parse(nip44.v2.decrypt(event.content, lock(key))) as Index
    return index?.v === 1 && Number.isSafeInteger(index.at) && Array.isArray(index.files) && index.files.length <= 64
      && index.files.every(file => typeof file === 'string' && NHASH.test(file)) ? index : undefined
  } catch { return undefined }
}

export function createServerCopy({vault, words, device, madeHere, followed, sources, transport, openFiles, changed, check, now = () => Math.floor(Date.now() / 1000), soon = SOON}: {
  vault: Pick<Vault, 'get' | 'put'>; words: string; device: string
  /** The words were made on this device, so there is nothing to bring back. */
  madeHere: boolean
  /** This device has followed the list of the person's devices. */
  followed(): boolean
  sources: Record<string, Copies>; transport: CopyTransport; openFiles: OpenCopyFiles
  changed(): void; check(): void; now?(): number; soon?: number
}) {
  const key = copySecret(words), author = getPublicKey(key), own = copyEntry(words, device)
  const me = profileSecret(words), files = openFiles(draft => finalizeEvent(draft, me))
  let saved: Saved = {on: false, files: {}}, busy: 'saving' | 'reading' | undefined, checked = 0, failed = false, closed = false
  let others: ServerCopy['others'] = [], timer: ReturnType<typeof setTimeout> | undefined, due = Infinity, working: Promise<void> | undefined
  const keep = async (next: Partial<Saved>) => { check(); saved = {...saved, ...next}; await vault.put(KEY, saved); check() }
  const show = (state?: typeof busy) => { if (busy !== state) { busy = state; changed() } }

  /** The newest note of every device. Fails when hardly any server answered. */
  async function notes(entry?: string) {
    const {events, sources: servers = []} = await transport.query([{kinds: [KIND], authors: [author], ...(entry ? {'#d': [entry]} : {})}], {waitForMost: true, signal: AbortSignal.timeout(15_000)})
    check()
    if (servers.filter(server => server.complete).length * 2 <= servers.length) throw new Error('No answer')
    const newest = new Map<string, {signed: number; index: Index}>()
    for (const event of events) {
      const name = event.tags.find(([tag]) => tag === 'd')?.[1] ?? '', index = event.pubkey === author && ENTRY.test(name) ? readIndex(key, event) : undefined
      if (index && event.created_at > (newest.get(name)?.signed ?? -1)) newest.set(name, {signed: event.created_at, index})
    }
    return newest
  }
  async function publish(entry: string, index: Index, after = 0) {
    const signed = Math.max(now(), after + 1)
    if (!(await transport.publish(signIndex(key, entry, index, signed))).remoteAccepted) throw new Error('No answer')
    check(); return signed
  }
  async function save() {
    const texts = [...copyTexts(own, sources)].map(([part, text]) => { const bytes = utf8ToBytes(text); return {part, bytes, digest: bytesToHex(sha256(bytes))} })
    const at = now(), next: Saved['files'] = {}, gone = Object.keys(saved.files).some(part => !texts.some(text => text.part === part))
    const still = ({part, digest}: {part: string; digest: string}) => saved.files[part]?.digest === digest && at - saved.files[part].at < REFRESH
    if (saved.at && !gone && texts.every(still) && at - checked < CHECK) return
    const mine = (await notes(own)).get(own)
    checked = at
    if (mine?.index.off && mine.signed > (saved.signed ?? 0)) { await keep({on: false, files: {}, at: undefined, signed: mine.signed}); changed(); return }
    // Without its note on the servers, nobody knows whether the files are still there either.
    const known = mine && !mine.index.off
    let news = gone || !known
    for (const text of texts) {
      const {part, bytes, digest} = text
      if (known && still(text)) { next[part] = saved.files[part]; continue }
      show('saving')
      if (bytes.length > MAX_FILE) throw new Error('Too large')
      const address = await files.put(bytes)
      check(); next[part] = {digest, address, at}; news = true
    }
    // It may have been turned off while the files went out.
    if (!news || !saved.on) return
    const signed = await publish(own, {v: 1, at, files: Object.values(next).map(file => file.address)}, Math.max(saved.signed ?? 0, mine?.signed ?? 0))
    failed = false
    await keep({files: next, at, signed})
  }
  /** Puts an empty note in place of the one that holds the keys of the files, so nothing opens them any more. */
  async function withdraw(entry: string, after = 0) {
    const theirs = (await notes(entry)).get(entry), newest = Math.max(after, theirs?.signed ?? 0)
    return theirs && !theirs.index.off ? publish(entry, {v: 1, at: now(), files: [], off: true}, newest) : newest
  }
  async function leave() {
    const signed = await withdraw(own, saved.signed)
    await keep({files: {}, at: undefined, signed})
    if (!saved.on) await keep({leaving: undefined})
    changed()
  }
  async function read() {
    show('reading')
    const found: Record<string, unknown[]> = {}
    let missing = false
    const theirs = [...await notes()].filter(([entry]) => entry !== own)
    for (const [, {index}] of theirs.sort(([, a], [, b]) => b.index.at - a.index.at).slice(0, MAX_ENTRIES)) for (const nhash of index.files) {
      try { for (const [scope, value] of readCopyText(await files.open(nhash, MAX_FILE))) (found[scope] ??= []).push(value) }
      // One that is gone or damaged stays that way. One that did not come now may come later.
      catch (error) { if (!(error instanceof Error && ['gone', 'damaged'].includes(error.message))) missing = true }
      check()
    }
    if (Object.keys(found).length && !followed() && Object.values(sources).every(copies => !copies.list().length)) await keep({cameFirst: true})
    // Orders come first: messages and steps belong to them. All of it is history, so nothing alerts.
    for (const [scope, copies] of Object.entries(sources)) if (found[scope]) { await copies.take(found[scope], Number.MAX_SAFE_INTEGER); check() }
    if (missing) throw new Error('No answer')
    await keep({read: true, offer: theirs.some(([, {index}]) => !index.off) && !saved.on || undefined, came: Object.keys(found).length > 0 || undefined})
    changed()
  }

  function plan(wait: number) {
    if (closed || now() * 1000 + wait >= due) return
    clearTimeout(timer); due = now() * 1000 + wait
    timer = setTimeout(() => { due = Infinity; void work() }, wait)
    ;(timer as {unref?: () => void}).unref?.()
  }
  function work(): Promise<void> {
    return working ??= (async () => {
      const before = failed
      let missed = false
      // What another device kept may be out of reach for a while. This device's own copy doesn't wait for it.
      try { if (!madeHere && !saved.read) await read() } catch { missed = true }
      try {
        check()
        if (saved.leaving) await leave()
        if (saved.on) await save()
        failed = false
      } catch { failed = true }
      finally {
        if (!closed) { working = undefined; if (before !== failed && !busy) changed(); show(); if (failed || missed) plan(RETRY); else if (saved.on) plan(LATER) }
      }
    })()
  }

  return {
    async load() {
      saved = {...saved, ...await vault.get<Saved>(KEY)}; check()
      if (saved.on || saved.leaving || !madeHere && !saved.read) plan(Math.min(soon, 1000))
    },
    /** What came from a copy says nothing about which device was here first. */
    cameFirst: () => !!saved.cameFirst,
    async forgetCameFirst() { if (saved.cameFirst) await keep({cameFirst: undefined}) },
    /** Something may have changed. Harmless to call often. */
    touch() { if (saved.on) plan(soon) },
    /** The page may be gone soon, so what waits goes out now. */
    hurry() { if (saved.on && due - now() * 1000 <= soon) plan(0) },
    /** This device keeps no copy of its own, and need not ask again. */
    async decline() { await keep({offer: undefined}); changed() },
    async set(on: boolean) {
      if (on === saved.on) return
      await keep(on ? {on, leaving: undefined, offer: undefined} : {on, leaving: true, offer: undefined}); failed = false; changed()
      // What runs now may have started before this answer.
      await working; await work()
    },
    /** Looks which copies there are. */
    async look() {
      others = [...await notes()].filter(([entry, {index}]) => entry !== own && !index.off).map(([entry, {index}]) => ({entry, at: index.at})).sort((a, b) => b.at - a.at)
      // Turned off meanwhile, so there is nothing to go on with.
      if (saved.offer && !others.length) await keep({offer: undefined})
      changed()
    },
    /** Turns the copy of another device off. That device notices and stops making one. */
    async remove(entry: string) {
      await withdraw(entry)
      others = others.filter(other => other.entry !== entry); changed()
    },
    view: (): ServerCopy => ({on: saved.on, saving: busy === 'saving' || saved.on && !saved.at && !failed, ...(saved.at ? {savedAt: saved.at} : {}), failed, leaving: !!saved.leaving, reading: busy === 'reading', offer: !!saved.offer && !saved.on, came: !!saved.came, others}),
    close() { closed = true; clearTimeout(timer); key.fill(0) },
  }
}
export type ServerCopies = ReturnType<typeof createServerCopy>
