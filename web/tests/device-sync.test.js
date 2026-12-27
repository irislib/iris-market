import test from 'node:test';
import assert from 'node:assert/strict';
import {generateSecretKey,matchFilters} from 'nostr-tools';
import {verifyCleanEvent,warmupEventVerifier} from '../src/verified-event.ts';
import {createMessaging} from '../src/messaging/client.ts';
import {createVault} from '../src/messaging/vault.ts';
import {conversationNotifications,orderNotifications} from '../src/notifications.ts';
import {createDeviceHistory} from '../src/messaging/device-sync.ts';
import {createChatCopies} from '../src/messaging/chat-copies.ts';
import {mergeOrderCopy,orderKey,readOrderCopy,shareOrder} from '../src/order-copies.ts';
await warmupEventVerifier();

function memory() {
  let row;
  return {read:async () => structuredClone(row), write:async (next, expected) => {
    if ((row?.version ?? 0) !== expected) throw Error('conflict');
    row = structuredClone(next);
  }};
}
/** A message server that also hands out what it stored earlier. */
function relay() {
  const events = new Map(), subscriptions = new Set(), frames = [];
  const factory = () => {
    const own = new Set();
    let closed = false;
    return {
      subscribe(filters, {onEvent}) {
        const sub = {filters, onEvent};
        subscriptions.add(sub); own.add(sub);
        queueMicrotask(() => { if (!closed) for (const event of events.values()) if (matchFilters(filters, event)) onEvent(structuredClone(event)); });
        return {close() { subscriptions.delete(sub); own.delete(sub); }};
      },
      async query(filters) { return {events:[...events.values()].filter(event => matchFilters(filters, event)), complete:true, sources:[]}; },
      async publish(event) {
        assert(verifyCleanEvent(event)); frames.push(event); events.set(event.id, structuredClone(event));
        for (const sub of subscriptions) if (matchFilters(sub.filters, event)) queueMicrotask(() => sub.onEvent(structuredClone(event)));
        return {remoteAccepted:true};
      },
      close() { closed = true; for (const sub of own) subscriptions.delete(sub); own.clear(); },
    };
  };
  return {frames, factory};
}
const realNow = Date.now;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, predicate, timeout = 15_000) {
  const end = realNow() + timeout;
  while (!predicate()) { if (realNow() > end) throw Error('Timed out: ' + what); await pause(5); }
}
const chatWith = (client, peer) => client.state().conversations.find(c => c.pubkey === peer)?.messages ?? [];
const texts = (client, peer) => chatWith(client, peer).map(m => m.text);

test('earlier orders, payment steps and chats reach a new device only after a yes, and never as news', async t => {
  const bus = relay(), open = [];
  let skewMs = 0; Date.now = () => realNow() + skewMs;
  t.after(async () => { Date.now = realNow; for (const client of open) await client.destroy(); });
  const device = async key => {
    const client = createMessaging({vault:createVault({backend:memory()}), getRelays:() => ['wss://fixture.invalid'], transportFactory:bus.factory});
    open.push(client);
    await client.loginWithKey({key});
    await until('sign-in', () => client.state().canSend);
    return client;
  };
  const beaKey = generateSecretKey(), phone = await device(beaKey), shop = await device(generateSecretKey());
  const bea = phone.state().ownerPubkey, sam = shop.state().ownerPubkey;
  const listing = {id:`${sam}:lamp`, author:sam, title:'Reading lamp', price:'20', currency:'EUR', side:'offer', status:'active', createdAt:1, location:''};
  await phone.send(sam, 'Is it still there?');
  const old = await phone.requestOrder(listing, {note:'Ring the bell'});
  await until('order', () => shop.state().orders.length === 1);
  await shop.updateOrder(old.id, {status:'accepted'});
  await shop.send(bea, 'Yes, come by');
  await until('accepted', () => phone.state().orders[0]?.status === 'accepted' && texts(phone, sam).includes('Yes, come by'));
  assert.equal(phone.state().deviceHistory, undefined, 'one device: nothing to decide');

  skewMs += 5_000;
  const laptop = await device(beaKey), laptopKey = laptop.state().devicePubkey;
  await until('the question', () => phone.state().deviceHistory?.asking[0] === laptopKey);
  await until('waiting', () => laptop.state().deviceHistory?.waiting);
  await pause(150);
  assert.deepEqual(laptop.state().orders, [], 'nobody has said yes');
  assert.deepEqual(texts(laptop, sam), []);
  assert.deepEqual(laptop.state().deviceHistory.asking, [], 'it has nothing the phone lacks');

  await phone.shareHistory(laptopKey, false);
  assert.deepEqual(phone.state().deviceHistory.declined, [laptopKey]);
  await pause(60);
  assert.deepEqual(laptop.state().orders, []);

  await phone.shareHistory(laptopKey, true);
  await until('history', () => laptop.state().orders.length === 1 && texts(laptop, sam).length === texts(phone, sam).length);
  assert.deepEqual(texts(laptop, sam), texts(phone, sam));
  const moved = laptop.state().orders[0];
  assert.equal(moved.status, 'accepted');
  assert.equal(moved.note, 'Ring the bell');
  await until('done', () => !laptop.state().deviceHistory.waiting && !laptop.state().deviceHistory.receiving);
  assert.deepEqual(phone.state().deviceHistory, {asking:[], declined:[], waiting:false, receiving:false});
  assert(chatWith(laptop, sam).every(m => m.mine || m.read));
  const {conversations, orders} = laptop.state();
  for (const {items} of [...conversationNotifications(conversations), ...orderNotifications(conversations, orders)])
    assert(items.every(item => item.mine), 'history is not news');
  await assert.rejects(phone.shareHistory('f'.repeat(64), true));

  // From now on both are level without anybody asking.
  await shop.send(bea, 'It is packed');
  await until('live', () => [phone, laptop].every(c => texts(c, sam).includes('It is packed')));
  assert(!chatWith(laptop, sam).find(m => m.text === 'It is packed').read);
  await shop.updateOrder(old.id, {status:'in-transit'});
  await until('both see it', () => [phone, laptop].every(c => c.state().orders[0].status === 'in-transit'));
  // Nothing public says who asked whom.
  const secret = JSON.stringify(bus.frames);
  for (const word of ['Reading lamp', 'Ring the bell', 'It is packed', 'historyOpen']) assert(!secret.includes(word));
  assert(bus.frames.filter(e => e.kind === 1060).every(e => e.tags.every(tag => tag[0] !== 'p')));
});

const hex = n => n.toString(16).padStart(2, '0').repeat(32);
const [ME, OTHER, MY_PHONE, MY_LAPTOP, THEIR_PHONE] = [1, 2, 3, 4, 5].map(hex);
const order = (changes = {}) => ({id:`${ME}:00000000-0000-4000-8000-000000000001`, buyer:ME, seller:OTHER, items:[{id:'lamp', title:'Lamp', price:'20', currency:'EUR', quantity:1}],
  note:'', status:'requested', createdAt:100, updatedAt:100, shipment:{stops:[]}, ...changes});
const record = (changes, clocks) => ({order:order(changes), clocks, archived:false});

test('a yes reaches the other device whatever crosses its path', async () => {
  const sent = [], scopes = ['notes'];
  let slow;
  const history = createDeviceHistory({
    vault:{get:async () => undefined, put:async () => {}}, check() {}, changed() {}, now:() => 1_000,
    sources:{notes:{list:() => [{key:'old', at:10, value:() => ({})}], read:() => undefined, take:async () => 0}},
    deliver:async (_device, content) => { await slow; sent.push(JSON.parse(content)); return true; },
  });
  const hello = (since, writtenAt, ask) => history.receive('b', JSON.stringify({type:'hello', v:1, since, scopes, ...(ask && {ask})}), writtenAt);
  const said = () => sent.splice(0).filter(packet => packet.type === 'hello').map(packet => packet.since);
  await history.follow(['b'], 1);
  await history.tick(); assert.deepEqual(said(), [1_000]);
  await hello(1_000, 1_000_000);
  assert.deepEqual(history.view().asking, ['b']);
  // The other one's answer to an earlier greeting arrives in the same moment as the yes.
  await history.answer('b', true); await hello(1_000, 1_000_001);
  await history.tick(); assert.deepEqual(said(), [0]);
  // The person changes their mind while a greeting is on its way.
  await history.answer('b', true);
  let go; slow = new Promise(resolve => { go = resolve; });
  const greeting = history.tick();
  await pause(1); await history.answer('b', false); go(); await greeting;
  assert.deepEqual(said(), [0]);
  await history.tick(); assert.deepEqual(said(), [1_000]);
  // A greeting that was overtaken says nothing any more.
  await history.answer('b', true); await hello(0, 1_000_100); sent.length = 0;
  await hello(500, 1_000_050); assert.deepEqual(sent, []);
  // What is here came from elsewhere, so a device on the first list is no newcomer.
  await history.follow(['b', 'c'], 2, true);
  await history.receive('c', JSON.stringify({type:'hello', v:1, since:0, scopes}), 1_000_200);
  assert(!history.view()?.asking.includes('c'));
});

test('two devices that both moved an order on end up with the same one', () => {
  const a = record({status:'accepted', updatedAt:200}, {[`${ME}:${MY_PHONE}`]:1, [`${OTHER}:${THEIR_PHONE}`]:1});
  const b = record({status:'cancelled', updatedAt:200}, {[`${ME}:${MY_PHONE}`]:1, [`${ME}:${MY_LAPTOP}`]:1});
  b.cancelledBy = ME; b.terminalAt = 200;
  a.order.tookBack = {buyer:['a']}; b.order.tookBack = {buyer:['b', 'a'], seller:['c']};
  const one = mergeOrderCopy(a, structuredClone(b)), two = mergeOrderCopy(b, structuredClone(a));
  assert.deepEqual(one, two);
  assert.equal(one.order.status, 'cancelled');
  assert.equal(one.cancelledBy, ME);
  assert.deepEqual([one.order.tookBack.buyer.toSorted(), one.order.tookBack.seller], [['a', 'b'], ['c']], 'nobody forgets money that was taken back');
  const older = structuredClone(b); delete older.order.tookBack; older.clocks[`${OTHER}:${THEIR_PHONE}`] = 4;
  assert.deepEqual(mergeOrderCopy(b, older).order.tookBack, b.order.tookBack, 'also when an older app hands it on');
  assert.equal(orderKey(one.order.id, one.clocks), orderKey(two.order.id, two.clocks));
  assert.equal(mergeOrderCopy(one, a), undefined, 'nothing new');
  // A device that has not heard yet that the courier dropped out does not send the parcel off again.
  const gone = {...record({status:'accepted', updatedAt:300}, {[`${ME}:${MY_PHONE}`]:2}), stranded:true}, off = record({status:'in-transit', updatedAt:200}, {[`${ME}:${MY_PHONE}`]:1, [`${ME}:${MY_LAPTOP}`]:1});
  for (const both of [mergeOrderCopy(gone, structuredClone(off)), mergeOrderCopy(off, structuredClone(gone))]) assert.deepEqual([both.order.status, both.stranded], ['accepted', true]);
  const copied = readOrderCopy(shareOrder(gone), x => x); assert.equal(copied.stranded, true);
  const sent = record({status:'in-transit', updatedAt:400}, {[`${ME}:${MY_PHONE}`]:3});
  assert.equal(mergeOrderCopy(copied, sent).stranded, undefined);
  // Where somebody is right now stays out of the copy, and stays put when a copy comes in.
  const live = record({status:'in-transit', shipment:{stops:[], location:{coordinates:[24, 60], at:1, courierPubkey:OTHER, stopId:'x'}}}, {[`${ME}:${MY_PHONE}`]:1});
  assert.equal(shareOrder(live).order.shipment.location, undefined);
  assert(mergeOrderCopy(live, a).order.shipment.location);
  assert.equal(readOrderCopy({order:order(), clocks:{}}, x => x), undefined);
  assert.equal(readOrderCopy({order:order(), clocks:{me:1}}, x => x), undefined);
});

test('payment codes, unsent messages and expired chats stay where they are, and a full chat stops asking', async () => {
  const now = Math.floor(Date.now() / 1000), chats = new Map();
  let retention = {mode:'forever'};
  const make = map => createChatCopies({chats:() => map, retention:() => retention, owner:ME, settle:(_, m) => m,
    change:async change => { for (const [peer, rows] of change()) map.set(peer, rows); }});
  const row = (id, text, extra = {}) => ({id:hex(id), text, mine:false, createdAt:now - 100 + id, delivery:'received', ...extra});
  chats.set(OTHER, [row(1, 'Pay with cashuBpGFhZXhhbXBsZQ'), row(2, 'Not sent', {mine:true, delivery:'queued'}), row(3, 'Sent', {mine:true, delivery:'seen'}),
    row(4, 'Gone', {expiresAt:now - 1}), {...row(5, 'Notice'), id:'notice-1'}]);
  const shared = make(chats).list().map(item => item.value());
  assert.deepEqual(shared.map(m => m.text), ['Pay with Cashu payment', 'Sent']);

  const full = new Map([[OTHER, Array.from({length:899}, (_, i) => ({...row(0, 'x'), id:(i + 1000).toString(16).padStart(64, '0')}))]]);
  const copies = make(full);
  assert.equal(await copies.take(shared, now), 1);
  assert.equal(full.get(OTHER).length, 900);
  assert(full.get(OTHER).some(m => m.text === 'Sent' && m.delivery === 'sent'), 'the newest goes first');
  assert.equal(copies.list().length, 901, 'the one without room is still accounted for');
  assert.equal(await copies.take([{...shared[0], chat:ME}, {...shared[0], id:'short'}, {...shared[0], at:now + 9_999}, null], now), 0);
  assert.equal(await make(new Map()).take([{...shared[0], at:now + 100}], now - 10), 1, 'clocks may differ a little');
});
