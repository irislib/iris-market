import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {finalizeEvent, generateSecretKey, getPublicKey} from 'nostr-tools/pure';
import {SocialGraph} from 'nostr-social-graph';
import {askRelays, qualifies, rankMints, trustIn} from '../scripts/recommend-mints.ts';

const key = () => { const secret = generateSecretKey(); return {secret, pubkey: getPublicKey(secret)}; };
const sign = (who, kind, tags, content = '', created_at = 1000) => finalizeEvent({kind, tags, content, created_at}, who.secret);
const review = (who, url, stars, at) => sign(who, 38000, [['k', '38172'], ['u', url, 'cashu']], `[${stars}/5] note`, at);
const uses = (who, ...urls) => sign(who, 10019, urls.map(url => ['mint', url, 'sat']));

test('mints are ranked by people our network trusts', () => {
  const [ann, ben, cat, stranger] = [key(), key(), key(), key()], good = 'https://good.example/Bitcoin', bad = 'https://bad.example';
  const trust = pubkey => [ann, ben, cat].some(who => who.pubkey === pubkey) ? 1 : 0;
  const ranked = rankMints([review(ann, good + '/', 5), review(ben, good, 2, 900), review(ben, good, 4), uses(cat, good, 'http://plain.example', 'https://testnut.cashu.space'),
    ...Array.from({length: 20}, () => review(key(), bad, 5))], trust);
  assert.deepEqual(ranked, [{url: good, score: 3.75, stars: 4.5, reviews: 2, people: 3}]);
  const [worst] = rankMints([review(ann, bad, 1), uses(ann, bad), uses(ben, bad)], trust);
  assert.equal(worst.score, -1.25);
});

test('spellings of one mint count together, and one person counts once', () => {
  const [ann, ben] = [key(), key()], same = url => url.toLowerCase() === 'https://one.example/bitcoin' ? 'https://one.example/Bitcoin' : url;
  const [mint, ...rest] = rankMints([uses(ann, 'https://one.example/bitcoin', 'https://one.example/Bitcoin'), uses(ben, 'https://one.example/Bitcoin')], () => 1, same);
  assert.deepEqual([mint.url, mint.people, rest.length], ['https://one.example/Bitcoin', 2, 0]);
});

test('use without reviews never puts a mint on the list', () => {
  const mint = {url: 'https://a.example', score: 9, stars: 5, reviews: 5, people: 45};
  assert.equal(qualifies(mint), true);
  assert.equal(qualifies({...mint, stars: null, reviews: 0}), false);
  assert.equal(qualifies({...mint, stars: 3.9}), false);
  assert.equal(qualifies({...mint, people: 9}), false);
});

test('muted people and strangers have no say', () => {
  const [root, friend, muted, stranger] = [key(), key(), key(), key()].map(who => who.pubkey), graph = new SocialGraph(root);
  graph.handleEvent({kind: 3, pubkey: root, created_at: 1, tags: [['p', friend], ['p', muted]], content: '', id: '1', sig: ''});
  graph.handleEvent({kind: 10000, pubkey: root, created_at: 1, tags: [['p', muted]], content: '', id: '2', sig: ''});
  const trust = trustIn(graph);
  assert(trust(friend) > 0); assert.equal(trust(muted), 0); assert.equal(trust(stranger), 0);
});

test('the web app may reach every listed mint, also one that lives under a path', () => {
  const {payment, test: practice} = JSON.parse(readFileSync(new URL('../../shared/mints.json', import.meta.url)));
  for (const file of ['../scripts/vite-assets.ts', '../worker/preview.mjs']) assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /\[\.\.\.mints\.payment, mints\.test\]\.map\(mint => new URL\(mint\)\.origin\)/);
  for (const mint of [...payment, practice]) assert.equal(new URL(mint).href.replace(/\/$/, ''), mint);
});

test('a relay cannot put words in somebody else’s mouth', async () => {
  const [ann, attacker] = [key(), key()], real = review(ann, 'https://good.example', 5);
  const sent = JSON.parse(JSON.stringify([real, {...review(attacker, 'https://bad.example', 5), pubkey: ann.pubkey}, {...real, content: '[1/5] changed'}, uses(ann, 'https://unasked.example')]));
  class Relay {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 0;
    constructor() { setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 1); }
    send(text) {
      const [type, id] = JSON.parse(text);
      if (type !== 'REQ') return;
      for (const event of sent) this.onmessage?.({data: JSON.stringify(['EVENT', id, event])});
      this.onmessage?.({data: JSON.stringify(['EOSE', id])});
    }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const events = await askRelays(['wss://relay.example'], [{kinds: [38000], '#k': ['38172'], limit: 500}], 2000, Relay);
  assert.deepEqual(events.map(event => [event.id, event.content]), [[real.id, '[5/5] note']]);
});
