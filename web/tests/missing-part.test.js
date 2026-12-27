import test from 'node:test'
import assert from 'node:assert/strict'
import {loadNewest, watchMissingParts} from '../src/missing-part.ts'

const pause = () => new Promise(done => setTimeout(done, 5))

function page({online = true} = {}) {
  const target = new EventTarget(), kept = new Map(), did = []
  const state = {target, did, online, at: 1_000_000, fire: kind => target.dispatchEvent(new Event(kind))}
  state.watch = () => watchMissingParts({target, ask: () => did.push('ask'), wait: () => did.push('wait'), busy: () => state.busy, reload: () => did.push('reload'), online: () => state.online, now: () => state.at, pause: 0,
    storage: {getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value)}})
  state.watch()
  return state
}

test('a page nobody touched yet loads again by itself, once', async () => {
  const p = page()
  p.fire('vite:preloadError'); await pause()
  assert.deepEqual(p.did, ['reload'])
  p.at += 5_000; p.fire('vite:preloadError'); await pause()
  assert.deepEqual(p.did, ['reload', 'ask'])
})

test('somebody using the page is asked, so nothing typed is lost', async () => {
  const p = page()
  p.fire('keydown'); p.fire('vite:preloadError')
  assert.deepEqual(p.did, ['ask'])
  const starting = page()
  starting.fire('vite:preloadError'); starting.fire('pointerdown'); await pause()
  assert.deepEqual(starting.did, ['ask'])
})

test('without a connection the page waits until it is back', async () => {
  const p = page({online: false})
  p.fire('vite:preloadError'); await pause()
  assert.deepEqual(p.did, ['wait'], 'it says so')
  p.online = true; p.fire('online')
  assert.deepEqual(p.did, ['wait', 'reload'])
  // The connection drops again right away.
  p.did.length = 0; p.at += 5_000; p.online = false; p.fire('vite:preloadError'); await pause(); p.online = true; p.fire('online')
  assert.deepEqual(p.did, ['wait', 'reload'])
})

test('somebody who waited for the connection gets the page by itself, unless something is typed', async () => {
  const p = page({online: false})
  p.fire('pointerdown'); p.fire('vite:preloadError'); p.busy = true; p.online = true; p.fire('online')
  assert.deepEqual(p.did, ['wait', 'ask'])
  p.busy = false; p.fire('online')
  assert.deepEqual(p.did, ['wait', 'ask', 'reload'])
})

test('a connection that comes back changes nothing when every part is there', () => {
  const p = page()
  p.fire('online')
  assert.deepEqual(p.did, [])
})

test('asking for the page again takes the version that is waiting', async () => {
  const did = [], serviceWorker = new EventTarget()
  serviceWorker.getRegistration = async () => ({waiting: {postMessage: text => { did.push(text); serviceWorker.dispatchEvent(new Event('controllerchange')) }}})
  await loadNewest(serviceWorker, () => did.push('reload'))
  assert.deepEqual(did, ['use-now', 'reload'])
  serviceWorker.getRegistration = async () => ({})
  did.length = 0; await loadNewest(serviceWorker, () => did.push('reload'))
  assert.deepEqual(did, ['reload'])
})
