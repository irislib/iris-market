import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createVault } from '../src/messaging/vault.ts'
import { createChatControls } from '../src/messaging/chat-controls.ts'
import { wantsBitcoinOrderSearch } from '../src/bitcoin-order-feed.ts'
import { setupRates, RATE_POLICY } from '../src/currency.ts'
import { firstOpenMint } from '../src/wallet/mints.ts'
import { createOfflineShell } from '../src/offline-shell.ts'
import { MapBlockCache } from '../src/map/cache.ts'
import { MarketRelayClient } from '../src/market.ts'
import { FeedFilterClient } from '../src/feed-filter/client.ts'

function memoryBackend() {
  let stored
  let writes = 0
  return {
    get writes() { return writes },
    async read() { return stored },
    async write(row, expectedVersion) {
      if ((stored?.version ?? 0) !== expectedVersion) throw new Error('conflict')
      stored = row
      writes++
    },
  }
}

test('vault putMany and delMany batch into one write each and preserve read-your-writes', async () => {
  const backend = memoryBackend()
  const vault = createVault({ backend })
  await vault.create({})
  assert.equal(backend.writes, 1)

  await vault.putMany([['a', 1], ['b', 2], ['c', 3]])
  assert.equal(backend.writes, 2, 'putMany writes once')
  assert.deepEqual(await vault.list(), ['a', 'b', 'c'])
  assert.equal(await vault.get('b'), 2)

  // Unsettled write followed immediately by get() must observe the pending write.
  const pendingPut = vault.put('d', 4)
  assert.equal(await vault.get('d'), 4)
  await pendingPut
  assert.equal(backend.writes, 3)

  await vault.delMany(['a', 'c'])
  assert.equal(backend.writes, 4, 'delMany writes once')
  assert.deepEqual(await vault.list(), ['b', 'd'])

  // No-op delMany/putMany skip unnecessary re-encryption and writes.
  await vault.putMany([])
  await vault.delMany(['missing'])
  assert.equal(backend.writes, 4)

  // Survives lock/unlock cycle intact.
  vault.lock()
  await vault.unlock()
  assert.deepEqual(await vault.list(), ['b', 'd'])
  assert.equal(await vault.get('d'), 4)
})

test('chat-controls reaction() persists once instead of twice', async () => {
  const entries = new Map()
  let puts = 0
  const vault = {
    async get(key) { return structuredClone(entries.get(key)) },
    async put(key, value) { puts++; entries.set(key, structuredClone(value)) },
  }
  const owner = '1'.repeat(64), peer = '2'.repeat(64), device = '4'.repeat(64), target = '5'.repeat(64)
  const book = createChatControls({ vault, owner, device })
  await book.load()
  await book.reaction(peer, { id: target, mine: false, delivery: 'received' }, '👍')
  assert.equal(puts, 1, 'reaction persists in a single vault write')
  assert.equal(book.jobs().length, 1)
  assert.equal(book.pendingFor(peer, target).length, 1)
})

test('wantsBitcoinOrderSearch activates only for bitcoin/fiat/p2p queries', () => {
  for (const query of ['btc', 'bitcoin', 'BTC SEPA', '1000 sats', 'lightning', 'p2p eur', 'revolut', 'mostro', 'usd']) {
    assert.equal(wantsBitcoinOrderSearch(query), true, `expected true for ${query}`)
  }
  for (const query of ['', '   ', 'bicycle', 'wooden chair', 'camera helsinki', 'winter jacket', 'headphones']) {
    assert.equal(wantsBitcoinOrderSearch(query), false, `expected false for ${query}`)
  }
})

test('setupRates skips immediate boot refresh when cached rates are fresh and schedules remaining TTL', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const baseNow = 1_800_000_000
  let currentNow = baseNow
  const store = new Map()
  const storage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  }
  const freshAt = baseNow - 60 // 60s old (< 300s refreshMs)
  storage.setItem('market-exchange-rates-v1', JSON.stringify({
    EUR: { value: 90000, source: 'Coinbase', updatedAt: freshAt },
    USD: { value: 98000, source: 'Coinbase', updatedAt: freshAt },
  }))
  let queries = 0
  const rates = setupRates({
    currencies: ['EUR', 'USD'],
    storage,
    now: () => currentNow,
    query: async () => { queries++; return { events: [], complete: true } },
    fetchImpl: async () => { queries++; return new Response('', { status: 500 }) },
  })
  try {
    await Promise.resolve()
    assert.equal(queries, 0, 'fresh cache skips immediate boot refresh')
    assert.equal(rates.snapshot().status, 'fresh')
    assert.equal(rates.snapshot().rates.EUR.value, 90000)

    // Still fresh after 200s (total 260s < 300s).
    currentNow = baseNow + 200
    t.mock.timers.tick(200_000)
    await Promise.resolve()
    assert.equal(queries, 0)

    // Once remaining TTL (240s) elapses, scheduled refresh runs.
    currentNow = baseNow + 245
    t.mock.timers.tick(45_000)
    await Promise.resolve()
    assert(queries >= 1, 'refresh runs once TTL expires')
  } finally {
    rates.close()
  }

  // Stale cache triggers immediate refresh on boot.
  let staleQueries = 0
  storage.setItem('market-exchange-rates-v1', JSON.stringify({
    EUR: { value: 90000, source: 'Coinbase', updatedAt: baseNow - (RATE_POLICY.refreshMs / 1000) - 5 },
    USD: { value: 98000, source: 'Coinbase', updatedAt: baseNow - (RATE_POLICY.refreshMs / 1000) - 5 },
  }))
  const staleRates = setupRates({
    currencies: ['EUR', 'USD'],
    storage,
    now: () => baseNow,
    query: async () => { staleQueries++; return { events: [], complete: true } },
    fetchImpl: async () => { staleQueries++; return new Response('', { status: 500 }) },
  })
  try {
    await Promise.resolve()
    assert(staleQueries >= 1, 'stale cache refreshes immediately on boot')
  } finally {
    staleRates.close()
  }
})

test('firstOpenMint resolves immediately on the first open mint without waiting on slow fallbacks', async () => {
  const fast = 'https://fast-open.example'
  const slow = 'https://slow-fallback.example'
  const closed = 'https://closed-first.example'
  const pendingControllers = []
  const load = async (url) => {
    const href = String(url)
    if (href.startsWith(fast)) {
      return new Response(JSON.stringify({ nuts: { 4: { disabled: false }, 5: { disabled: false } } }), { status: 200 })
    }
    if (href.startsWith(closed)) {
      return new Response(JSON.stringify({ nuts: { 4: { disabled: true }, 5: { disabled: false } } }), { status: 200 })
    }
    if (href.startsWith(slow)) {
      return new Promise((_, reject) => { pendingControllers.push(reject) })
    }
    throw new Error('unexpected url: ' + href)
  }
  try {
    const pick1 = await firstOpenMint([fast, slow], load)
    assert.equal(pick1.mint, fast, 'returns fast primary mint without waiting for slow fallback')

    const pick2 = await firstOpenMint([closed, fast, slow], load)
    assert.equal(pick2.mint, fast, 'skips closed first mint and returns next open mint immediately')
    assert(pick2.closed[closed], 'records closed notice for skipped primary mint')
  } finally {
    for (const reject of pendingControllers) reject(new Error('cleanup'))
  }
})

test('offline shell installs in parallel, uses cache:default for immutable chunks, and verifies on-demand assets', async () => {
  const hash = text => createHash('sha256').update(text).digest('hex')
  const scope = 'https://example.com/market/'
  const coreBodies = {
    'index.html': '<!doctype html><title>Market</title>',
    'app.js': 'export const app=1',
    'chunks/core-a.js': 'export const a=1',
    'chunks/core-b.js': 'export const b=2',
    'chunks/core-c.js': 'export const c=3',
    'assets/style-a.css': 'body{}',
  }
  const onDemandBodies = {
    'chunks/optional-map.js': 'export const map=true',
    'chunks/tampered.js': 'export const good=true',
  }
  const toMeta = map => Object.entries(map).map(([path, text]) => ({ path, sha256: hash(text), bytes: Buffer.byteLength(text) }))
  const stores = new Map()
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)
      return {
        async put(url, response) { store.set(url, response.clone()) },
        async match(url) { return store.get(url)?.clone() },
      }
    },
    async keys() { return [...stores.keys()] },
    async delete(name) { return stores.delete(name) },
  }
  let inFlight = 0, maxInFlight = 0
  const seenCacheModes = new Map()
  const fetchedPaths = []
  let online = true
  const shell = createOfflineShell({
    scope,
    revision: hash('opt-release'),
    assets: toMeta(coreBodies),
    onDemand: toMeta(onDemandBodies),
    caches,
    fetch: async request => {
      if (!online) throw new Error('offline')
      const path = new URL(request.url).pathname.slice('/market/'.length) || 'index.html'
      fetchedPaths.push(path)
      seenCacheModes.set(path, request.cache)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight--
      if (path === 'chunks/tampered.js') return new Response('export const evil=true')
      const body = coreBodies[path] ?? onDemandBodies[path]
      return new Response(body, { headers: { 'Content-Type': 'application/javascript' } })
    },
  })

  await shell.install()
  assert(maxInFlight > 1 && maxInFlight <= 6, `expected bounded parallel install (got maxInFlight=${maxInFlight})`)
  assert.equal(seenCacheModes.get('index.html'), 'no-store')
  assert.equal(seenCacheModes.get('app.js'), 'no-store')
  assert.equal(seenCacheModes.get('chunks/core-a.js'), 'default')
  assert.equal(seenCacheModes.get('assets/style-a.css'), 'default')
  assert(!fetchedPaths.includes('chunks/optional-map.js'), 'onDemand asset is not precached during install')

  // First fetch of verified on-demand chunk downloads, verifies SHA-256, and caches it.
  const optReq = new Request(new URL('chunks/optional-map.js', scope))
  assert.equal(shell.handles(optReq), true)
  const firstRes = await shell.respond(optReq)
  assert.equal(await firstRes.text(), onDemandBodies['chunks/optional-map.js'])

  // Subsequent request works completely offline from the verified cache.
  online = false
  const cachedRes = await shell.respond(optReq)
  assert.equal(await cachedRes.text(), onDemandBodies['chunks/optional-map.js'])

  // Tampered on-demand chunk is rejected and NOT stored in cache.
  online = true
  const badReq = new Request(new URL('chunks/tampered.js', scope))
  await assert.rejects(shell.respond(badReq), /verification|bound/)
  assert(!stores.get(shell.name).has(badReq.url), 'tampered on-demand asset must never be cached')
})

test('MapBlockCache runs evict once per fetched block inside lock', async () => {
  const { sha256 } = await import('@hashtree/core')
  const data = new TextEncoder().encode('cached map block')
  const hash = await sha256(data)
  const evictions = []
  const items = new Map()
  const store = {
    async get(key) { return items.get(key)?.data ?? null },
    async put(key, bytes) { items.set(key, { data: bytes, bytes: bytes.byteLength }); return true },
    async evict(maxBytes) { evictions.push(maxBytes); return 0 },
    async totalBytes() { let total = 0; for (const v of items.values()) total += v.bytes; return total },
    async clear() { items.clear() },
    async close() {},
  }
  const cache = new MapBlockCache({ store, locks: null, fetchImpl: async () => new Response(data) })
  try {
    await cache.ready
    evictions.length = 0
    await cache.get(hash)
    assert.equal(evictions.length, 1, 'evict runs once per fetched block instead of twice')
  } finally {
    await cache.close()
  }
})

test('MarketRelayClient does not run a 1s polling setInterval when no listings have expirations', (t) => {
  let intervals = 0
  const origSetInterval = globalThis.setInterval
  globalThis.setInterval = (...args) => { intervals++; return origSetInterval(...args) }
  const client = new MarketRelayClient({
    relays: ['wss://relay.example'],
    createRuntime: () => ({
      subscribe: () => ({ close() {} }),
      query: async () => ({ events: [], complete: true }),
      close() {},
    }),
  })
  try {
    client.start()
    assert.equal(intervals, 0, 'no polling setInterval started for expiry checks')
  } finally {
    client.close()
    globalThis.setInterval = origSetInterval
  }
})

test('FeedFilterClient defers DecisionCache IndexedDB initialization until load/classify', () => {
  let idbOpens = 0
  const origIdb = globalThis.indexedDB
  globalThis.indexedDB = {
    open() { idbOpens++; throw new Error('should not open IDB eagerly') },
  }
  try {
    const client = new FeedFilterClient()
    assert.equal(idbOpens, 0, 'constructing FeedFilterClient does not open IndexedDB')
    client.dispose()
    assert.equal(idbOpens, 0, 'disposing unused FeedFilterClient does not open IndexedDB')
  } finally {
    globalThis.indexedDB = origIdb
  }
})

test('AccountController bounds photoUrls LRU at 32 with URL.revokeObjectURL and search preserves chat message nodes', async (t) => {
  const { window, settle } = await import('./support/dom.mjs')
  // Minimal shell elements expected by setupAccount
  document.body.innerHTML = `
    <button id="account-button"></button>
    <button id="inbox-tab"></button>
    <button id="header-menu-button"></button>
    <div id="header-menu"><button id="profile-menu" hidden></button></div>
    <section id="preferences-dialog"></section>
  `
  const { AccountController } = await import('../src/account/controller.svelte.ts')
  const { setupPeople, resetPeople } = await import('../src/people.ts')
  const { flushSync, mount } = await import('svelte')
  const { default: Inbox } = await import('../src/account/Inbox.svelte')
  const { createSurface } = await import('../src/surface.ts')
  setupPeople({ getRelays: () => [], isPreview: () => true })
  t.after(() => resetPeople())

  const peerA = 'a'.repeat(64)
  const peerB = 'b'.repeat(64)
  const revoked = []
  let urlCounter = 0
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  URL.createObjectURL = () => `blob:test-${++urlCounter}`
  URL.revokeObjectURL = url => { revoked.push(url) }
  t.after(() => {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  })

  const fakeMessaging = () => ({
    state: () => ({
      status: 'ready',
      ownerPubkey: '0'.repeat(64),
      canSend: true,
      canSign: true,
      chatStatus: 'ready',
      devices: [],
      conversations: [
        { pubkey: peerA, messages: [{ id: '1'.repeat(64), text: 'hello alpha', mine: false, createdAt: 1700000000, delivery: 'received' }] },
        { pubkey: peerB, messages: [{ id: '2'.repeat(64), text: 'hello beta', mine: false, createdAt: 1700000001, delivery: 'received' }] },
      ],
      orders: [],
      tradeSteps: [],
      receiptPreferences: { delivered: true, seen: true },
      retention: { mode: 'follow' },
      chatTimers: {},
    }),
    restore: async () => fakeMessaging().state(),
    destroy: async () => {},
    refreshHistory: async () => {},
    open: async () => {},
  })

  const c = new AccountController({
    getRelays: () => ['wss://relay.example'],
    isPreview: () => true,
    createMessaging: fakeMessaging,
  })
  c.state = c.messaging.state()
  c.inbox = createSurface({ className: 'account-dialog inbox-dialog', label: 'Messages' })
  const mounted = mount(Inbox, { target: c.inbox, props: { c } })
  flushSync()
  t.after(() => { c.forgetPhotos(); c.inbox.remove(); void mounted })

  // 1. Test non-destructive #chat-search filtering.
  c.selected = peerA
  c.showInbox()
  await settle()
  const messageNodeBefore = c.inbox.querySelector('#chat-messages .chat-message')
  assert(messageNodeBefore, 'chat message rendered')
  const searchInput = c.inbox.querySelector('#chat-search')
  searchInput.value = 'beta'
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
  await settle()
  const messageNodeAfter = c.inbox.querySelector('#chat-messages .chat-message')
  assert.equal(messageNodeAfter, messageNodeBefore, 'filtering #chat-search keeps existing #chat-messages DOM node intact')

  // 2. Test bounded LRU eviction (32 entries) on photoUrls while preserving photoShown.
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  c.photos = {
    open: async () => pngBytes,
    send: async () => {},
    forget: () => {},
  }
  const firstUrl = await c.openPhoto('nhash1first')
  c.photoShown = firstUrl // Keep oldest photo actively displayed in viewer!
  for (let i = 2; i <= 35; i++) {
    await c.openPhoto(`nhash1item${i}`)
  }
  assert(revoked.length >= 3, `expected >= 3 evicted object URLs, got ${revoked.length}`)
  assert(!revoked.includes(firstUrl), 'actively shown photo URL must not be revoked while displayed')

  c.forgetPhotos()
  assert(revoked.includes(firstUrl), 'forgetPhotos revokes remaining object URLs')
})

test('WASM event verifier verifies single/batch events and trustSameOriginWorkerEvent rejects malformed payloads', async () => {
  const { finalizeEvent, generateSecretKey } = await import('nostr-tools/pure')
  const {
    warmupEventVerifier,
    isWasmEventVerifierReady,
    verifyCleanEvent,
    verifyCleanEventsBatch,
    trustSameOriginWorkerEvent,
  } = await import('../src/verified-event.ts')

  const warmed = await warmupEventVerifier()
  assert.equal(warmed, true, 'WASM verifier warms up in Node')
  assert.equal(isWasmEventVerifierReady(), true)

  const sk = generateSecretKey()
  const signed = Array.from({ length: 12 }, (_, i) => finalizeEvent({
    kind: 30402,
    created_at: 1_700_000_000 + i,
    tags: [['d', `item-${i}`], ['title', `Item ${i}`]],
    content: `Listing ${i}`,
  }, sk))
  const tampered = { ...signed[0], content: 'forged' }

  const clean = verifyCleanEvent(signed[0])
  assert.equal(clean?.id, signed[0].id)
  assert.equal(Object.isFrozen(clean), true)
  assert.equal(verifyCleanEvent(tampered), null, 'tampered signature must fail closed')

  const batch = verifyCleanEventsBatch([signed[0], tampered, signed[1], { invalid: true }])
  assert.equal(batch.length, 4)
  assert.equal(batch[0]?.id, signed[0].id)
  assert.equal(batch[1], null)
  assert.equal(batch[2]?.id, signed[1].id)
  assert.equal(batch[3], null)

  const trusted = trustSameOriginWorkerEvent(signed[2])
  assert.equal(trusted?.id, signed[2].id)
  assert.equal(Object.isFrozen(trusted), true)
  assert.equal(trustSameOriginWorkerEvent({ ...signed[2], id: 'not-hex' }), null)
  assert.equal(trustSameOriginWorkerEvent({ ...signed[2], sig: 'short' }), null)
  assert.equal(trustSameOriginWorkerEvent({ ...signed[2], tags: [['a', 123]] }), null)
})

test('OrdersState memoizes per-snapshot indices and updates when payment or conversation state changes', async () => {
  const { getEncodedToken } = await import('@cashu/cashu-ts')
  const prevMatchMedia = globalThis.matchMedia
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  try {
    const { OrdersState } = await import('../src/orders-view/state.svelte.ts')
    const buyer = 'b'.repeat(64)
    const seller = 'a'.repeat(64)
    const mkToken = (sats, idx) => getEncodedToken({
      mint: 'https://testnut.cashu.space',
      unit: 'sat',
      proofs: [{ id: '00ad268c4d1f5826', amount: sats, secret: `secret-${idx}-${sats}`, C: '02' + '11'.repeat(32) }],
    })
    const orders = []
    const messages = []
    for (let i = 0; i < 50; i++) {
      const id = `order-${i}`
      orders.push({
        id,
        buyer,
        seller,
        status: 'accepted',
        payment: { amount: '10', mint: 'https://testnut.cashu.space', unit: 'sat', status: 'requested' },
        items: [{ id: `${seller}:item-${i}`, title: `Item ${i}`, price: '10', currency: 'TESTSAT', quantity: 1 }],
        createdAt: 1700000000 + i,
        updatedAt: 1700000000 + i,
        shipment: { stops: [] },
        archived: false,
        sync: 'synced',
        locationFresh: false,
      })
      messages.push({ id: `m-${i}`, text: mkToken(10, i), mine: true, createdAt: 1700000000 + i, context: { order_id: id } })
    }
    let state = { status: 'ready', ownerPubkey: buyer, orders, conversations: [{ pubkey: seller, messages }] }
    const listeners = new Set()
    const account = {
      state: () => state,
      onState: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      showAccount() {},
      closeAccount() {},
      messaging: { updateOrder: async () => {} },
    }
    const ordersState = new OrdersState({ account })
    try {
      const firstFacts = ordersState.facts(orders[0])
      assert.equal(ordersState.facts(orders[0]), firstFacts, 'facts(order) returns cached object within the same snapshot')
      assert.equal(firstFacts.money, 'sent')
      for (const order of orders) {
        const facts = ordersState.facts(order)
        assert.equal(facts.money, 'sent')
        assert.ok(ordersState.nextStep(order))
      }

      // Updating state invalidates snapshot cache and reflects the new payment status.
      const updatedOrders = orders.map((order, idx) => idx === 0
        ? { ...order, payment: { ...order.payment, status: 'received' } }
        : order)
      state = { ...state, orders: updatedOrders }
      for (const fn of listeners) fn(state)
      const secondFacts = ordersState.facts(updatedOrders[0])
      assert.notEqual(secondFacts, firstFacts, 'snapshot mutation invalidates memoized facts')
      assert.equal(secondFacts.money, 'taken')
    } finally {
      ordersState.destroy()
    }
  } finally {
    globalThis.matchMedia = prevMatchMedia
  }
})

test('places/address lazy-initializes town lookup and resolves Helsinki accurately', async () => {
  const { readFile } = await import('node:fs/promises')
  const stateSource = await readFile(new URL('../src/orders-view/state.svelte.ts', import.meta.url), 'utf8')
  assert.equal(/from ['"]\.\.\/places\/address\.ts['"]/.test(stateSource), false, 'orders-view state must not statically import places/address.ts')

  const { townPoint, parseAddress } = await import('../src/places/address.ts')
  const helsinki = townPoint('Helsinki')
  assert(helsinki && helsinki.length === 2, 'townPoint resolves Helsinki')
  assert(helsinki[0] > 24 && helsinki[0] < 26 && helsinki[1] > 59.8 && helsinki[1] < 60.5)
  assert.deepEqual(townPoint('Helsinki'), helsinki, 'subsequent lookups return consistent coordinates')
  assert.equal(parseAddress('Mannerheimintie 10, Helsinki').town, 'Helsinki')
})

test('offline-listings loadParsed returns validated listings once without double parsing', async () => {
  const { finalizeEvent, generateSecretKey } = await import('nostr-tools/pure')
  const { createPublicListingCache } = await import('../src/offline-listings.ts')
  const { parseEvent } = await import('../src/market.ts')
  const sk = generateSecretKey()
  const ev = finalizeEvent({
    kind: 30402,
    created_at: 1_700_000_000,
    tags: [['d', 'cached-lamp'], ['title', 'Cached Lamp'], ['price', '25', 'EUR']],
    content: 'Clean lamp',
  }, sk)

  let validations = 0
  const cache = createPublicListingCache({
    backend: {
      read: async () => [ev],
      write: async () => {},
    },
    validate: event => { validations++; return parseEvent(event) },
  })
  const parsed = await cache.loadParsed()
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].title, 'Cached Lamp')
  assert.equal(validations, 1, 'each cached event is validated/parsed exactly once')
})

test('publicWorkerConfig defaults graphBootstrap to false while restricting opt-in to shipped relays', async () => {
  const { publicWorkerConfig } = await import('../src/nostr-runtime.ts')
  const { DEFAULT_RELAYS } = await import('../src/public-relays.ts')
  assert.equal(publicWorkerConfig(DEFAULT_RELAYS).graphBootstrap, false)
  assert.equal(publicWorkerConfig(DEFAULT_RELAYS, undefined, true).graphBootstrap, true)
  assert.equal(publicWorkerConfig(['wss://custom.example'], undefined, true).graphBootstrap, false)
})
