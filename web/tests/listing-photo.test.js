import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nhashDecode, nhashEncode, sha256, toHex} from '@hashtree/core';
import {finalizeEvent, generateSecretKey} from 'nostr-tools/pure';
import worker from '../worker/preview.mjs';
import {createLockedFiles} from '../src/locked-files.ts';
import {listingDraft} from '../src/composer.ts';
import {parseEvent} from '../src/market.ts';

const photo = size => new Uint8Array(size).fill(7).with(0, 0xff).with(1, 0xd8).with(2, 0xff);
/** Our file server, as far as reading and writing locked files goes. */
function storage() {
  const blobs = new Map(), asked = [];
  const files = createLockedFiles({upload: 'https://upload.test', media: 'https://cdn.iris.to'}, async (_, {body}) => {
    const bytes = new Uint8Array(await body.arrayBuffer()); blobs.set(toHex(await sha256(bytes)), bytes); return new Response(null, {status: 201});
  });
  const read = async url => { asked.push(url); const blob = blobs.get(url.slice('https://cdn.iris.to/'.length, -4)); return new Response(blob, {status: blob ? 200 : 404}); };
  const kept = new Map(), waiting = [];
  const env = {PREVIEW_FETCH: read, ASSETS: {fetch: async () => new Response('the app', {headers: {'content-type': 'text/plain'}})},
    PREVIEW_CACHE: {match: async key => kept.get(key.url)?.clone(), put: async (key, value) => { kept.set(key.url, value); }}};
  return {blobs, asked, put: bytes => files.put(bytes), get: (path, method = 'GET') => worker.fetch(new Request('https://market.iris.to' + path, {method}), env, {waitUntil: job => waiting.push(job)}), settle: () => Promise.all(waiting)};
}

test('a locked listing photo opens at an ordinary address for every app, and is opened once', async () => {
  const s = storage();
  for (const size of [40, 3 * 1024 * 1024]) {
    const bytes = photo(size), path = `/photo/${await s.put(bytes)}.jpg`, answer = await s.get(path);
    assert.equal(answer.status, 200); assert.deepEqual(new Uint8Array(await answer.arrayBuffer()), bytes);
    assert.equal(answer.headers.get('content-type'), 'image/jpeg'); assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(answer.headers.get('access-control-allow-origin'), '*'); assert.match(answer.headers.get('content-security-policy'), /sandbox/); assert.match(answer.headers.get('cache-control'), /immutable/);
    await s.settle(); const before = s.asked.length, again = await s.get(path, 'HEAD');
    assert.equal(again.status, 200); assert.equal(await again.text(), ''); assert.equal(s.asked.length, before, 'the cache answers the next one');
  }
  const {assets} = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.ok(assets.run_worker_first.includes('/photo/*'), 'the app’s own page never answers in its place');
});

test('only whole photos are opened, and a missing one is asked for again', async () => {
  const s = storage(), page = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');
  const closed = async path => { const answer = await s.get(path); assert.equal(answer.status, 404); assert.equal(answer.headers.get('cache-control'), 'no-store'); assert.match(answer.headers.get('content-type'), /text\/plain/); };
  await closed(`/photo/${await s.put(page)}.jpg`);
  const nhash = await s.put(photo(60)), {hash, key} = nhashDecode(nhash), other = key.slice(); other[other.length - 1] ^= 1;
  await closed(`/photo/${nhashEncode({hash, key: other})}.jpg`);
  const locked = s.blobs.get(toHex(hash)); s.blobs.delete(toHex(hash)); await closed(`/photo/${nhash}.jpg`);
  s.blobs.set(toHex(hash), locked.with(3, locked[3] ^ 1)); await closed(`/photo/${nhash}.jpg`);
  s.blobs.set(toHex(hash), locked); assert.equal((await s.get(`/photo/${nhash}.jpg`)).status, 200);
  assert.equal((await s.get(`/photo/${nhash}.jpg`, 'POST')).status, 405);
  assert.equal(await (await s.get(`/photo/${nhash}.html`)).text(), 'the app');
});

test('a listing takes a locked photo only with the address that belongs to its link', async () => {
  const bytes = photo(60), nhash = await storage().put(bytes), values = {side: 'offer', title: 'Bike', description: 'Good.', price: '20', currency: 'EUR', category: 'other', location: 'Tampere'};
  const file = {name: 'bike.jpg', size: bytes.length, isImage: true, mime: 'image/jpeg', sha256: toHex(await sha256(bytes)), nhash, url: `https://market.iris.to/photo/${nhash}.jpg`};
  const draft = listingDraft(values, {attachments: [file]}), listing = parseEvent(finalizeEvent(draft, generateSecretKey()));
  assert.equal(listing.imageUrl, file.url); assert.ok(draft.tags.some(tag => tag[0] === 'r' && tag[1] === `htree://${nhash}/bike.jpg`));
  for (const change of [{url: `https://market.iris.to/photo/${nhashEncode({hash: new Uint8Array(32), key: new Uint8Array(32)})}.jpg`}, {url: `https://market.iris.to/other/${nhash}.jpg`}, {url: `https://cdn.iris.to/${nhash}.jpg`}, {isImage: false, mime: 'application/pdf'}])
    assert.throws(() => listingDraft(values, {attachments: [{...file, ...change}]}), /attachment|photo/i, JSON.stringify(change));
});
