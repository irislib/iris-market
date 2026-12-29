import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { tradePin } from './haps.mjs'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { Relay } from 'nostr-tools/relay'
import { matchFilters, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools'
import { randomNonce, toHex } from '@tinfoilsh/verifier'
import { collect, listen, now, responses } from './nostr.mjs'
import { review, service } from './session.mjs'
import { authenticate, endorse } from './tinfoil.mjs'
import { checkHopper, workload, verifierFor } from './hardware.mjs'
import { cases } from './cases.mjs'

const alice = generateSecretKey(), bob = generateSecretKey()
const trade = { release: toHex(randomNonce()), trade_id: toHex(randomNonce()), terms_hash: toHex(randomNonce()),
  buyer: getPublicKey(alice), seller: getPublicKey(bob), agreement: 'One blue teapot' }
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const facts = {
  cryptoMaterialData: () => publicKey.export({ type: 'spki', format: 'der' }).toString('hex'),
  freshnessExpiresAt: new Date(Date.now() + 60000),
  enclaveMeasurement: { platform: 'test' }, config: {}, runtime: {}, platform: {}
}

// No production mode can load this fake hardware verifier.
async function fakeVerify(document, nonce) {
  assert.equal(document, toHex(nonce) + 'x'.repeat(91000))
  return { facts, model: 'test', expires: now() + 60, haps: { release: trade.release, minimum: 2, audits: 2 } }
}

async function setup(t, decide) {
  const root = await mkdtemp(tmpdir() + '/market-pin-')
  const pin = (...args) => tradePin(...args, root)
  const events = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const clients = new Map()
  server.on('connection', socket => {
    const subscriptions = new Map()
    clients.set(socket, subscriptions)
    socket.on('message', data => {
      const [type, arg, ...filters] = JSON.parse(data)
      if (type === 'REQ') { subscriptions.set(arg, filters); socket.send(JSON.stringify(['EOSE', arg])) }
      if (type === 'CLOSE') subscriptions.delete(arg)
      if (type !== 'EVENT') return
      assert(verifyEvent(arg))
      events.push(arg)
      socket.send(JSON.stringify(['OK', arg.id, true, '']))
      for (const [peer, subs] of clients) for (const [id, rules] of subs) {
        if (matchFilters(rules, arg)) peer.send(JSON.stringify(['EVENT', id, arg]))
      }
    })
  })
  const url = 'ws://127.0.0.1:' + server.address().port
  const bot = await Relay.connect(url)
  const client = await Relay.connect(url)
  t.after(async () => {
    await rm(root, { recursive: true })
    bot.close()
    client.close()
    server.close()
  })
  const secret = generateSecretKey(), provider = getPublicKey(secret)
  const handler = service(secret, privateKey, async nonce => nonce + 'x'.repeat(91000), cases(decide))
  const ready = Promise.withResolvers()
  listen(bot, secret, provider, handler).oneose = ready.resolve
  await ready.promise
  return {
    events, provider, discover: () => review(client, undefined, fakeVerify),
    pin: (key, agreement = trade) => review(client, provider, fakeVerify, { ...agreement, action: 'pin' }, key, pin),
    ask: (key, evidence, verify = fakeVerify) =>
      review(client, provider, verify, { ...trade, action: evidence ? 'submit' : 'status', evidence }, key, pin)
  }
}

test('two traders verify independently, send privately and retrieve one advisory over Nostr', async t => {
  const calls = []
  const { ask, events, discover, provider, pin } = await setup(t, input => { calls.push(input); return 'seller' })
  assert.equal((await discover()).provider, provider)
  await assert.rejects(ask(alice, 'never sent'), /Pin this agreement/)
  const first = await pin(alice)
  assert.equal(first.agreement, 'waiting')
  assert.equal((await ask(alice, 'never sent')).agreement, 'waiting')
  const second = await pin(bob)
  assert.equal(first.id, second.id)
  assert.equal(second.agreement, 'confirmed')
  assert.equal((await pin(bob)).agreement, 'confirmed')
  assert.equal((await ask(alice, 'private buyer')).advisory, 'waiting')
  assert.equal((await ask(bob, 'private seller')).advisory, 'seller')
  assert.equal((await ask(alice)).advisory, 'seller')
  assert.deepEqual(calls, [{ agreement: trade.agreement, buyer: 'private buyer', seller: 'private seller' }])
  const wire = JSON.stringify(events)
  for (const term of [...Object.values(trade), 'private buyer', 'private seller', 'never sent']) assert(!wire.includes(term))
})

test('different agreement digests keep both statements on the traders’ devices', async t => {
  const { ask, pin, events } = await setup(t, () => assert.fail())
  await assert.rejects(pin(alice, { ...trade, release: trade.terms_hash }), /Wrong trader, provider or release/)
  const first = await pin(alice)
  const second = await pin(bob, { ...trade, agreement: 'Different terms' })
  assert.notEqual(first.id, second.id)
  assert.equal(second.agreement, 'waiting')
  assert.equal((await ask(alice, 'never sent')).agreement, 'waiting')
  await assert.rejects(ask(bob, 'never sent'), /different agreement/)
  const wire = JSON.stringify(events)
  for (const term of [first.id, second.id, 'Different terms', 'never sent']) assert(!wire.includes(term))
})

test('no evidence or profile leaves the client on verification failure', async t => {
  const { ask, events } = await setup(t, () => assert.fail())
  await assert.rejects(ask(alice, 'private', async () => { throw Error('bad quote') }), /bad quote/)
  const wrongKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })
  await assert.rejects(ask(alice, 'private', async (document, nonce) => ({
    ...await fakeVerify(document, nonce), facts: { ...facts, cryptoMaterialData: () => wrongKey.toString('hex') }
  })), /authorize/)
  for (const haps of [undefined, { release: trade.release, minimum: 2, audits: 1 }]) {
    await assert.rejects(ask(alice, 'private', async (document, nonce) => ({
      ...await fakeVerify(document, nonce), haps
    })), /Missing Haps approval/)
  }
  assert.equal(events.filter(e => e.kind === 21091).length, 4)
  assert(events.filter(e => e.kind === 21091).every(e => JSON.parse(e.content).op === 'challenge'))
  assert(!JSON.stringify(events).includes(trade.buyer))
})

test('the attested key authorizes exactly one challenge and invite', () => {
  const signature = endorse(privateKey, 'nonce', 'invite')
  authenticate(facts, 'nonce', 'invite', signature)
  assert.throws(() => authenticate(facts, 'other', 'invite', signature))
  assert.throws(() => authenticate(facts, 'nonce', 'other', signature))
  assert.throws(() => authenticate({ ...facts, freshnessExpiresAt: new Date(0) }, 'nonce', 'invite', signature))
  assert.throws(() => authenticate({ ...facts, cryptoMaterialData: () => undefined }, 'nonce', 'invite', signature))
})

test('fragments tolerate reordering and duplication, reject tampering and misrouting', () => {
  const data = { document: 'x'.repeat(50000) }
  const parts = JSON.parse(JSON.stringify(responses(alice, 'id', data)))
  const receive = collect(trade.buyer, 'id')
  assert.throws(() => receive({ ...parts[0], content: 'bad' }))
  assert.throws(() => collect(trade.seller, 'id')(parts[0]))
  assert.throws(() => collect(trade.buyer, 'other')(parts[0]))
  assert.equal(receive(parts[2]), undefined)
  assert.equal(receive(parts[2]), undefined)
  assert.equal(receive(parts[1]), undefined)
  assert.deepEqual(receive(parts[0]), data)
})

test('different terms cannot mix, identities determine roles, reruns and model leaks are blocked', async () => {
  let runs = 0
  const handle = cases(() => { runs++; return 'seller and private text' })
  const input = { ...trade, action: 'submit', evidence: 'statement', role: 'seller' }
  await assert.rejects(handle('stranger', input))
  await handle(trade.buyer, input)
  assert.equal((await handle(trade.seller, { ...input, terms_hash: trade.trade_id })).status, 'waiting')
  assert.equal(runs, 0)
  assert.equal((await handle(trade.seller, input)).status, 'abstain')
  await handle(trade.seller, input)
  assert.equal(runs, 1)
})

test('pinned AMD and Intel SPKIs match the manufacturer keys', async () => {
  // AMD KDS vcek/v1/{Genoa,Turin}/cert_chain (ASK then ARK), Intel
  // certificates.trustedservices.intel.com/Intel_SGX_Provisioning_Certification_RootCA.pem
  for (const [name, keys] of Object.entries({
    'amd-genoa-chain': ['0324d55bcd48ba877a8fd87c0e1b4934dec8448e3807a24384a34dc6a6c9ebb8',
      '429a69c9422aa258ee4d8db5fcda9c6470ef15f8cd5a9cebd6cbc7d90b863831'],
    'amd-turin-chain': ['0000ead352025f208bf55297c4192c34cd1b878002107366d8f2065a9ae7d3a9',
      '4f125410563a2ab9a50356f9243f6fe0b6f73de98603f53f90339c70e9d7ad08'],
    'intel-sgx-root': ['a0af031289f5d5d4132f9186068a7fc13628633ba235777472e29b6b6c67a49e']
  })) {
    const [pem] = Object.values(await import('./node_modules/@tinfoilsh/verifier/dist/trust/' + name + '.js'))
    const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
    assert.deepEqual(certs.map(cert => createHash('sha256').update(
      new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex')), keys)
  }
})

if (process.env.HOPPER_VECTOR) test('NVIDIA reference signature, wrong nonce and corrupted report', async () => {
  const data = await readFile(process.env.HOPPER_VECTOR)
  assert.equal(createHash('sha256').update(data).digest('hex'),
    'd51f850c6647841c2051f621d6bf29c96f6391848c5b0b809e479c53f5e0cd8d')
  const [gpu] = JSON.parse(data)
  const nonce = Buffer.from(gpu.nonce, 'hex')
  checkHopper(gpu, nonce)
  assert.throws(() => checkHopper({ ...gpu, nonce: '0'.repeat(64) }, Buffer.alloc(32)))
  const bytes = Buffer.from(gpu.evidence, 'base64')
  bytes[80] ^= 1
  assert.throws(() => checkHopper({ ...gpu, evidence: bytes.toString('base64') }, nonce), /signature/)
})

test('only a locally pinned GPU policy can reach the real hardware verifier', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(tmpdir() + '/market-tee-')
  t.after(() => rm(dir, { recursive: true }))
  const zero = '0'.repeat(96)
  const measurement = '1'.repeat(96)
  const pins = { cpu: 'sev-snp', measurement, expires: now() + 300 }
  async function save(name, value) {
    const bytes = JSON.stringify(value)
    await writeFile(dir + '/' + name + '.json', bytes)
    pins[name] = createHash('sha256').update(bytes).digest('hex')
  }
  await save('runtime', { version: 'v0.1.0+gpu', igvm: { format_version: 1,
    snp_launch: { measurement }, tdx_launch: { mrtd: measurement, rtmr0: zero, rtmr1: zero, rtmr2: zero, rtmr3: zero } } })
  await save('platform', { format: 'https://tinfoil.sh/predicate/platform-endorsements/v2', policies: {}, machines: {} })
  const config = JSON.parse(await readFile(new URL('config.example.json', import.meta.url)))
  config['cvm-version'] = '0.1.0+gpu@sha256:' + pins.runtime
  config.models[0].repo = 'example/model@' + '1'.repeat(40)
  config.models[0].mpk = trade.terms_hash + '_123_test'
  for (const c of config.containers) c.image = c.name + '@sha256:' + trade.trade_id
  await save('config', config)
  await writeFile(dir + '/policy.json', JSON.stringify(pins))
  const { verify } = await verifierFor(dir)
  await assert.rejects(verify(Buffer.from('{}').toString('base64'), randomNonce()), /envelope/)
  await writeFile(dir + '/policy.json', JSON.stringify({ ...pins, measurement: 'f'.repeat(96) }))
  await assert.rejects(verifierFor(dir), /independently reproduced/)
  await writeFile(dir + '/policy.json', JSON.stringify({ ...pins, expires: now() - 1 }))
  await assert.rejects(verifierFor(dir), /expired/)
  await writeFile(dir + '/policy.json', JSON.stringify(pins))
  assert.throws(() => workload({ ...config, gpus: 0 }))
  assert.throws(() => workload({ ...config, shim: { ...config.shim, 'dummy-attestation': true } }))
  config.networks.internal.egress = 'open'
  assert.throws(() => workload(config))
  await save('config', config)
  await assert.rejects(verifierFor(dir), /changed/)
  await rm(dir + '/runtime.json')
  await assert.rejects(verifierFor(dir), /ENOENT/)
})

test('model failure is terminal for this case and cannot become a verdict', async () => {
  const handle = cases(() => { throw Error('provider error') })
  const input = { ...trade, action: 'submit', evidence: 'statement' }
  await handle(trade.seller, input)
  assert.deepEqual(await handle(trade.buyer, input),
    { id: (await handle(trade.seller, { ...trade, action: 'status' })).id, status: 'unavailable' })
})

test('a trade cannot switch releases, terms, provider or lower its audit threshold', async t => {
  const root = await mkdtemp(tmpdir() + '/market-pin-')
  t.after(() => rm(root, { recursive: true }))
  const provider = getPublicKey(generateSecretKey())
  const approval = { release: trade.release, minimum: 2 }
  const pin = (input, service, audit) => tradePin({ ...trade, action: 'pin', ...input },
    trade.buyer, service ?? provider, audit ?? approval, root)
  assert.equal((await pin()).id, (await pin()).id)
  await assert.rejects(pin({ release: trade.trade_id }, provider, { ...approval, release: trade.trade_id }))
  await assert.rejects(pin({ agreement: 'Other terms' }))
  await assert.rejects(pin({}, trade.seller))
  await assert.rejects(pin({}, provider, { ...approval, minimum: 1 }))
})
