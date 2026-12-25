import test from 'node:test';
import assert from 'node:assert/strict';
import shared from '../../shared/private-files.json' with {type: 'json'};
import {verifyEvent} from 'nostr-tools';
import {HashTree, MemoryStore, nhashDecode, nhashEncode, sha256, toHex} from '@hashtree/core';
import {createPrivatePhotos, filesInWords, splitFiles, MAX_PRIVATE_BYTES} from '../src/private-photos.ts';
import {photoType} from '../src/locked-files.ts';

const jpeg = size => { const bytes = new Uint8Array(size); for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, Math.min(size, at + 65536))); bytes.set([0xff, 0xd8, 0xff, 0xe0]); return bytes; };
function fixture({refuse = false, damage = false} = {}) {
  const blobs = new Map(), approvals = [], server = {upload: 'https://up.example', media: 'https://read.example'}; let reads = 0, state = {refuse, damage};
  const fetchImpl = async (url, options = {}) => {
    assert.equal(options.credentials, 'omit'); assert.equal(options.referrerPolicy, 'no-referrer');
    if (options.method === 'PUT') {
      assert.equal(url, server.upload + '/upload'); assert.equal(options.redirect, 'error'); assert.equal(options.headers['Content-Type'], 'application/octet-stream');
      const event = JSON.parse(atob(options.headers.Authorization.slice(6))); assert.ok(verifyEvent(event)); approvals.push(event);
      if (state.refuse) return new Response('no', {status: 403});
      const data = new Uint8Array(await options.body.arrayBuffer()), hash = toHex(await sha256(data));
      assert.equal(event.tags.find(tag => tag[0] === 'x')[1], hash); blobs.set(hash, data); return new Response('{}', {status: 201});
    }
    reads++; const data = blobs.get(new URL(url).pathname.slice(1).split('.')[0]);
    return data ? new Response(state.damage ? data.map(value => value ^ 1) : data) : new Response('gone', {status: 404});
  };
  const photos = () => createPrivatePhotos({server, fetchImpl, prepare: async file => ({blob: new Blob([await file.arrayBuffer()], {type: file.type})})});
  return {photos, blobs, approvals, state, reads: () => reads};
}
const contains = (data, part) => Buffer.from(data).includes(Buffer.from(part));

test('a private photo leaves this device locked, under a key that says nothing about its sender', async () => {
  const f = fixture(), mine = f.photos(), bytes = jpeg(90_000);
  const first = await mine.send(new File([bytes], 'Anna at home.jpg', {type: 'image/jpeg'})), second = await mine.send(new File([jpeg(500)], 'x.png', {type: 'image/png'}), {number: 2});
  assert.match(first, /^nhash1[a-z0-9]+\/photo\.jpg$/, 'the name of the person’s own file stays on their device'); assert.match(second, /\/photo-2\.png$/);
  assert.equal(new Set(f.approvals.map(event => event.pubkey)).size, f.approvals.length, 'two photos cannot be connected');
  for (const data of f.blobs.values()) assert.equal(contains(data, bytes.slice(200, 264)), false, 'the server gets no readable part of it');
  const other = f.photos(), {files: [file]} = splitFiles(first);
  assert.deepEqual(await other.open(file.nhash), bytes); await other.open(file.nhash); assert.equal(f.reads(), 1, 'an opened photo is not fetched again');
  assert.deepEqual(await mine.open(file.nhash), bytes); assert.equal(f.reads(), 1, 'one’s own photo needs no fetching');
});

test('a photo of several blocks opens whole, also when Iris Chat sent it', async () => {
  const f = fixture(), bytes = jpeg(5 * 1024 * 1024), {files: [file]} = splitFiles(await f.photos().send(new File([bytes], 'big.jpg', {type: 'image/jpeg'})));
  assert.ok(f.blobs.size > 2); assert.deepEqual(await f.photos().open(file.nhash), bytes);
  // The same steps as Iris Chat's own upload: a tree of locked blocks and a link with its key.
  const store = new MemoryStore(), tree = new HashTree({store, chunkSize: 65_536}), {cid} = await tree.putFile(bytes.slice(0, 200_000));
  const other = fixture(); const keep = store.get.bind(store);
  const reader = createPrivatePhotos({server: {upload: 'https://a.example', media: 'https://a.example'}, fetchImpl: async url => { const data = await keep(Uint8Array.from(Buffer.from(new URL(url).pathname.slice(1, 65), 'hex'))); return data ? new Response(data) : new Response('', {status: 404}); }});
  assert.deepEqual(await reader.open(nhashEncode(cid)), bytes.slice(0, 200_000)); assert.ok(other);
});

test('a refused, missing or damaged photo says so and can be tried again', async () => {
  const f = fixture({refuse: true}), file = new File([jpeg(3000)], 'a.jpg', {type: 'image/jpeg'}), mine = f.photos();
  await assert.rejects(mine.send(file), /still here/); f.state.refuse = false; const {files: [link]} = splitFiles(await mine.send(file)), other = f.photos();
  f.state.damage = true; await assert.rejects(other.open(link.nhash)); f.state.damage = false; assert.equal((await other.open(link.nhash)).length, 3000);
  const kept = new Map(f.blobs); f.blobs.clear(); const late = f.photos(); await assert.rejects(late.open(link.nhash)); for (const [hash, data] of kept) f.blobs.set(hash, data); assert.equal((await late.open(link.nhash)).length, 3000);
  await assert.rejects(mine.send(new File(['<svg/>'], 'a.svg', {type: 'image/svg+xml'})), /JPEG/); await assert.rejects(mine.send(new File([new Uint8Array(MAX_PRIVATE_BYTES + 1)], 'a.jpg', {type: 'image/jpeg'})), /too large/);
});

test('a message is split into its words and its photos', async () => {
  const f = fixture(), link = await f.photos().send(new File([jpeg(400)], 'a.jpg', {type: 'image/jpeg'})), nhash = link.split('/')[0];
  assert.deepEqual(splitFiles(`The lid is broken\n${link}`), {text: 'The lid is broken', files: [{nhash, name: 'photo.jpg', image: true}]});
  assert.deepEqual(splitFiles(`htree://${nhash}/My%20bill.pdf`).files, [{nhash, name: 'My bill.pdf', image: false}]);
  assert.equal(splitFiles(`${nhash}/safe%E2%80%AEgpj.exe`).files[0].name, 'safegpj.exe', 'no hidden mark may turn a name around'); assert.equal(splitFiles(`${nhash}/safe%E2%80%AEgpj.exe`).files[0].image, false);
  assert.equal(filesInWords(link), 'Photo'); assert.equal(filesInWords(`${link}\n${link}`), '2 photos'); assert.equal(filesInWords(`Look\n${link}`), 'Look'); assert.equal(filesInWords(`${nhash}/a.pdf`), 'File'); assert.equal(filesInWords('Hello'), 'Hello');
  const open = nhashEncode({hash: nhashDecode(nhash).hash});
  for (const plain of ['Hello', 'nhash1abc/photo.jpg', `${open}/photo.jpg`]) assert.deepEqual(splitFiles(plain), {text: plain, files: []}, 'only a locked file is a private photo');
});

test('the bytes decide what is shown as a photo, not the name', () => {
  assert.equal(photoType(jpeg(20)), 'image/jpeg'); assert.equal(photoType(new TextEncoder().encode('GIF89a')), 'image/gif'); assert.equal(photoType(new TextEncoder().encode('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(photoType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  for (const bad of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<!doctype html>', '']) assert.equal(photoType(new TextEncoder().encode(bad)), undefined);
});

test('the phones read the same messages and open the same files', async () => {
  for (const {message, text, files, line} of shared.messages) {
    const found = splitFiles(message);
    assert.equal(found.text, text, message); assert.deepEqual(found.files.map(file => `${file.name} ${file.image}`), files, message); assert.equal(filesInWords(message), line);
  }
  for (const {link, blocks} of shared.files) {
    const reader = createPrivatePhotos({server: {upload: 'https://a.example', media: 'https://a.example'}, fetchImpl: async url => new Response(Buffer.from(blocks[new URL(url).pathname.slice(1, 65)], 'base64'))});
    assert.equal(new TextDecoder().decode(await reader.open(splitFiles(link).files[0].nhash)), shared.text);
  }
});
