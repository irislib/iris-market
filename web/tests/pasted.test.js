import assert from 'node:assert/strict';
import test from 'node:test';
import {nip19, generateSecretKey, getPublicKey} from 'nostr-tools';
import {isInvitation, isKey, isSignerLink, onWholePaste} from '../src/pasted.ts';

const secret = generateSecretKey(), key = nip19.nsecEncode(secret), pubkey = getPublicKey(secret), npub = nip19.npubEncode(pubkey);

test('only whole keys, signer links and invitations count as pasted', () => {
  assert.equal(isKey(key), true);
  for (const text of [key.slice(0, -1), key.slice(0, -1) + (key.endsWith('q') ? 'p' : 'q'), npub, '', 'nsec1']) assert.equal(isKey(text), false, text);
  assert.equal(isSignerLink(`bunker://${pubkey}?relay=wss://relay.example&secret=x`), true);
  for (const text of [`bunker://${pubkey}`, `bunker://${pubkey.slice(1)}?relay=wss://relay.example`, `bunker://${pubkey}?secret=x`]) assert.equal(isSignerLink(text), false, text);
  for (const text of ['https://market.iris.to/invite#abc', npub, nip19.nprofileEncode({pubkey, relays: []})]) assert.equal(isInvitation(text), true, text);
  // A key pasted into the wrong field is never sent off as an invitation.
  for (const text of ['Bea', npub.slice(0, -2), key, 'https://two words']) assert.equal(isInvitation(text), false, text);
});

test('a whole paste goes on alone, and half of one stays in the field', () => {
  const went = [], paste = text => { let stopped = false; onWholePaste(isKey, value => went.push(value))({clipboardData: {getData: () => text}, preventDefault: () => { stopped = true; }}); return stopped; };
  assert.equal(paste(`  ${key}\n`), true); assert.deepEqual(went, [key]);
  assert.equal(paste(key.slice(0, 30)), false); assert.equal(paste(''), false); assert.equal(went.length, 1);
});
