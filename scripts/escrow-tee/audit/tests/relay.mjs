import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, copyFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { matchFilters } from 'nostr-tools'
import { Relay } from 'nostr-tools/relay'
import { approval } from '../../haps.mjs'

const fixtures = process.argv[2]
const data = JSON.parse(await readFile(join(fixtures, 'events.json')))
const home = await mkdtemp(join(fixtures, 'haps-'))
await copyFile(join(fixtures, 'config.json'), join(home, 'config.json'))
const { release, follows, mute, alice, bob, pins } = data
const graph = events => writeFile(join(home, 'social.json'), JSON.stringify(events))
async function check(events, minimum = 2, workload = pins, local = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  server.on('connection', socket => socket.on('message', raw => {
    const [type, id, ...filters] = JSON.parse(raw)
    if (type === 'CLOSE') return
    assert.equal(type, 'REQ')
    assert.equal(matchFilters(filters, release), !local)
    for (const event of local ? events : [release, ...events]) {
      assert(matchFilters(filters, event))
      socket.send(JSON.stringify(['EVENT', id, event]))
    }
    socket.send(JSON.stringify(['EOSE', id]))
  }))
  const relay = await Relay.connect('ws://127.0.0.1:' + server.address().port)
  try {
    return await approval(relay, home, { ...workload, haps: { release: release.id, minimum_audits: minimum } })
  } finally {
    relay.close()
    server.close()
  }
}
await graph([follows])
for (const events of [[], [alice, alice], [alice, data.publisher], [alice, data.outsider],
  [alice, data.vouch], [alice, data.unmatched], [alice, data.other_recipe]]) {
  // Isolate independent cases while testing the on-disk cache below.
  const fresh = await mkdtemp(join(home, 'independent-'))
  for (const file of ['config.json', 'social.json']) await copyFile(join(home, file), join(fresh, file))
  process.env.HAPS_HOME = fresh
  await assert.rejects(check(events), /Haps denied/)
}
await assert.rejects(check([alice, data.auditor_warning], 1), /Haps denied/)
process.env.HAPS_HOME = home
const good = await check([alice, bob])
assert.equal(good.release, release.id)
assert.equal(good.audits, 2)
await assert.rejects(check([]), /Haps denied/)
await assert.rejects(check([alice], 0), /Invalid Haps policy/)
await writeFile(join(home, 'release.json'), JSON.stringify(release))
assert.equal((await check([alice, bob], 2, pins, true)).audits, 2)
await writeFile(join(home, 'release.json'), JSON.stringify({ ...release, content: 'substituted' }))
await assert.rejects(check([alice, bob], 2, pins, true), /invalid Haps release/)
await unlink(join(home, 'release.json'))
await assert.rejects(check([alice, bob], 2, { ...pins, measurement: '5'.repeat(96) }), /Haps denied/)
await graph([follows, mute])
await assert.rejects(check([alice, bob]), /Haps denied/)
await graph([follows])
await assert.rejects(check([data.withdrawal, alice, bob]), /Haps denied/)
await assert.rejects(check([alice, bob]), /Haps denied/)
await graph([data.reviewers_only])
assert.equal((await check([alice], 1)).audits, 1)
await assert.rejects(check([data.warning, alice], 1), /Haps denied/)
await assert.rejects(check([alice], 1), /Haps denied/)
