// One person signed in on a phone (the native core) and in a browser (the web client).
// Synthetic keys and data only, through a localhost message server. No payment.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createMessaging} from '../../../web/src/messaging/client.ts';
import {createVault} from '../../../web/src/messaging/vault.ts';
const require = createRequire(new URL('../../../web/package.json', import.meta.url));
const {WebSocketServer} = require('ws');
const {generateSecretKey, matchFilters, verifyEvent} = require('nostr-tools');

const events = new Map(), subscriptions = new Map();
const server = new WebSocketServer({host:'127.0.0.1', port:0});
server.on('connection', socket => {
  subscriptions.set(socket, new Map());
  socket.on('close', () => subscriptions.delete(socket));
  socket.on('message', raw => {
    const [type, id, ...filters] = JSON.parse(raw.toString());
    if (type === 'CLOSE') subscriptions.get(socket).delete(id);
    if (type === 'REQ') {
      subscriptions.get(socket).set(id, filters);
      for (const event of events.values()) if (matchFilters(filters, event)) socket.send(JSON.stringify(['EVENT', id, event]));
      socket.send(JSON.stringify(['EOSE', id]));
    }
    if (type === 'EVENT' && verifyEvent(id)) {
      const known = events.has(id.id);
      events.set(id.id, id); socket.send(JSON.stringify(['OK', id.id, true, '']));
      if (!known) for (const [target, subs] of subscriptions) for (const [sub, filter] of subs)
        if (matchFilters(filter, id)) target.send(JSON.stringify(['EVENT', sub, id]));
    }
  });
});
await new Promise(resolve => server.once('listening', resolve));
const relay = `ws://127.0.0.1:${server.address().port}`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, predicate, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const found = await predicate();
    if (found) return found;
    if (Date.now() > end) throw Error('Timed out: ' + what);
    await pause(100);
  }
}
function browser() {
  let row;
  return createMessaging({getRelays:() => [relay], vault:createVault({backend:{read:async () => structuredClone(row), write:async (value, expected) => {
    assert.equal(row?.version ?? 0, expected); row = structuredClone(value);
  }}})});
}
const open = [];
async function signIn(key) {
  const client = browser(); open.push(client);
  await client.loginWithKey({key});
  await until('sign-in', () => client.state().canSend);
  return client;
}
/** The native core of the same person, as a phone runs it after "I already have a profile". */
async function phone(key) {
  const child = spawn('cargo', ['test', ...(process.env.MARKET_CARGO_CONFIG ? ['--config', process.env.MARKET_CARGO_CONFIG] : ['--locked']), '-q', '-p', 'iris-market-core', '--features', 'cashu-wallet',
    '--test', 'integration', 'js_interop::a_native_device_shares_a_profile_with_a_browser', '--', '--ignored', '--exact', '--nocapture'], {
    cwd:fileURLToPath(new URL('../../../', import.meta.url)), stdio:['pipe', 'pipe', 'inherit'],
    env:{...process.env, MARKET_NATIVE_RELAY:relay, MARKET_SYNTHETIC_OWNER:Buffer.from(key).toString('hex')}});
  const answers = [];
  createInterface({input:child.stdout}).on('line', line => { if (line.startsWith('@')) answers.shift()?.resolve(JSON.parse(line.slice(1))); });
  const gone = new Promise(resolve => child.once('exit', code => { for (const {reject} of answers.splice(0)) reject(Error('The native device stopped')); resolve(code); }));
  const tell = action => new Promise((resolve, reject) => {
    answers.push({resolve, reject});
    child.stdin.write((typeof action === 'string' ? action : JSON.stringify(action)) + '\n');
  });
  const native = {
    state:() => tell('state'),
    async do(action) { const answer = await tell(action); assert.equal(answer.error, null, JSON.stringify(action)); return answer; },
    async destroy() { child.stdin.end(); assert.equal(await gone, 0); },
  };
  open.push(native);
  await native.state();
  return native;
}
const webTexts = (client, peer) => (client.state().conversations.find(c => c.pubkey === peer)?.messages ?? []).map(m => m.text).sort();
const nativeTexts = (state, peer) => (state.conversations.find(c => c.id === peer)?.messages ?? []).map(m => m.text).sort();
const unread = (state, peer) => state.conversations.find(c => c.id === peer).messages.filter(m => m.unread).length;
const listing = (author, d) => ({id:`${author}:${d}`, author, title:'Reading lamp', price:'20', currency:'EUR', side:'offer', status:'active', createdAt:1, location:'',
  category:'home', image:'', imageUrl:'https://example.com/lamp.jpg'});
/** The parts of an order that both programs show. */
const plain = ({id, status, note, buyer, seller, items, createdAt, updatedAt}) => ({id, status, note, buyer, seller, items, createdAt, updatedAt});

async function browserFirst() {
  const beaKey = generateSecretKey(), laptop = await signIn(beaKey), shop = await signIn(generateSecretKey());
  const bea = laptop.state().ownerPubkey, sam = shop.state().ownerPubkey;
  await laptop.send(sam, 'Is it still there? 🙂');
  const old = await laptop.requestOrder(listing(sam, 'lamp'), {note:'Ring the bell, ääkköset', fulfillment:'merchant-delivery', deliverTo:{label:'Home', address:'Testikatu 1', coordinates:[24.94, 60.17]}});
  await until('order', () => shop.state().orders.length === 1);
  await shop.updateOrder(old.id, {status:'accepted'});
  await shop.send(bea, 'Yes, come by');
  await until('answer', () => laptop.state().orders[0]?.status === 'accepted' && webTexts(laptop, sam).includes('Yes, come by'));
  await pause(2_100);

  const mobile = await phone(beaKey);
  const [device] = await until('the question in the browser', () => laptop.state().deviceHistory?.asking[0] && laptop.state().deviceHistory.asking);
  await until('the phone waits', async () => (await mobile.state()).history?.waiting);
  assert.deepEqual((await mobile.state()).orders, [], 'nobody has said yes');
  assert.deepEqual(nativeTexts(await mobile.state(), sam), []);
  await laptop.shareHistory(device, true);
  const moved = await until('history on the phone', async () => { const s = await mobile.state(); return s.orders.length === 1 && nativeTexts(s, sam).length === webTexts(laptop, sam).length && s; });
  assert.deepEqual(plain(moved.orders[0]), plain(laptop.state().orders[0]));
  assert.deepEqual(moved.orders[0].deliverTo, laptop.state().orders[0].deliverTo);
  assert.deepEqual(nativeTexts(moved, sam), webTexts(laptop, sam));
  assert.equal(unread(moved, sam), 0, 'history is not news');

  // Both hear the shop from now on, and what one of them writes shows on the other.
  await shop.send(bea, 'It is packed');
  await until('live on both', async () => webTexts(laptop, sam).includes('It is packed') && nativeTexts(await mobile.state(), sam).includes('It is packed'));
  assert.equal(unread(await mobile.state(), sam), 1);
  await mobile.do({type:'send_message', peer_id:sam, text:'Thank you from the phone'});
  await until('the browser shows what the phone wrote', () => webTexts(laptop, sam).includes('Thank you from the phone'));
  await laptop.send(sam, 'And from the laptop');
  await until('the phone shows what the browser wrote', async () => nativeTexts(await mobile.state(), sam).includes('And from the laptop'));
  assert.deepEqual(nativeTexts(await mobile.state(), sam), webTexts(laptop, sam));
  await shop.updateOrder(old.id, {status:'in-transit'});
  await until('both follow the order', async () => laptop.state().orders[0].status === 'in-transit' && (await mobile.state()).orders[0].status === 'in-transit');
}

async function phoneFirst() {
  const beaKey = generateSecretKey(), shop = await signIn(generateSecretKey()), sam = shop.state().ownerPubkey;
  const mobile = await phone(beaKey);
  await shop.publishEvent({kind:30402, created_at:Math.floor(Date.now() / 1000), tags:[['d', 'lamp'], ['title', 'Reading lamp'], ['price', '20', 'EUR'], ['location', 'Synthetic test']], content:'Private localhost integration fixture.'});
  await mobile.do({type:'load_profile', author:sam});
  await until('the order', async () => !(await tellQuietly(mobile, {type:'request_order', listing_id:`${sam}:lamp`, quantity:2, note:'From the phone'})).error);
  await until('order at the shop', () => shop.state().orders.length === 1);
  const id = shop.state().orders[0].id, bea = shop.state().orders[0].buyer;
  await shop.updateOrder(id, {status:'accepted'});
  await shop.send(bea, 'Coming right up');
  await until('answer', async () => (await mobile.state()).orders[0]?.status === 'accepted' && nativeTexts(await mobile.state(), sam).includes('Coming right up'));
  await pause(2_100);

  const laptop = await signIn(beaKey), device = laptop.state().devicePubkey;
  await until('the question on the phone', async () => (await mobile.state()).history?.asking.includes(device));
  await until('the browser waits', () => laptop.state().deviceHistory?.waiting);
  assert.deepEqual(laptop.state().orders, []);
  await mobile.do({type:'share_history', device, share:true});
  await until('history in the browser', async () => laptop.state().orders.length === 1 && webTexts(laptop, sam).length === nativeTexts(await mobile.state(), sam).length);
  assert.deepEqual(plain(laptop.state().orders[0]), plain((await mobile.state()).orders[0]));
  assert.deepEqual(webTexts(laptop, sam), nativeTexts(await mobile.state(), sam));
  // The browser moves the order on, and both settle on the same one.
  await laptop.updateOrder(id, {status:'cancelled'});
  await until('cancelled on the phone', async () => (await mobile.state()).orders[0].status === 'cancelled');
  await until('cancelled at the shop', () => shop.state().orders[0].status === 'cancelled');
}
const tellQuietly = async (mobile, action) => { try { return await mobile.do(action); } catch (error) { return {error}; } };

try {
  await browserFirst();
  console.log('PASS: a phone gets a browser\'s earlier orders and chats after a yes, and both stay level');
  await phoneFirst();
  console.log('PASS: a browser gets a phone\'s earlier orders and chats after a yes, and both stay level');
  const secret = JSON.stringify([...events.values()].filter(e => [1059, 1060].includes(e.kind)));
  for (const word of ['Ring the bell', 'Testikatu', 'historyOpen', 'It is packed']) assert(!secret.includes(word));
  assert([...events.values()].filter(e => e.kind === 1060).every(e => e.tags.every(tag => tag[0] !== 'p')));
} finally {
  await Promise.allSettled(open.map(device => device.destroy()));
  for (const socket of server.clients) socket.terminate();
  await new Promise(resolve => server.close(resolve));
}
