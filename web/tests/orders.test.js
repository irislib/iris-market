import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey, matchFilters } from 'nostr-tools';
import { verifyCleanEvent, warmupEventVerifier } from '../src/verified-event.ts';
await warmupEventVerifier();
import { createVault } from '../src/messaging/vault.ts';
import { createMessaging } from '../src/messaging/client.ts';
import {contextTags,messageContext,orderContext,messageThreadKey,listingContext} from '../src/message-context.ts';
import { applyOrderEnvelope, createOrderBook, decodeOrder, LOCATION_TTL, ORDER_TAG } from '../src/orders.ts';
import { orderNextStep } from '../src/order-next-step.ts';

const buyer='1'.repeat(64),seller='2'.repeat(64),courier='3'.repeat(64),outsider='4'.repeat(64),device='5'.repeat(64);
const listing={id:`${seller}:bicycle`,author:seller,title:'Bicycle',price:'125',currency:'EUR',side:'offer',status:'active'};
function backend(){let row;return {read:async()=>structuredClone(row),write:async(value,expected)=>{if((row?.version??0)!==expected)throw Error('conflict');row=structuredClone(value);}};}
async function book(owner,{now=()=>1800000000,store,deviceKey=device,developerMint,handoffKeys={deviceSecret:()=>new Uint8Array(32).fill(7),accountSigner:()=>undefined}}={}){const memory=store??backend(),vault=createVault({backend:memory});if(!(await vault.status()).exists)await vault.create();else await vault.unlock();const result=createOrderBook({vault,owner,device:deviceKey,now,developerMint,handoffKeys});await result.load();const receive=result.receive;result.receive=(rumor,sender,fromDevice=device)=>receive(rumor,sender,fromDevice);return {book:result,vault,backend:memory};}
const eventFor=(book,action)=>decodeOrder(book.jobs().findLast(job=>job.action===action).rumor);
const rumorFor=(book,action,peer)=>book.jobs().findLast(job=>job.action===action&&(!peer||job.recipient===peer)).rumor;
async function participants(){const a=await book(buyer),b=await book(seller),c=await book(courier);const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);await b.book.update(order.id,{status:'accepted'});await a.book.receive(rumorFor(b.book,'status'),seller);await b.book.update(order.id,{shipment:{stops:[{id:'pickup',label:'Pickup',address:'Private pickup',courierPubkey:courier,coordinates:[24.94,60.17]},{id:'drop',label:'Delivery',address:'Private destination',courierPubkey:courier}],eta:1800003600}});await a.book.receive(rumorFor(b.book,'route',buyer),seller);await c.book.receive(rumorFor(b.book,'route',courier),seller);return {a,b,c,id:order.id};}

test('request and exact outgoing rumors are one encrypted durable mutation, restored before any connection',async()=>{
 const a=await book(buyer);const order=await a.book.request(listing,{quantity:2,note:'Call on arrival'});
 assert.equal(order.status,'requested');assert.equal(order.sync,'queued');assert.equal(order.items[0].quantity,2);
 const jobs=a.book.jobs();assert.equal(jobs.length,1);assert.equal(jobs[0].recipient,seller);assert.equal(jobs[0].rumor.kind,14);
 assert.equal(decodeOrder(jobs[0].rumor).id,order.id);assert.match(jobs[0].rumor.content,/2 × Bicycle/);
 assert(!JSON.stringify(await a.backend.read()).includes('Call on arrival'));
 a.vault.lock();const restored=await book(buyer,{store:a.backend});assert.deepEqual(restored.book.jobs(),jobs);assert.equal(restored.book.state()[0].id,order.id);
 await restored.book.archive(order.id,true);assert.equal(restored.book.state()[0].archived,true);assert.equal(restored.book.jobs().length,1);
 await restored.book.sent(jobs[0].id,buyer);assert.equal(restored.book.state()[0].sync,'queued');
 await restored.book.sent(jobs[0].id,seller);assert.equal(restored.book.state()[0].sync,'sent');
});

test('escrow checkout attaches once, blocks direct payment, and hides the provider from couriers',async()=>{
 const a=await book(buyer),b=await book(seller),c=await book(courier);
 const goods={...listing,escrow:{trade:'goods'}}, options={escrowTradeId:'e'.repeat(64),escrowProvider:outsider,note:'Ring twice',quantity:2};
 assert.throws(()=>a.book.request(listing,options),/does not offer escrow/);
 for(const invalid of [{escrowProvider:buyer},{escrowProvider:seller},{escrowProvider:undefined},{escrowTradeId:'invalid'}]){
  assert.throws(()=>a.book.request(goods,{...options,...invalid}),/independent provider/);
 }
 const [order,retry]=await Promise.all([a.book.request(goods,options),a.book.request(goods,options)]);
 assert.equal(order.id,retry.id);
 assert.deepEqual(a.book.jobs().map(job=>job.recipient),[seller]);
 await assert.rejects(a.book.request(goods,{...options,note:'Different request'}),/already belongs/);
 const request=rumorFor(a.book,'request'),wire=request.tags.find(tag=>tag[0]===ORDER_TAG);
 assert.equal(wire[1],'2');assert.equal(decodeOrder({...request,tags:[[ORDER_TAG,'1',wire[2]]]}),null);
 await b.book.receive(request,buyer);
 assert.equal(b.book.state()[0].escrowProvider,outsider);assert.equal(b.book.state()[0].escrowTradeId,options.escrowTradeId);
 await assert.rejects(b.book.update(order.id,{payment:{mint:'https://testnut.cashu.space',amount:'12',unit:'sat',status:'requested'}}),/escrow agreement/);
 await b.book.update(order.id,{status:'accepted'});
 await b.book.update(order.id,{shipment:{stops:[{id:'pickup',courierPubkey:courier}]}});
 const shared=rumorFor(b.book,'route',courier);assert(!JSON.stringify(shared).includes(outsider));assert(!JSON.stringify(shared).includes(options.escrowTradeId));
 assert(await c.book.receive(shared,seller));assert(await a.book.receive(rumorFor(b.book,'route',buyer),seller));
 assert.equal(a.book.state()[0].escrowTradeId,options.escrowTradeId);
 const raw=rumorFor(b.book,'route',buyer),bad=decodeOrder(raw);bad.seq+=1;bad.snapshot.escrowProvider=device;
 assert.equal(await a.book.receive({...raw,tags:[[ORDER_TAG,'2',JSON.stringify(bad)]]},seller),null);
});

test('storage failure cannot expose an order or a half-written outgoing queue',async()=>{
 const a=await book(buyer);a.vault.put=async()=>{throw Error('full')};
 await assert.rejects(a.book.request(listing),/full/);assert.deepEqual(a.book.state(),[]);assert.deepEqual(a.book.jobs(),[]);
});

test('authenticated parties, explicit seller routing, and courier assignments are required',async()=>{
 const {a,b,c,id}=await participants();
 assert.equal(c.book.state()[0].role,'courier');assert.equal(c.book.state()[0].shipment.stops.length,2);
 const request=rumorFor(a.book,'request');const outsiderBook=await book(outsider);
 assert.equal(await outsiderBook.book.receive(request,buyer),null);
 assert.equal(await b.book.receive(request,outsider),null);
 assert.equal(await outsiderBook.book.receive(rumorFor(b.book,'route',courier),seller),null);
 await assert.rejects(c.book.update(id,{status:'cancelled'}),/Couriers/);
 await assert.rejects(a.book.update(id,{shipment:{stops:[]}}),/accepted order/);
 await c.book.update(id,{stopId:'pickup',status:'arrived'});const update=rumorFor(c.book,'stop',buyer);
 assert.equal(await a.book.receive(update,outsider),null);assert.equal(await a.book.receive(update,undefined),null);
 assert.equal((await a.book.receive(update,courier)).orderId,id);assert.equal(a.book.state()[0].shipment.stops[0].status,'arrived');
 assert.equal(await a.book.receive(update,courier),null);
 await assert.rejects(c.book.update(id,{stopId:'pickup',status:'pending'}),/Invalid delivery/);
});

test('new seller state restores route after reordering and previous courier route cannot authorize new updates',async()=>{
 const {a,b,c,id}=await participants();
 await c.book.update(id,{stopId:'pickup',status:'arrived'});const stale=rumorFor(c.book,'stop',buyer);
 await b.book.update(id,{shipment:{stops:[{id:'pickup',label:'Pickup',address:'Elsewhere',courierPubkey:outsider}]}});
 const route=rumorFor(b.book,'route',buyer);
 await b.book.update(id,{status:'in-transit'});const later=rumorFor(b.book,'status',buyer);
 await a.book.receive(later,seller);assert.equal(a.book.state()[0].shipment.stops[0].courierPubkey,outsider);
 assert.equal(await a.book.receive(route,seller),null);assert.equal(await a.book.receive(stale,courier),null);
 const newCourier=await book(outsider);assert.equal(await newCourier.book.receive(route,courier),null);assert((await newCourier.book.receive(route,seller)).orderId===id);
});

test('locations keep only latest position, expire outgoing updates, clear explicitly, and never change order roles',async()=>{
 let clock=1800000000;const {a,b,c,id}=await participants();
 await c.book.update(id,{location:{stopId:'pickup',coordinates:[24.9,60.1]}});const first=c.book.jobs().filter(job=>job.action==='location');
 await c.book.update(id,{location:{stopId:'pickup',coordinates:[25,60.2]}});const latest=c.book.jobs().filter(job=>job.action==='location');
 assert.equal(latest.length,2);assert(first.every(job=>!c.book.canPublish(job.id)));
 assert(!JSON.stringify(c.book.jobs()).includes('24.9'));
 assert((await a.book.receive(latest[0].rumor,courier)).location);assert.deepEqual(a.book.state()[0].shipment.location.coordinates,[25,60.2]);
 await c.book.update(id,{location:null});assert(latest.every(job=>!c.book.canPublish(job.id)));
 await a.book.receive(rumorFor(c.book,'location',buyer),courier);assert.equal(a.book.state()[0].shipment.location,undefined);
 const timed=await book(courier,{now:()=>clock});await timed.book.receive(rumorFor(b.book,'route',courier),seller);
 await timed.book.update(id,{location:{stopId:'pickup',coordinates:[25,60.2]}});const old=timed.book.jobs()[0];clock+=LOCATION_TTL;
 assert.equal(timed.book.canPublish(old.id),false);await timed.book.prune();assert.equal(timed.book.jobs().length,0);assert.equal(timed.book.state()[0].locationFresh,false);
 await b.book.update(id,{status:'cancelled'});await a.book.receive(rumorFor(b.book,'status',buyer),seller);assert.equal(a.book.state()[0].status,'cancelled');assert.equal(a.book.state()[0].shipment.location,undefined);
 await assert.rejects(b.book.update(id,{status:'accepted'}),/finished/);
});

test('malformed, oversized, future, and changed-party envelopes cannot alter private orders',async()=>{
 const {a,b,id}=await participants();const raw=rumorFor(b.book,'route',buyer),event=decodeOrder(raw);
 for(const mutate of [value=>{value.snapshot.buyer=outsider;},value=>{value.at+=301;},value=>{value.payload.stops=Array(13).fill(value.payload.stops[0]);},value=>{value.payload.trackingUrl='javascript:alert(1)';}]){
  const bad=structuredClone(event);bad.seq+=100;mutate(bad);const rumor={...raw,tags:[[ORDER_TAG,'1',JSON.stringify(bad)]]};assert.equal(await a.book.receive(rumor,seller),null);
 }
 assert.equal(decodeOrder({...raw,tags:[[ORDER_TAG,'1','x'.repeat(24001)]]}),null);
 assert.equal(decodeOrder({...raw,tags:[]}),null);
 assert.equal(a.book.state()[0].id,id);
 assert.throws(()=>a.book.request({...listing,author:buyer,id:`${buyer}:self`}),/identity/);
 assert.throws(()=>a.book.request(listing,{quantity:1000}),/quantity/);
});

test('stop sharing arriving before a location suppresses that older position',async()=>{
 const {a,c,id}=await participants();
 await c.book.update(id,{location:{stopId:'pickup',coordinates:[24.9,60.1]}});const sample=rumorFor(c.book,'location',buyer);
 await c.book.update(id,{location:null});const stopped=rumorFor(c.book,'location',buyer);
 assert((await a.book.receive(stopped,courier)).location);
 assert.equal(await a.book.receive(sample,courier),null);assert.equal(a.book.state()[0].shipment.location,undefined);
});

test('route before acceptance and replies before the sibling request are applied without role shortcuts',async()=>{
 const a=await book(buyer),b=await book(seller),sibling=await book(buyer,{deviceKey:'6'.repeat(64)});
 const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);
 await b.book.update(order.id,{status:'accepted'});const accept=rumorFor(b.book,'status',buyer);
 await b.book.update(order.id,{shipment:{stops:[{id:'pickup',label:'Pickup',address:'Private',courierPubkey:courier}]}});const route=rumorFor(b.book,'route',buyer);
 await a.book.receive(route,seller);assert.equal(a.book.state()[0].status,'accepted');assert.equal(a.book.state()[0].shipment.stops.length,1);
 assert.equal(await a.book.receive(accept,seller),null);
 assert.equal(await sibling.book.receive(route,seller),null);assert.equal(await sibling.book.receive(accept,seller),null);assert.equal(sibling.book.state().length,0);
 await sibling.book.receive(rumorFor(a.book,'request'),buyer);assert.equal(sibling.book.state()[0].status,'accepted');assert.equal(sibling.book.state()[0].shipment.stops.length,1);
 await a.book.update(order.id,{status:'cancelled'});assert.equal(a.book.state()[0].cancelledBy,buyer);const cancel=rumorFor(a.book,'status',seller);
 const lateSeller=await book(seller);assert.equal(await lateSeller.book.receive(cancel,buyer),null);await lateSeller.book.receive(rumorFor(a.book,'request'),buyer);assert.equal(lateSeller.book.state()[0].status,'cancelled');
});

test('separate authenticated devices do not collide on their local order sequence',async()=>{
 const {a,b,c,id}=await participants(),second=await book(courier,{deviceKey:'7'.repeat(64)});
 await second.book.receive(rumorFor(b.book,'route',courier),seller);
 await c.book.update(id,{stopId:'pickup',status:'arrived'});await second.book.update(id,{stopId:'drop',status:'arrived'});
 await a.book.receive(rumorFor(c.book,'stop',buyer),courier,device);
 await a.book.receive(rumorFor(second.book,'stop',buyer),courier,'7'.repeat(64));
 assert.deepEqual(a.book.state()[0].shipment.stops.map(stop=>stop.status),['arrived','arrived']);
});

test('an out-of-order dependency is not acknowledged when its durable write fails',async()=>{
 const a=await book(buyer),b=await book(seller),sibling=await book(buyer);
 const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);
 await b.book.update(order.id,{status:'accepted'});const reply=rumorFor(b.book,'status',buyer);
 const put=sibling.vault.put;sibling.vault.put=async()=>{throw Error('storage full')};
 await assert.rejects(sibling.book.receive(reply,seller),/storage full/);
 sibling.vault.put=put;await sibling.book.receive(reply,seller);
 await sibling.book.receive(rumorFor(a.book,'request'),buyer);assert.equal(sibling.book.state()[0].status,'accepted');
});

function relay(){const events=new Map(),subscriptions=new Set(),frames=[];let online=true,publishHook;return {frames,set online(value){online=value},set publishHook(value){publishHook=value},factory:()=>{const own=new Set();return {
 subscribe(filters,{onEvent}){const sub={filters,onEvent};own.add(sub);subscriptions.add(sub);queueMicrotask(()=>{for(const event of events.values())if(matchFilters(filters,event))onEvent(structuredClone(event));});return{close(){own.delete(sub);subscriptions.delete(sub)}};},
 async query(filters){return {events:[...events.values()].filter(event=>matchFilters(filters,event)).map(event=>structuredClone(event)),complete:true};},
 async publish(event){if(!online)throw Error('offline');if(publishHook)await publishHook(event);assert(verifyCleanEvent(event));frames.push(structuredClone(event));events.set(event.id,structuredClone(event));for(const sub of subscriptions)if(matchFilters(sub.filters,event))queueMicrotask(()=>sub.onEvent(structuredClone(event)));return {remoteAccepted:true};},
 close(){for(const sub of own)subscriptions.delete(sub);own.clear();}
 };}};}
const waitFor=async predicate=>{const deadline=Date.now()+12000;while(!await predicate()){if(Date.now()>deadline)throw Error('Condition timed out');await new Promise(resolve=>setTimeout(resolve,5));}};
function app(bus){const vault=createVault({backend:backend()}),client=createMessaging({vault,getRelays:()=>['wss://test.invalid'],transportFactory:bus.factory});client.testVault=vault;return client;}

test('actual NDR runtimes exchange buyer/seller/courier orders privately; locations never enter chat', {timeout:45000},async t=>{
 const bus=relay(),buyerApp=app(bus),sellerApp=app(bus),courierApp=app(bus);const apps=[buyerApp,sellerApp,courierApp];
 t.after(async()=>{for(const app of apps)await app.destroy();});
 for(const app of apps)await app.createAccount();await waitFor(()=>apps.every(app=>app.state().canSend));
 const owner=sellerApp.state().ownerPubkey,courierOwner=courierApp.state().ownerPubkey;
 const requested=await buyerApp.requestOrder({...listing,author:owner,id:`${owner}:bike`},{note:'Private order note'});
 assert.equal(requested.sync,'queued');await waitFor(()=>sellerApp.state().orders.length===1);
 await sellerApp.updateOrder(requested.id,{status:'accepted'});await waitFor(()=>buyerApp.state().orders[0].status==='accepted');
 await sellerApp.updateOrder(requested.id,{shipment:{stops:[{id:'pick',label:'Pickup',address:'Private address',courierPubkey:courierOwner}]}});
 await waitFor(()=>courierApp.state().orders.length===1&&buyerApp.state().orders[0].shipment.stops.length===1);
 await courierApp.updateOrder(requested.id,{stopId:'pick',status:'arrived'});await waitFor(()=>buyerApp.state().orders[0].shipment.stops[0].status==='arrived');
 // Order state commits before its ordinary chat projection; wait for the
 // arrival message before measuring whether the later location adds a row.
 await waitFor(()=>buyerApp.state().conversations.some(chat=>chat.messages.some(message=>message.orderId===requested.id&&message.text==='The courier has arrived: Bicycle.')));
 const before=buyerApp.state().conversations.reduce((sum,chat)=>sum+chat.messages.length,0);
 await courierApp.updateOrder(requested.id,{location:{stopId:'pick',coordinates:[24.1234,60.2345]}});await waitFor(()=>buyerApp.state().orders[0].shipment.location);
 assert.equal(buyerApp.state().conversations.reduce((sum,chat)=>sum+chat.messages.length,0),before);
 assert(buyerApp.state().conversations.some(chat=>chat.messages.some(message=>message.orderId===requested.id)));
 assert(!bus.frames.some(event=>JSON.stringify(event).includes('Private address')||JSON.stringify(event).includes('Private order note')||JSON.stringify(event).includes('24.1234')));
 assert(bus.frames.filter(event=>event.kind===1060).every(event=>event.tags.some(tag=>tag[0]==='v'&&tag[1]==='2')));
 bus.online=false;
 await courierApp.updateOrder(requested.id,{location:{stopId:'pick',coordinates:[25.6789,61.9876]}});
 await waitFor(async()=>{const rows=await Promise.all((await courierApp.testVault.list()).map(key=>courierApp.testVault.get(key)));return JSON.stringify(rows).includes('25.6789');});
 await courierApp.updateOrder(requested.id,{location:null});
 await waitFor(async()=>{const rows=await Promise.all((await courierApp.testVault.list()).map(key=>courierApp.testVault.get(key)));return !JSON.stringify(rows).includes('25.6789');});
 bus.online=true;
 await waitFor(()=>buyerApp.state().orders[0].sync==='sent');
 await buyerApp.lock();assert.deepEqual(buyerApp.state().orders,[]);await buyerApp.unlock();assert.equal(buyerApp.state().orders[0].id,requested.id);await waitFor(()=>buyerApp.state().canSend);
 await buyerApp.send(owner,'ordinary message');await waitFor(()=>sellerApp.state().conversations.some(chat=>chat.messages.some(message=>message.text==='ordinary message')));assert.equal(sellerApp.state().orders.length,1);
});

test('ready profile queues an order without chat authorization or relay completion and restores it', {timeout:10000},async t=>{
 const never=()=>new Promise(()=>{}),vault=createVault({backend:backend()});const key=generateSecretKey();
 await vault.create({'market/account':{owner:getPublicKey(key),mode:'local',ownerSecret:Array.from(key),deviceSecret:Array.from(generateSecretKey()),installed:false,displayName:'Local Buyer'}});vault.lock();
 const client=createMessaging({vault,getRelays:()=>['wss://silent.invalid'],transportFactory:()=>({subscribe:()=>({close(){}}),query:never,publish:never,close(){}})});
 t.after(()=>client.destroy());await client.restore();assert.equal(client.state().status,'ready');assert.equal(client.state().canSend,false);
 const order=await Promise.race([client.requestOrder(listing),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Order waited on network')),1000);timer.unref?.();})]);
 assert.equal(order.sync,'queued');assert.equal(client.state().displayName,'Local Buyer');
 await client.lock();await client.unlock();assert.equal(client.state().orders[0].id,order.id);assert.equal(client.state().orders[0].sync,'queued');
});

test('a sender sibling acknowledgement cannot mark the seller delivery sent', {timeout:45000},async t=>{
 const bus=relay(),first=app(bus),sibling=app(bus),sellerApp=app(bus);let releaseCopy;
 const copyGate=new Promise(resolve=>{releaseCopy=resolve});let copying=false;
 t.after(async()=>{releaseCopy();bus.publishHook=undefined;for(const value of [first,sibling,sellerApp])await value.destroy();});
 await first.createAccount();await waitFor(()=>first.state().canSend);
 await sibling.loginWithKey({key:first.exportKey()});await sellerApp.createAccount();
 await waitFor(()=>[first,sibling,sellerApp].every(value=>value.state().canSend)&&first.state().devices.length===2);
 bus.publishHook=async event=>{
   if(event.kind!==1060)return;
   assert(!event.tags.some(tag=>tag[0]==='p'));
   const row=await first.testVault.get('v1/runtime-outbox/'+event.id);
   const recipient=row?.context?.recipientDevicePubkey;
   if(recipient===sellerApp.state().devicePubkey)throw Error('seller unavailable');
   if(recipient===sibling.state().devicePubkey){copying=true;await copyGate;}
 };
 const owner=sellerApp.state().ownerPubkey,order=await first.requestOrder({...listing,author:owner,id:`${owner}:ack-test`});
 await waitFor(()=>copying&&first.state().conversations.some(chat=>chat.messages.some(message=>message.orderId===order.id)));
 releaseCopy();await waitFor(()=>sibling.state().orders.some(item=>item.id===order.id));
 assert.equal(first.state().orders[0].sync,'queued');
 assert.equal(first.state().conversations.find(chat=>chat.pubkey===owner).messages.find(message=>message.orderId===order.id).delivery,'queued');
});


test('real order-book IDs survive private request and reply context and reject nonparticipants',{timeout:45000},async t=>{
 const bus=relay(),buyerApp=app(bus),sellerApp=app(bus),outsiderApp=app(bus),apps=[buyerApp,sellerApp,outsiderApp];
 t.after(async()=>{for(const client of apps)await client.destroy();});
 for(const client of apps)await client.createAccount();await waitFor(()=>apps.every(client=>client.state().canSend));
 const buyerOwner=buyerApp.state().ownerPubkey,sellerOwner=sellerApp.state().ownerPubkey,outsiderOwner=outsiderApp.state().ownerPubkey;
 // requestOrder uses the production createOrderBook, including its established buyerHex:UUID identity.
 const requested=await buyerApp.requestOrder({...listing,author:sellerOwner,id:`${sellerOwner}:context-bike`});
 await waitFor(()=>sellerApp.state().orders.some(order=>order.id===requested.id));
 assert.ok(requested.id.startsWith(buyerOwner+':'));
 const context=orderContext(requested.id);assert.equal(context.thread_id,requested.id.slice(65));assert.deepEqual(messageContext(contextTags(context)),context);
 const inquiry='Synthetic order-specific inquiry';await buyerApp.send(sellerOwner,inquiry,context);
 await waitFor(()=>sellerApp.state().conversations.some(chat=>chat.messages.some(message=>message.text===inquiry)));
 const received=sellerApp.state().conversations.flatMap(chat=>chat.messages).find(message=>message.text===inquiry);
 assert.deepEqual(received.context,context);assert.equal(messageThreadKey(received),`order:${requested.id}`);
 const reply='Synthetic reply in the same order';await sellerApp.send(buyerOwner,reply,received.context);
 await waitFor(()=>buyerApp.state().conversations.some(chat=>chat.messages.some(message=>message.text===reply)));
 const response=buyerApp.state().conversations.flatMap(chat=>chat.messages).find(message=>message.text===reply);
 assert.deepEqual(response.context,context);assert.equal(response.orderId,requested.id);
 await assert.rejects(buyerApp.send(outsiderOwner,'Must not escape the order participants',context),/not shared/);
 await assert.rejects(outsiderApp.send(buyerOwner,'Cannot claim an unrelated order',context),/not shared/);
 assert(!bus.frames.some(event=>JSON.stringify(event).includes(requested.id)||JSON.stringify(event).includes(inquiry)||JSON.stringify(event).includes(reply)), 'order identity and chat context remain inside encrypted rumors');
});


test('Buying listing inquiry uses the real card coordinate through NDR request and reply',{timeout:45000},async t=>{
 const bus=relay(),requester=app(bus),responder=app(bus),apps=[requester,responder];
 t.after(async()=>{for(const client of apps)await client.destroy();});
 for(const client of apps)await client.createAccount();await waitFor(()=>apps.every(client=>client.state().canSend));
 const requesterOwner=requester.state().ownerPubkey,responderOwner=responder.state().ownerPubkey;
 const buying={...listing,author:requesterOwner,id:`${requesterOwner}:need-city-cycle`,side:'request',title:'Buying a city bicycle'};
 const context=listingContext(buying.id);
 await responder.open(buying.author);await responder.send(buying.author,'Synthetic response to the Buying listing',context);
 await waitFor(()=>requester.state().conversations.some(chat=>chat.messages.some(message=>message.text==='Synthetic response to the Buying listing')));
 const incoming=requester.state().conversations.flatMap(chat=>chat.messages).find(message=>message.text==='Synthetic response to the Buying listing');
 assert.equal(incoming.context.listing,`30402:${buying.id}`);assert.deepEqual(incoming.context,context);assert.equal(incoming.orderId,undefined);
 await requester.send(responderOwner,'Synthetic Buying inquiry reply',incoming.context);
 await waitFor(()=>responder.state().conversations.some(chat=>chat.messages.some(message=>message.text==='Synthetic Buying inquiry reply')));
 const reply=responder.state().conversations.flatMap(chat=>chat.messages).find(message=>message.text==='Synthetic Buying inquiry reply');
 assert.deepEqual(reply.context,context);assert.equal(messageThreadKey(reply),`thread:${context.thread_id}`);
 assert(!bus.frames.some(event=>JSON.stringify(event).includes(context.thread_id)||JSON.stringify(event).includes(buying.id)), 'Buying context stays inside encrypted rumors');
});

async function privatePickup(fulfillment){
 const a=await book(buyer),b=await book(seller),c=await book(courier);
 const source=await a.book.request(listing,{fulfillment});await b.book.receive(rumorFor(a.book,'request'),buyer);
 await b.book.update(source.id,{status:'accepted'});await a.book.receive(rumorFor(b.book,'status'),seller);
 await b.book.update(source.id,{shipment:{stops:[{id:'pickup',label:'Shop',address:'Merchant shop',coordinates:[24,60]}]}});
 await a.book.receive(rumorFor(b.book,'route'),seller);return {a,b,c,id:source.id};
}
const transport={...listing,id:`${courier}:transport`,author:courier,title:'Transport',category:'transport',tags:['parcel']};
const destination={label:'Home',address:'Secret destination',coordinates:[25,61]};
test('separate delivery uses exact private peers, collection reference, and local-only order links',async()=>{
 const {a,b,c,id}=await privatePickup();const delivery=await a.book.requestDelivery(id,transport,destination);
 assert.equal(delivery.sourceOrderId,id);assert.equal(a.book.state().find(o=>o.id===id).deliveryOrderId,delivery.id);
 const auth=rumorFor(a.book,'pickup',seller),request=rumorFor(a.book,'request',courier);
 assert(!JSON.stringify(auth).includes(destination.address));assert(!JSON.stringify(request).includes(id));
 assert(!JSON.stringify(request).includes('sourceOrderId'));assert(!JSON.stringify(auth).includes('deliveryOrderId'));
 assert.deepEqual(a.book.jobs().filter(j=>j.orderId===id).map(j=>j.recipient),[seller,seller]);
 assert.deepEqual(a.book.jobs().filter(j=>j.orderId===delivery.id).map(j=>j.recipient),[courier]);
 await b.book.receive(auth,buyer);await c.book.receive(request,buyer);
 assert.equal(b.book.state()[0].pickupAuthorization.courierPubkey,courier);
 assert.equal(c.book.state()[0].deliveryRequest.collection.reference,b.book.state()[0].pickupAuthorization.reference);
 assert.equal(c.book.state()[0].sourceOrderId,undefined);assert.equal(b.book.state()[0].deliveryRequest,undefined);
 // The buyer's other device gets both messages, and finds out what the courier is for.
 const other=await book(buyer,{device:'d'.repeat(64)});for(const [sent,from] of [[rumorFor(a.book,'request',seller),buyer],[rumorFor(b.book,'route',buyer),seller]])assert(await other.book.receive(sent,from));for(const sent of [auth,request])assert(await other.book.receive(sent,buyer));
 assert(other.book.state().every(order=>!order.deliveryOrderId&&!order.sourceOrderId));assert.equal(await other.book.followDeliveries(),true);
 assert.equal(other.book.state().find(order=>order.id===id).deliveryOrderId,delivery.id);assert.equal(other.book.state().find(order=>order.id===delivery.id).sourceOrderId,id);
 assert.equal(await other.book.followDeliveries(),false);
 await assert.rejects(b.book.update(id,{pickupAuthorization:{courierPubkey:courier,reference:'bad'}}),/designated delivery organizer/);
 await assert.rejects(b.book.requestDelivery(id,transport,destination),/your accepted/);
 await assert.rejects(a.book.requestDelivery(id,transport,destination),/already/);
 await c.book.update(delivery.id,{status:'accepted'});
 const changed=eventFor(c.book,'status');changed.snapshot.deliveryRequest.destination.address='Tampered';
 const previous={order:delivery,clocks:{},archived:false};
 assert.throws(()=>applyOrderEnvelope(previous,changed,courier,buyer,1800000000),/changed the order/);
});
test('delivery request and pickup authorization fail atomically on persistence errors',async()=>{
 const {a,id}=await privatePickup();const before=a.book.state(),jobs=a.book.jobs();let writes=0;
 a.vault.put=async()=>{writes++;throw Error('full')};
 await assert.rejects(a.book.requestDelivery(id,transport,destination),/full/);
 assert.equal(writes,1);assert.deepEqual(a.book.state(),before);assert.deepEqual(a.book.jobs(),jobs);
});
test('standalone delivery requests are bounded and immutable on wire',async()=>{
 const a=await book(buyer);const delivery=await a.book.request(transport,{deliveryRequest:{pickup:{label:'Pickup',address:'Station'},destination}});
 assert.deepEqual(delivery.deliveryRequest.destination,destination);
 assert.throws(()=>a.book.request(transport,{deliveryRequest:{pickup:{label:'',address:'Station'},destination:{...destination,address:'x'.repeat(501)}}}),/Invalid address/);
 const draft=await a.book.request(listing);await assert.rejects(a.book.requestDelivery(draft.id,transport,destination),/accepted/);
});

test('a ride says how many people are going, also when an older app answers without it',async()=>{
 const trip={pickup:{label:'Pickup',address:'Station'},destination:{label:'Destination',address:'Hotel'}},a=await book(buyer),b=await book(seller);
 for(const passengers of [0,100,1.5])assert.throws(()=>a.book.request(listing,{deliveryRequest:{...trip,passengers}}),/between 1 and 99 people/);
 const {id}=await a.book.request(listing,{deliveryRequest:{...trip,passengers:3}});
 const asked=rumorFor(a.book,'request');assert.match(asked.content,/, 3 people/);
 await b.book.receive(asked,buyer);
 assert.equal(b.book.state()[0].deliveryRequest.passengers,3);assert.equal(b.book.state()[0].items[0].quantity,1,'one price for the whole trip');
 await b.book.update(id,{status:'accepted'});
 const raw=rumorFor(b.book,'status'),answer=structuredClone(eventFor(b.book,'status'));delete answer.snapshot.deliveryRequest.passengers;
 await a.book.receive({...raw,tags:[[ORDER_TAG,'1',JSON.stringify(answer)]]},seller);
 assert.equal(a.book.state()[0].status,'accepted');assert.equal(a.book.state()[0].deliveryRequest.passengers,3);
});
test('payment terms belong to seller, validate mint and amount, and freeze after received',async()=>{
 const a=await book(buyer),b=await book(seller);const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);
 const term={mint:'https://mint.example/',amount:'00125',unit:'sat',status:'requested'};
 await assert.rejects(a.book.update(order.id,{payment:term}),/Only the seller/);
 await b.book.update(order.id,{payment:term});await a.book.receive(rumorFor(b.book,'payment'),seller);
 assert.deepEqual(a.book.state()[0].payment,{...term,mint:'https://mint.example',amount:'125'});
 for(const invalid of [{mint:'http://mint.example'},{mint:'https://mint.example/?key=secret'},{mint:'https://u:p@mint.example'},{amount:'0'},{amount:'1000000000001'},{amount:'1.5'}])assert.throws(()=>b.book.update(order.id,{payment:{...term,...invalid}}));
 await b.book.update(order.id,{payment:{...term,status:'received'}});await a.book.receive(rumorFor(b.book,'payment'),seller);
 assert.equal(a.book.state()[0].payment.status,'received');
 await assert.rejects(b.book.update(order.id,{payment:{...term,amount:'126',status:'received'}}),/cannot change/);
 const request=eventFor(a.book,'request');request.payload.payment=term;
 assert.throws(()=>applyOrderEnvelope(undefined,request,buyer,seller,1800000000),/Invalid order request/);
});

test('later seller snapshots recover skipped payment updates without allowing buyer forgery or received rollback',async()=>{
 const a=await book(buyer),b=await book(seller);const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);
 const term={mint:'https://mint.example',amount:'125',unit:'sat',status:'requested'};
 await b.book.update(order.id,{payment:term});const early=rumorFor(b.book,'payment');
 await b.book.update(order.id,{status:'accepted'});await a.book.receive(rumorFor(b.book,'status'),seller);
 assert.deepEqual(a.book.state()[0].payment,term);assert.equal(await a.book.receive(early,seller),null);
 await b.book.update(order.id,{payment:{...term,status:'received'}});
 await b.book.update(order.id,{status:'in-transit'});await a.book.receive(rumorFor(b.book,'status'),seller);
 assert.equal(a.book.state()[0].payment.status,'received');
 const current=a.book.state()[0],record={order:current,clocks:{},archived:false};
 const rollback={...eventFor(b.book,'status'),opId:crypto.randomUUID(),seq:100,snapshot:{...current,payment:{...term,amount:'999'}}};
 assert.equal(applyOrderEnvelope(record,rollback,seller,buyer,1800000000).record.order.payment.status,'received');
 const forged={...rollback,action:'status',payload:{status:'cancelled'},snapshot:{...current,payment:{...term,amount:'999',status:'received'}}};
 assert.equal(applyOrderEnvelope(record,forged,buyer,seller,1800000000).record.order.payment.amount,'125');
});
test('taking money back is told to the other person and to their own devices, for what they sent themselves',async()=>{
 const {a,b,c,id}=await participants(),ids=['a','b','c'].map(letter=>letter.repeat(64)),told=who=>who.book.state()[0].tookBack;
 await b.book.update(id,{status:'cancelled'});await a.book.receive(rumorFor(b.book,'status'),seller);
 // The order is over, and its money still moves.
 const waiting=b.book.jobs().filter(job=>job.recipient===courier).length;
 await b.book.update(id,{tookBack:[ids[0]]});assert.deepEqual(b.book.jobs().filter(job=>job.action==='took-back').map(job=>job.recipient),[buyer],'no business of the courier');
 assert.equal(b.book.jobs().filter(job=>job.recipient===courier).length,waiting,'and what the courier waits for still goes out');
 assert.equal(rumorFor(b.book,'took-back').content,'Took the money back.');
 await a.book.receive(rumorFor(b.book,'took-back'),seller);assert.deepEqual(told(a),{seller:[ids[0]]});
 // One that got lost comes with the next word.
 await b.book.update(id,{tookBack:[ids[1]]});await b.book.update(id,{tookBack:[ids[2]]});await a.book.receive(rumorFor(b.book,'took-back'),seller);
 assert.deepEqual(told(a),{seller:ids});await a.book.update(id,{tookBack:[ids[0]]});assert.deepEqual(told(a),{seller:ids,buyer:[ids[0]]});
 const forged=eventFor(a.book,'took-back');forged.snapshot.tookBack={seller:['d'.repeat(64)],buyer:[ids[1]]};
 const record={order:b.book.state()[0],clocks:{},archived:false};assert.deepEqual(applyOrderEnvelope(record,forged,buyer,seller,1800000000).record.order.tookBack,{seller:ids,buyer:[ids[1],ids[0]]});
 for(const messages of [undefined,[],['short'],[1],Array(21).fill(ids[0])])assert.throws(()=>applyOrderEnvelope(record,{...forged,payload:{messages}},buyer,seller,1800000000),/Invalid payment messages/);
 assert.throws(()=>applyOrderEnvelope({order:{...c.book.state()[0]},clocks:{},archived:false},forged,courier,courier,1800000000));
 const request=eventFor(a.book,'request');assert.throws(()=>applyOrderEnvelope(undefined,{...request,payload:{...request.payload,tookBack:{seller:ids}}},buyer,seller,1800000000),/Invalid order request/);
});
test('later buyer snapshots recover pickup authorization and seller snapshots cannot forge it',async()=>{
 const {a,b,id}=await privatePickup();
 const auth={courierPubkey:courier,reference:'collection-code'};
 await a.book.update(id,{pickupAuthorization:auth});const early=rumorFor(a.book,'pickup');
 await a.book.update(id,{status:'cancelled'});await b.book.receive(rumorFor(a.book,'status'),buyer);
 assert.deepEqual(b.book.state()[0].pickupAuthorization,auth);assert.equal(await b.book.receive(early,buyer),null);
 const {a:c,b:d,id:other}=await privatePickup();
 await d.book.update(other,{status:'in-transit'});const event=eventFor(d.book,'status');event.snapshot.pickupAuthorization=auth;
 const record={order:c.book.state()[0],clocks:{},archived:false};
 assert.equal(applyOrderEnvelope(record,event,seller,buyer,1800000000).record.order.pickupAuthorization,undefined);
});

test('local HTTP payment mint requires exact explicit loopback configuration on sender and recipient',async()=>{
 const developerMint='http://127.0.0.1:3338',a=await book(buyer,{developerMint}),b=await book(seller,{developerMint}),production=await book(buyer);
 const order=await a.book.request(listing);await b.book.receive(rumorFor(a.book,'request'),buyer);await production.book.receive(rumorFor(a.book,'request'),buyer);
 const term={mint:`${developerMint}/`,amount:'125',unit:'sat',status:'requested'};
 await b.book.update(order.id,{payment:term});const paymentRumor=rumorFor(b.book,'payment');
 assert(await a.book.receive(paymentRumor,seller));assert.equal(a.book.state()[0].payment.mint,developerMint);
 assert.equal(await production.book.receive(paymentRumor,seller),null);assert.equal(production.book.state()[0].payment,undefined);
 for(const mint of ['http://127.0.0.1:3339','http://localhost:3338','http://example.com:3338','http://127.0.0.1:3338/path','http://127.0.0.1:3338/?secret=x'])assert.throws(()=>b.book.update(order.id,{payment:{...term,mint}}),/secure mint/);
 await b.book.update(order.id,{status:'accepted'});await a.book.receive(rumorFor(b.book,'status'),seller);assert.equal(a.book.state()[0].payment.mint,developerMint);
 const snapshotEvent=eventFor(b.book,'status');const prior={order:order,clocks:{},archived:false};
 assert.throws(()=>applyOrderEnvelope(prior,snapshotEvent,seller,buyer,1800000000),/secure mint/);
 assert.equal(applyOrderEnvelope(prior,snapshotEvent,seller,buyer,1800000000,device,{developerMint}).record.order.payment.mint,developerMint);
 assert.throws(()=>createOrderBook({vault:a.vault,owner:buyer,device,developerMint:'http://example.com:3338'}),/Local test mint/);
});

test('a basket orders several listings from one seller in a single order',async()=>{
  const a=await book(buyer),b=await book(seller);
  const lamp={...listing,id:`${seller}:lamp`,title:'Lamp',price:'30'};
  const order=await a.book.request(listing,{quantity:1,basket:[{listing:lamp,quantity:2}]});
  assert.deepEqual(order.items.map(item=>[item.title,item.quantity]),[['Bicycle',1],['Lamp',2]]);
  const {orderMessageText}=await import('../src/orders.ts');
  assert.match(orderMessageText(eventFor(a.book,'request'),order),/1 × Bicycle, 2 × Lamp/);
  await b.book.receive(rumorFor(a.book,'request'),buyer);
  assert.equal(b.book.state()[0].items.length,2);
  const other={...listing,id:`${courier}:chair`,author:courier};
  assert.throws(()=>a.book.request(listing,{basket:[{listing:other,quantity:1}]}),/no longer available from this seller/);
  assert.throws(()=>a.book.request(listing,{basket:[{listing,quantity:1}]}),/appears once/);
});

test('merchant arranges a separate, private delivery only for a buyer who chose seller delivery',async()=>{
  const a=await book(buyer), b=await book(seller), c=await book(courier);
  const source=await a.book.request(listing,{fulfillment:'merchant-delivery'});
  await b.book.receive(rumorFor(a.book,'request'),buyer);
  await b.book.update(source.id,{status:'accepted'});await a.book.receive(rumorFor(b.book,'status'),seller);
  const pickup={label:'Shop',address:'Merchant door'};
  await assert.rejects(a.book.requestDelivery(source.id,transport,destination),/accepted/);
  for(const bad of [{...transport,author:buyer},{...transport,tags:['passenger']}])await assert.rejects(b.book.requestDelivery(source.id,bad,destination,pickup),/separate parcel/);
  const delivery=await b.book.requestDelivery(source.id,transport,destination,pickup);
  const request=rumorFor(b.book,'request',courier),auth=rumorFor(b.book,'pickup',buyer);
  for(const privateValue of [buyer,source.id,listing.title])assert(!JSON.stringify(request).includes(privateValue));
  for(const privateValue of [destination.address,pickup.address,delivery.id])assert(!JSON.stringify(auth).includes(privateValue));
  await c.book.receive(request,seller);await a.book.receive(auth,seller);
  assert.equal(c.book.state()[0].deliveryRequest.collection.reference,a.book.state()[0].pickupAuthorization.reference);
  assert.equal(c.book.state()[0].buyer,seller);assert.equal(a.book.state()[0].deliveryOrderId,undefined);
  await assert.rejects(b.book.requestDelivery(source.id,transport,destination,pickup),/already/);
  await assert.rejects(a.book.update(source.id,{pickupAuthorization:null}),/designated/);
  const legacy=eventFor(b.book,'status');delete legacy.snapshot.fulfillment;delete legacy.snapshot.recipientHandoff;
  const original={order:source,clocks:{},archived:false};
  assert.equal(applyOrderEnvelope(original,legacy,seller,buyer,1800000000).record.order.fulfillment,'merchant-delivery');
  const alreadyAuthorized={order:a.book.state()[0],clocks:{},archived:false};
  assert.deepEqual(applyOrderEnvelope(alreadyAuthorized,legacy,seller,buyer,1800000000).record.order.pickupAuthorization,alreadyAuthorized.order.pickupAuthorization);
  legacy.snapshot.fulfillment='buyer-courier';assert.throws(()=>applyOrderEnvelope(original,legacy,seller,buyer,1800000000),/changed the order/);
  const chosen=await privatePickup('pickup');
  for(const who of [chosen.a,chosen.b])await assert.rejects(who.book.requestDelivery(chosen.id,transport,destination),/accepted/);
  const own=await privatePickup('buyer-courier');
  await assert.rejects(own.a.book.requestDelivery(own.id,transport,destination,pickup),/provided by the merchant/);
  assert.equal((await own.a.book.requestDelivery(own.id,transport,destination)).buyer,buyer);
});

test('a delivery address reaches only the seller, never a courier, and only when the seller delivers',async()=>{
 const a=await book(buyer),b=await book(seller),deliverTo={label:'Delivery',address:'Home street 1',coordinates:[24.9,60.1]};
 assert.throws(()=>a.book.request(listing,{fulfillment:'pickup',deliverTo}),/seller delivers/);
 assert.throws(()=>a.book.request(listing,{fulfillment:'merchant-delivery',deliverTo:{label:'',address:'x'.repeat(501)}}),/address/);
 const order=await a.book.request(listing,{fulfillment:'merchant-delivery',deliverTo});
 await b.book.receive(rumorFor(a.book,'request'),buyer);assert.deepEqual(b.book.state()[0].deliverTo,deliverTo);
 await b.book.update(order.id,{status:'accepted'});await b.book.update(order.id,{shipment:{stops:[{id:'pickup',courierPubkey:courier}]}});
 assert(!JSON.stringify(rumorFor(b.book,'route',courier)).includes('Home street'));
 // A seller on an older version leaves the address out of what it sends back; the buyer keeps theirs.
 const raw=rumorFor(b.book,'route',buyer),old=decodeOrder(raw);delete old.snapshot.deliverTo;
 assert(await a.book.receive({...raw,tags:raw.tags.map(tag=>tag[0]===ORDER_TAG?[ORDER_TAG,tag[1],JSON.stringify(old)]:tag)},seller));assert.deepEqual(a.book.state()[0].deliverTo,deliverTo);
});

test('delivery costs what the listing says, only when the seller delivers, and never changes afterwards',async()=>{
 const a=await book(buyer),b=await book(seller),priced=(price,d='chair')=>({...listing,id:`${seller}:${d}`,deliveryCost:{price,currency:listing.currency}});
 const order=await a.book.request(priced('5'),{quantity:3,fulfillment:'merchant-delivery'});
 assert.deepEqual(order.deliveryCost,{price:'5',currency:listing.currency});
 await b.book.receive(rumorFor(a.book,'request'),buyer);assert.deepEqual(b.book.state()[0].deliveryCost,order.deliveryCost);
 // A seller's update cannot raise it.
 await b.book.update(order.id,{status:'accepted'});await b.book.update(order.id,{shipment:{stops:[{id:'pickup'}]}});
 const raw=rumorFor(b.book,'route',buyer),old=decodeOrder(raw);old.snapshot.deliveryCost.price='500';
 await a.book.receive({...raw,tags:raw.tags.map(tag=>tag[0]===ORDER_TAG?[ORDER_TAG,tag[1],JSON.stringify(old)]:tag)},seller).catch(()=>{});
 assert.equal(a.book.state().find(value=>value.id===order.id).deliveryCost.price,'5');
 const basket=[{listing:priced('12','lamp'),quantity:1}];
 assert.equal((await a.book.request(priced('5'),{fulfillment:'merchant-delivery',basket})).deliveryCost.price,'12');
 assert.equal((await a.book.request(priced('5'),{fulfillment:'pickup'})).deliveryCost,undefined);
 assert.equal((await a.book.request(listing,{fulfillment:'merchant-delivery'})).deliveryCost,undefined);
});

test('a courier’s taps carry the route and the goods order along, and a declined job frees the order',async()=>{
 const a=await book(buyer),b=await book(seller),c=await book(courier),pass=async(from,to,fromKey)=>{for(const job of from.book.jobs().filter(job=>job.recipient===(to===a?buyer:to===b?seller:courier))){await to.book.receive(job.rumor,fromKey);await from.book.sent(job.id,job.recipient);}};
 const service={...listing,id:courier+':parcel',author:courier,title:'Parcel',category:'transport',tags:['parcel']},pickup={label:'Shop',address:'Shop counter'},home={label:'Delivery',address:'Home street 1'};
 const order=await a.book.request(listing,{fulfillment:'merchant-delivery',deliverTo:home});await pass(a,b,buyer);await b.book.update(order.id,{status:'accepted'});
 const at=(who,id)=>who.book.state().find(item=>item.id===id);
 const declined=await b.book.requestDelivery(order.id,service,home,pickup);await pass(b,c,seller);
 await assert.rejects(b.book.requestDelivery(order.id,service,home,pickup),/already been requested/);
 await c.book.update(declined.id,{status:'cancelled'});await pass(c,b,courier);assert.equal(await b.book.followDeliveries(),true);
 assert.equal(at(b,order.id).deliveryOrderId,undefined);assert.equal(at(b,order.id).pickupAuthorization,undefined);
 // The buyer’s address has no map point; the seller finds it to book the courier.
 const job=await b.book.requestDelivery(order.id,service,{...home,coordinates:[24.95,60.18]},pickup);await pass(b,c,seller);await c.book.update(job.id,{status:'accepted'});
 assert.deepEqual(at(c,job.id).shipment.stops.map(stop=>[stop.id,stop.address,stop.status]),[['pickup','Shop counter','pending'],['destination','Home street 1','pending']]);
 await pass(c,b,courier);assert.equal(await b.book.followDeliveries(),false);
 await c.book.update(job.id,{location:{stopId:'pickup',coordinates:[24.93,60.16]}});
 await c.book.update(job.id,{status:'in-transit'});assert.equal(at(c,job.id).shipment.stops[0].status,'completed');
 // Whoever sets off is still where they just were.
 for(const who of [c,b]){const {location}=(await pass(c,b,courier),at(who,job.id).shipment);assert.deepEqual([location.coordinates,location.stopId],[[24.93,60.16],'destination']);}
 await c.book.update(job.id,{location:null});
 await pass(c,b,courier);await b.book.followDeliveries();await pass(b,a,seller);assert.equal(at(a,order.id).status,'in-transit');
 // Whoever waits at home follows the parcel until the courier stops sharing.
 const share=async location=>{
  await c.book.update(job.id,{location});await pass(c,b,courier);assert.equal(await b.book.followDeliveries(),true);
  await pass(b,a,seller);assert.equal(await b.book.followDeliveries(),false,'each position is passed on once');return at(a,order.id).shipment.location;
 };
 const seen=await share({stopId:'destination',coordinates:[24.94,60.17]});assert.deepEqual([seen.coordinates,seen.stopId,seen.courierPubkey,seen.destination],[[24.94,60.17],'deliver-to',seller,[24.95,60.18]]);
 assert.equal(await share(null),undefined);
 await c.book.update(job.id,{status:'delivered'});assert(at(c,job.id).shipment.stops.every(stop=>stop.status==='completed'));
 await pass(c,b,courier);await b.book.followDeliveries();assert.equal(await b.book.followDeliveries(),false,'repeating it changes nothing');await pass(b,a,seller);assert.equal(at(a,order.id).status,'delivered');
});

test('a courier who cancels on the way hands the order back to be sent again, whoever booked them',async()=>{
 const secret=generateSecretKey(),courier=getPublicKey(secret),handoffKeys={deviceSecret:()=>new Uint8Array(32).fill(7),accountSigner:()=>event=>finalizeEvent(event,secret)};
 const service={...listing,id:courier+':parcel',author:courier,title:'Parcel',category:'transport',tags:['parcel']},pickup={label:'Shop',address:'Shop counter'},home={label:'Delivery',address:'Home street 1'};
 const keyOf={buyer,seller,courier},step=(who,id)=>{const all=who.book.state(),order=all.find(item=>item.id===id);return orderNextStep({...order,courierDeclined:all.some(job=>job.sourceOrderId===id&&job.status==='cancelled')},order.role)?.key;};
 const at=(who,id)=>who.book.state().find(item=>item.id===id);
 const start=async mode=>{
  const who={buyer:await book(buyer),seller:await book(seller),courier:await book(courier,{handoffKeys})};
  const pass=async(from,to)=>{for(const job of who[from].book.jobs().filter(job=>job.recipient===keyOf[to])){await who[to].book.receive(job.rumor,keyOf[from]);await who[from].book.sent(job.id,job.recipient);}};
  const organizer=mode==='merchant-delivery'?'seller':'buyer',other=organizer==='seller'?'buyer':'seller';
  const {id}=await who.buyer.book.request(listing,{fulfillment:mode,...(organizer==='seller'?{deliverTo:home}:{})});await pass('buyer','seller');await who.seller.book.update(id,{status:'accepted'});
  if(organizer==='buyer')await who.seller.book.update(id,{shipment:{stops:[{id:'counter',...pickup}]}});
  await pass('seller','buyer');
  const hire=async()=>{const job=await who[organizer].book.requestDelivery(id,service,home,organizer==='seller'?pickup:undefined);await pass(organizer,'courier');await pass(organizer,other);await who.courier.book.update(job.id,{status:'accepted'});await pass('courier',organizer);await who[organizer].book.followDeliveries();return job.id;};
  return {who,pass,organizer,other,id,hire,job:await hire()};
 };
 // Checking the courier's code at the counter also moves the courier's own page on.
 for(const mode of ['merchant-delivery','buyer-courier']){
  const {who,pass,organizer,id,job}=await start(mode);
  assert.equal(await who[organizer].book.followDeliveries(),false,'nothing has been handed over yet');
  await who.seller.book.checkHandoff(id,'pickup',await who.courier.book.showHandoff(job,'pickup'));
  await who.seller.book.followDeliveries();await pass('seller','buyer');await who[organizer].book.followDeliveries();await pass(organizer,'courier');
  assert.equal(at(who.courier,job).status,'in-transit',mode);await who.courier.book.followDeliveries();
  assert.deepEqual([step(who.courier,job),...at(who.courier,job).shipment.stops.map(stop=>stop.status)],['job-deliver','completed','pending'],mode);
  assert.equal(await who.courier.book.followDeliveries(),false,'said once');
  await pass('courier',organizer);assert.equal(await who[organizer].book.followDeliveries(),false);assert.equal(at(who[organizer],job).shipment.stops[0].status,'completed');
 }
 for(const mode of ['merchant-delivery','buyer-courier']){
  const {who,pass,organizer,other,id,hire,job}=await start(mode);
  await who.seller.book.update(id,{status:'in-transit'});await pass('seller','buyer');assert.equal(at(who.buyer,id).status,'in-transit');
  await who.courier.book.update(job,{status:'cancelled'});await pass('courier',organizer);assert.equal(await who[organizer].book.followDeliveries(),true);await pass(organizer,other);
  for(const side of ['buyer','seller'])assert.deepEqual([at(who[side],id).status,at(who[side],id).stranded,at(who[side],id).pickupAuthorization,at(who[side],id).deliveryOrderId],['accepted',true,undefined,undefined],`${mode} ${side}`);
  assert.deepEqual([step(who.buyer,id),step(who.seller,id)],organizer==='seller'?['wait-courier-left','courier-left']:['courier-left-buyer','wait-courier-left-seller']);
  // The next courier takes it on, and nobody asks about the parcel any more.
  await hire();for(const side of ['buyer','seller'])assert.equal(at(who[side],id).stranded,undefined);
  await who.seller.book.update(id,{status:'in-transit'});await pass('seller','buyer');
  for(const side of ['buyer','seller'])assert.equal(at(who[side],id).status,'in-transit');
 }
 // Without another courier the seller brings it, or whoever cancels hears that it is still out there.
 for(const [status,left] of [['in-transit',undefined],['cancelled',true]]){
  const {who,pass,id,job}=await start('merchant-delivery');
  await who.seller.book.update(id,{status:'in-transit'});await pass('seller','buyer');await who.courier.book.update(job,{status:'cancelled'});await pass('courier','seller');await who.seller.book.followDeliveries();
  await pass('seller','buyer');const from=status==='cancelled'?'buyer':'seller',to=from==='buyer'?'seller':'buyer';
  await who[from].book.update(id,{status});await pass(from,to);
  for(const side of ['buyer','seller'])assert.deepEqual([at(who[side],id).status,at(who[side],id).stranded,at(who[side],id).left],[status,left,left]);
 }
 // The buyer's courier drops out before the seller's word that it left arrives: that word was about them.
 const late=await start('buyer-courier');
 await late.who.seller.book.update(late.id,{status:'in-transit'});
 await late.who.courier.book.update(late.job,{status:'cancelled'});await late.pass('courier','buyer');await late.who.buyer.book.followDeliveries();
 await late.pass('seller','buyer');assert.equal(at(late.who.buyer,late.id).status,'accepted');
 await late.pass('buyer','seller');assert.deepEqual([at(late.who.seller,late.id).status,at(late.who.seller,late.id).stranded],['accepted',true]);
 await late.who.seller.book.update(late.id,{status:'in-transit'});await late.pass('seller','buyer');assert.equal(at(late.who.buyer,late.id).status,'in-transit','now the seller brings it');
 // A buyer who missed everything in between still ends up where the seller is.
 const missed=await start('merchant-delivery');
 await missed.who.seller.book.update(missed.id,{status:'in-transit'});await missed.pass('seller','buyer');
 await missed.who.courier.book.update(missed.job,{status:'cancelled'});await missed.pass('courier','seller');await missed.who.seller.book.followDeliveries();
 await missed.hire();for(const job of missed.who.seller.book.jobs())await missed.who.seller.book.sent(job.id,job.recipient);
 await missed.who.seller.book.update(missed.id,{status:'in-transit'});
 const last=rumorFor(missed.who.seller.book,'status',buyer);assert(await missed.who.buyer.book.receive(last,seller));
 assert.deepEqual([at(missed.who.buyer,missed.id).status,at(missed.who.buyer,missed.id).stranded],['in-transit',undefined]);
});

test('a cancelled order calls off its courier, unless they already have it',async()=>{
 const service={...listing,id:courier+':parcel',author:courier,title:'Parcel',category:'transport',tags:['parcel']},pickup={label:'Shop',address:'Shop counter'},home={label:'Delivery',address:'Home street 1'};
 for(const [stage,after] of [['requested','cancelled'],['accepted','cancelled'],['in-transit','in-transit']]){
  const a=await book(buyer),b=await book(seller),c=await book(courier),pass=async(from,to,fromKey)=>{for(const job of from.book.jobs().filter(job=>job.recipient===(to===a?buyer:to===b?seller:courier))){await to.book.receive(job.rumor,fromKey);await from.book.sent(job.id,job.recipient);}};
  const at=(who,id)=>who.book.state().find(item=>item.id===id);
  const order=await a.book.request(listing,{fulfillment:'merchant-delivery',deliverTo:home});await pass(a,b,buyer);await b.book.update(order.id,{status:'accepted'});await pass(b,a,seller);
  const job=await b.book.requestDelivery(order.id,service,home,pickup);await pass(b,c,seller);
  for(const status of ['accepted','in-transit'].slice(0,['requested','accepted','in-transit'].indexOf(stage)))await c.book.update(job.id,{status});
  await pass(c,b,courier);await a.book.update(order.id,{status:'cancelled'});await pass(a,b,buyer);
  assert.equal(await b.book.followDeliveries(),after==='cancelled');assert.equal(await b.book.followDeliveries(),false,'said once');
  await pass(b,c,seller);assert.equal(at(c,job.id).status,after);assert.equal(at(b,order.id).deliveryOrderId,job.id);
 }
});

test('a courier’s arrival reaches a protected order, whose money still waits; buyers who book the courier say it themselves',async()=>{
 const a=await book(buyer),b=await book(seller),c=await book(courier),pass=async(from,to,fromKey,key)=>{for(const job of from.book.jobs().filter(job=>job.recipient===key)){await to.book.receive(job.rumor,fromKey);await from.book.sent(job.id,job.recipient);}};
 const service={...listing,id:courier+':parcel',author:courier,title:'Parcel',category:'transport',tags:['parcel']},pickup={label:'Shop',address:'Shop counter'},home={label:'Delivery',address:'Home street 1'};
 const at=(who,id)=>who.book.state().find(item=>item.id===id);
 for(const mode of ['merchant-delivery','buyer-courier']){
  const escrow=mode==='merchant-delivery',goods=escrow?{...listing,escrow:{trade:'goods'}}:listing,organizer=escrow?b:a,key=escrow?seller:buyer;
  const order=await a.book.request(goods,{fulfillment:mode,...(escrow?{escrowTradeId:'e'.repeat(64),escrowProvider:outsider}:{})});await pass(a,b,buyer,seller);await b.book.update(order.id,{status:'accepted'});
  if(!escrow)await b.book.update(order.id,{shipment:{stops:[{id:'counter',...pickup}]}});await pass(b,a,seller,buyer);
  const job=await organizer.book.requestDelivery(order.id,service,home,escrow?pickup:undefined);await pass(organizer,c,key,courier);
  await c.book.update(job.id,{status:'accepted'});await c.book.update(job.id,{status:'delivered'});await pass(c,organizer,courier,key);await organizer.book.followDeliveries();
  assert.equal(at(organizer,order.id).status,escrow?'delivered':'accepted');
 }
});

test('fulfillment can be chosen only for physical goods, including every item in a basket',async()=>{
  const a=await book(buyer);
  for(const patch of [{category:' Services '},{category:'digital'},{tags:['courier']},{category:'transport',escrow:{trade:'goods'}}]){
    const other={...listing,...patch,id:seller+':other'};
    assert.throws(()=>a.book.request(other,{fulfillment:'pickup'}),/physical goods/);
    assert.throws(()=>a.book.request(listing,{fulfillment:'merchant-delivery',basket:[{listing:other,quantity:1}]}),/physical goods/);
  }
  assert.equal((await a.book.request({...listing,category:'services',escrow:{trade:'goods'}},{fulfillment:'pickup'})).fulfillment,'pickup');
});

test('unsolicited order and pending floods are bounded without blocking legitimate orders, and snapshot pickup cannot self-assign',async()=>{
  let clock=1800000000;
  const victim=await book(seller,{now:()=>clock});
  const spammer='9'.repeat(64);
  const spamListing={...listing,id:`${seller}:item`,author:seller};
  // Flood 10 unsolicited requests from one spammer: capped per peer (4) and evicts oldest.
  for(let i=0;i<10;i++){
    const attacker=await book(spammer,{now:()=>clock+i});
    await attacker.book.request(spamListing,{note:`spam-${i}`});
    await victim.book.receive(rumorFor(attacker.book,'request'),spammer);
  }
  assert.equal(victim.book.state().length,4);
  // Snapshot echo cannot bypass pickupAuthorization independent-courier check.
  const {a,b,id}=await privatePickup();
  await a.book.update(id,{status:'cancelled'});
  const evt=eventFor(a.book,'status');
  evt.snapshot.pickupAuthorization={courierPubkey:buyer,reference:'self-pickup'};
  assert.throws(()=>applyOrderEnvelope({order:b.book.state()[0],clocks:{},archived:false},evt,buyer,seller,clock),/independent delivery/);
  // Credentialed order image URLs are rejected.
  const badImg={...evt.snapshot,items:[{...evt.snapshot.items[0],image:'https://user:pass@evil.example/a.jpg'}]};
  const imgEvt={...evt,snapshot:badImg};delete imgEvt.snapshot.pickupAuthorization;
  assert.throws(()=>applyOrderEnvelope({order:b.book.state()[0],clocks:{},archived:false},imgEvt,buyer,seller,clock),/photo/);
  // Out-of-order pending queue is bounded per peer and expires via prune().
  const buyerBook=await book(buyer,{now:()=>clock});
  for(let i=0;i<15;i++){
    const fakeId=`${buyer}:00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
    const snap={id:fakeId,buyer,seller:spammer,items:[{id:`${spammer}:x`,title:'X',price:'1',currency:'EUR',quantity:1}],note:'',status:'accepted',createdAt:clock,updatedAt:clock,shipment:{stops:[]},routeId:''};
    const fakeEnv={v:1,id:fakeId,opId:crypto.randomUUID(),seq:1,at:clock,action:'status',payload:{status:'accepted'},snapshot:snap};
    const rumor={kind:14,pubkey:device,created_at:clock,content:'x',tags:[[ORDER_TAG,'1',JSON.stringify(fakeEnv)]],id:'0'.repeat(64)};
    await buyerBook.book.receive(rumor,spammer);
  }
  const storedBefore=await buyerBook.vault.get('market/orders/v1');
  assert.equal(storedBefore.pending.length,8);
  clock+=8*86400;
  await buyerBook.book.prune();
  const storedAfter=await buyerBook.vault.get('market/orders/v1');
  assert.equal(storedAfter.pending.length,0);
});

test('a shop that ends its courier’s job itself moves the sale on at once, for the buyer too',{timeout:45000},async t=>{
  const bus=relay(),a=app(bus),m=app(bus),c=app(bus),apps=[a,m,c];t.after(async()=>{for(const x of apps)await x.destroy()});
  for(const x of apps)await x.createAccount();await waitFor(()=>apps.every(x=>x.state().canSend));
  const shop=m.state().ownerPubkey,courier=c.state().ownerPubkey,view=(client,id)=>client.state().orders.find(o=>o.id===id);
  const sale=await a.requestOrder({...listing,side:'offer',author:shop,id:shop+':lamp'},{fulfillment:'merchant-delivery',deliverTo:{label:'Home',address:'Synthetic home'}});
  await waitFor(()=>view(m,sale.id));await m.updateOrder(sale.id,{status:'accepted'});
  const job=await m.requestDelivery(sale.id,{...listing,side:'offer',category:'transport',tags:['parcel'],title:'Synthetic delivery',author:courier,id:courier+':delivery'},{label:'Home',address:'Synthetic home'},{label:'Shop',address:'Synthetic shop'});
  await waitFor(()=>view(c,job.id));await c.updateOrder(job.id,{status:'accepted'});await waitFor(()=>view(m,job.id).status==='accepted');
  await m.updateOrder(job.id,{status:'delivered'});
  await waitFor(()=>view(m,sale.id).status==='delivered'&&view(a,sale.id).status==='delivered');
});
test('buyer-arranged pickup shares a two-signature receipt over fresh merchant/courier sessions without creating receipt chats',{timeout:45000},async t=>{
  const bus=relay(),a=app(bus),m=app(bus),c=app(bus),apps=[a,m,c];t.after(async()=>{for(const x of apps)await x.destroy()});
  for(const x of apps)await x.createAccount();await waitFor(()=>apps.every(x=>x.state().canSend));
  const merchant=m.state().ownerPubkey,courier=c.state().ownerPubkey;
  const view=(client,id)=>client.state().orders.find(o=>o.id===id);
  const product=await a.requestOrder({...listing,side:'offer',author:merchant,id:merchant+':lamp'},{fulfillment:'buyer-courier',note:'Private product note'});
  await waitFor(()=>view(m,product.id));await m.updateOrder(product.id,{status:'accepted'});
  await waitFor(()=>view(a,product.id).status==='accepted');
  await m.updateOrder(product.id,{shipment:{stops:[{id:'counter',label:'Store',address:'Synthetic pickup'}]}});
  await waitFor(()=>view(a,product.id).shipment.stops.length);
  const delivery=await a.requestDelivery(product.id,{...listing,side:'offer',category:'transport',tags:['parcel'],title:'Synthetic delivery',author:courier,id:courier+':delivery'},{label:'Customer',address:'Synthetic address'});
  await waitFor(()=>view(c,delivery.id)&&view(m,product.id).pickupAuthorization);
  await c.updateOrder(delivery.id,{status:'accepted'});
  await c.acknowledgeOrderPickup(delivery.id);
  await waitFor(()=>view(m,product.id).pickupReceipt?.state==='awaiting-confirmation');
  await m.confirmOrderPickup(product.id);
  await waitFor(()=>view(a,product.id).pickupReceipt?.state==='confirmed' && view(c,delivery.id).pickupReceipt?.state==='confirmed');
  assert.equal(await a.showPickupReceipt(product.id),await c.showPickupReceipt(delivery.id));
  await waitFor(()=>view(a,product.id).status==='in-transit'&&view(a,delivery.id).status==='in-transit');assert.equal(view(a,product.id).payment,undefined);
  assert(!c.state().orders.some(o=>o.id===product.id));
  assert(![m,c].some(x=>x.state().conversations.some(chat=>chat.pubkey===(x===m?courier:merchant) && chat.messages.length)));
  assert(!JSON.stringify(bus.frames).includes('iris-market/pickup-'));
});
