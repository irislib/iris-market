import test from 'node:test'
import assert from 'node:assert/strict'
import { sha256, toHex } from '@hashtree/core'
import { ArchiveCache, createPatience, isAway, MapAway } from '../src/map/patience.ts'
import { MapBlockCache } from '../src/map/cache.ts'
import { createPmtilesSource } from '../src/map/source.ts'

const memory = () => { const rows = new Map(); return { get: async hash => rows.get(toHex(hash)) ?? null, has: async hash => rows.has(toHex(hash)), put: async (hash, data) => { rows.set(toHex(hash), data); return true }, delete: async hash => rows.delete(toHex(hash)), totalBytes: async () => 0, evict: async () => 0, count: async () => rows.size, clear: async () => rows.clear(), close() {} } }

test('map data that did not arrive is asked for again until it does', async () => {
  const seen = [], patient = createPatience({ delays: [1, 2], onWaiting: away => seen.push(away) })
  let tries = 0
  assert.equal(await patient(async () => { if (++tries < 5) throw new MapAway('away'); return 'tile' }), 'tile')
  assert.equal(tries, 5); assert.deepEqual(seen, [true, false])
  assert.equal(await patient(async () => 'near'), 'near'); assert.deepEqual(seen, [true, false], 'nothing waits when all is well')
})

test('missing or wrong map data is not asked for again', async () => {
  const patient = createPatience({ delays: [1] }); let tries = 0
  await assert.rejects(patient(async () => { tries++; throw new Error('Map block failed its integrity check') }), /integrity/)
  assert.equal(tries, 1)
})

test('one read that gets through, or the device coming online, wakes the others at once', async () => {
  const connection = new EventTarget(), patient = createPatience({ delays: [60_000], connection })
  let open = false
  const read = name => async () => { if (!open) throw new MapAway('away'); return name }
  const both = Promise.all([patient(read('a')), patient(read('b'))])
  await new Promise(resolve => setImmediate(resolve))
  open = true; connection.dispatchEvent(new Event('online'))
  assert.deepEqual(await both, ['a', 'b'])
  // The second waits a minute by itself, but follows the first.
  open = false; const slow = patient(read('slow')); await new Promise(resolve => setImmediate(resolve)); open = true
  let first = true; const quick = createPatience({ delays: [1] })
  await quick(async () => { if (first) { first = false; throw new MapAway('away') } return 'quick' })
  connection.dispatchEvent(new Event('online')); assert.equal(await slow, 'slow')
})

test('closing the map or giving up on a tile ends its wait', async () => {
  const closing = new AbortController(), tile = new AbortController(), seen = []
  const patient = createPatience({ signal: closing.signal, delays: [60_000], onWaiting: away => seen.push(away) })
  const away = async () => { throw new MapAway('away') }
  const given = assert.rejects(patient(away, tile.signal), { name: 'AbortError' }), closed = assert.rejects(patient(away), { name: 'AbortError' })
  await new Promise(resolve => setImmediate(resolve))
  tile.abort(); await given; assert.deepEqual(seen, [true]); closing.abort(); await closed; assert.deepEqual(seen, [true, false])
})

test('a dropped connection and a busy server count as away, a missing block does not', async () => {
  const data = new TextEncoder().encode('tile'), hash = await sha256(data)
  const cache = reply => new MapBlockCache({ store: memory(), locks: null, fetchImpl: reply })
  for (const reply of [async () => { throw new TypeError('Failed to fetch') }, async () => new Response('', { status: 503 }), async () => new Response('', { status: 429 }), async () => { throw new DOMException('slow', 'TimeoutError') }]) await assert.rejects(cache(reply).get(hash), isAway)
  await assert.rejects(cache(async () => new Response('', { status: 404 })).get(hash), error => !isAway(error))
})

test('the map archive opens after its first read failed', async () => {
  const archive = new ArchiveCache(8), key = 'archive'; let tries = 0
  const source = { getKey: () => key, getBytes: async () => { tries++; throw new MapAway('away') } }
  await assert.rejects(archive.getHeader(source), isAway); await assert.rejects(archive.getHeader(source), isAway)
  assert.equal(tries, 2, 'the failure was not remembered'); assert.equal(archive.cache.size, 0)
  // Tiles wait inside the source, so the map never hears about the drop.
  let away = true
  const patient = createPatience({ delays: [1] }), bytes = createPmtilesSource({ read: async () => { if (away) { away = false; throw new MapAway('away') } return new Uint8Array([1, 2]) } }, key, patient)
  assert.deepEqual(new Uint8Array((await bytes.getBytes(0, 2)).data), new Uint8Array([1, 2]))
})
