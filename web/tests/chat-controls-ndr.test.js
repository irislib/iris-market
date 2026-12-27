import test from 'node:test';
import assert from 'node:assert/strict';
import {matchFilters} from 'nostr-tools';
import {verifyCleanEvent,warmupEventVerifier} from '../src/verified-event.ts';
import {createMessaging} from '../src/messaging/client.ts';
import {createVault} from '../src/messaging/vault.ts';
import {orderContext} from '../src/message-context.ts';
await warmupEventVerifier();
function memory(){let row;return{read:async()=>structuredClone(row),write:async(next,expected)=>{if((row?.version??0)!==expected)throw Error('conflict');row=structuredClone(next);}};}
function relay(){const events=new Map(),subscriptions=new Set(),frames=[];return{frames,factory:()=>{const own=new Set();let closed=false;return{subscribe(filters,{onEvent}){const sub={filters,onEvent};subscriptions.add(sub);own.add(sub);queueMicrotask(()=>{if(!closed)for(const event of events.values())if(matchFilters(filters,event))onEvent(structuredClone(event));});return{close(){subscriptions.delete(sub);own.delete(sub);}};},async query(filters){return{events:[...events.values()].filter(event=>matchFilters(filters,event)),complete:true,sources:[]};},async publish(event){assert(verifyCleanEvent(event));frames.push(structuredClone(event));events.set(event.id,structuredClone(event));for(const sub of subscriptions)if(matchFilters(sub.filters,event))queueMicrotask(()=>sub.onEvent(structuredClone(event)));return{remoteAccepted:true};},close(){closed=true;for(const sub of own)subscriptions.delete(sub);own.clear();}};}};}
const realNow=Date.now;
const wait=async predicate=>{const until=realNow()+12000;while(!predicate()){if(realNow()>until)throw Error('Timed out');await new Promise(resolve=>setTimeout(resolve,5));}};
test('real NDR exchanges delivered/seen and replacement reactions privately and survives account restore',async t=>{
 const bus=relay(),aStore=memory(),bStore=memory();const make=store=>createMessaging({vault:createVault({backend:store}),getRelays:()=>['wss://fixture.invalid'],transportFactory:bus.factory});const a=make(aStore),b=make(bStore);t.after(async()=>{await a.destroy();await b.destroy();});
 await a.createAccount();await b.createAccount();await wait(()=>a.state().canSend&&b.state().canSend);const alice=a.state().ownerPubkey,bob=b.state().ownerPubkey;
 const message=await a.send(bob,'Private reaction target');const aMessage=()=>a.state().conversations.find(c=>c.pubkey===bob)?.messages.find(m=>m.id===message);
 await wait(()=>aMessage()?.delivery==='delivered');await b.markSeen(alice,[message]);await wait(()=>aMessage()?.delivery==='seen');
 await b.react(alice,message,'👍');await wait(()=>aMessage()?.reactions?.[0]?.emoji==='👍');await b.react(alice,message,'❤️');await wait(()=>aMessage()?.reactions?.[0]?.emoji==='❤️');await b.react(alice,message,'❤️');await wait(()=>aMessage()?.reactions?.length===0);
 await a.lock();await a.unlock();await wait(()=>a.state().canSend);assert.equal(aMessage().delivery,'seen');assert.deepEqual(aMessage().reactions,[]);
 assert(bus.frames.every(event=>![7,14,15].includes(event.kind)));
 const privateEvents=bus.frames.filter(event=>[1059,1060].includes(event.kind));assert(privateEvents.length>0);assert(!JSON.stringify(privateEvents).includes('Private reaction target'));assert(!JSON.stringify(privateEvents).includes('❤️'));assert(privateEvents.every(event=>!event.tags.some(tag=>tag[0]==='p'&&[alice,bob].includes(tag[1]))));
 await b.setReceiptPreferences({delivered:false,seen:false});const second=await a.send(bob,'No receipts');await wait(()=>b.state().conversations.find(c=>c.pubkey===alice)?.messages.some(m=>m.id===second));await b.markSeen(alice,[second]);await new Promise(resolve=>setTimeout(resolve,30));assert.equal(a.state().conversations.find(c=>c.pubkey===bob).messages.find(m=>m.id===second).delivery,'sent');
});

test('actual NDR same-second batch and identical messages retain monotonic millisecond order across restore',async t=>{
 const bus=relay(),aStore=memory(),bStore=memory(),make=store=>createMessaging({vault:createVault({backend:store}),getRelays:()=>['wss://fixture.invalid'],transportFactory:bus.factory}),a=make(aStore),b=make(bStore);
 t.after(async()=>{await a.destroy();await b.destroy();});await a.createAccount();await b.createAccount();await wait(()=>a.state().canSend&&b.state().canSend);await b.setReceiptPreferences({delivered:false,seen:false});const alice=a.state().ownerPubkey,bob=b.state().ownerPubkey;
 const originalNow=Date.now,fixed=originalNow();const ids=[];
 try{Date.now=()=>fixed;for(let index=1;index<=35;index++)ids.push(await a.send(bob,`Batch ${index}`));ids.push(await a.send(bob,'Identical message'));ids.push(await a.send(bob,'Identical message'));}finally{Date.now=originalNow;}
 const own=()=>a.state().conversations.find(c=>c.pubkey===bob)?.messages||[],incoming=()=>b.state().conversations.find(c=>c.pubkey===alice)?.messages||[];
 await wait(()=>incoming().length===37);assert.equal(new Set(ids).size,37);assert.deepEqual(own().map(m=>m.id),ids);assert.deepEqual(incoming().map(m=>m.id),ids);assert(own().every((message,index)=>index===0||message.createdAtMs>own()[index-1].createdAtMs));
 await b.lock();await b.unlock();assert.deepEqual(incoming().map(m=>m.id),ids);assert(incoming().every(m=>typeof m.createdAtMs==='number'));
});

test('three profiles privately match pending entries through encrypted delivery after helper restart',async t=>{
  const bus=relay();
  const make=()=>createMessaging({vault:createVault({backend:memory()}),getRelays:()=>['wss://fixture.invalid'],transportFactory:bus.factory});
  const [buyer,seller,helper]=[make(),make(),make()];
  const profiles=[buyer,seller,helper];
  t.after(async()=>{for(const profile of profiles)await profile.destroy();});
  for(const profile of profiles)await profile.createAccount();
  await wait(()=>profiles.every(p=>p.state().canSend));
  for(const profile of profiles)await profile.privateMatch({op:'enable',enabled:true});
  const helperId=helper.state().ownerPubkey,buyerId=buyer.state().ownerPubkey,sellerId=seller.state().ownerPubkey;
  await buyer.privateMatch({op:'share',helper:helperId,side:'request',summary:'Seeking a cargo bike'});
  await seller.privateMatch({op:'share',helper:helperId,side:'offer',summary:'Spare cargo bike'});
  await wait(()=>Object.keys(helper.privateMatchView().received).length===2);
  await helper.lock();await helper.unlock();await wait(()=>helper.state().canSend);
  const entries=Object.keys(helper.privateMatchView().received);
  await helper.privateMatch({op:'suggest',left:entries[0],right:entries[1]});
  const [proposal]=Object.keys(helper.privateMatchView().pairs);
  await wait(()=>profiles.slice(0,2).every(p=>p.privateMatchView().interests[proposal]));
  await buyer.privateMatch({op:'vote',proposal,accept:true});
  await wait(()=>helper.privateMatchView().pairs[proposal].votes.includes(true));
  await assert.rejects(helper.privateMatch({op:'introduce',proposal}));
  await seller.privateMatch({op:'vote',proposal,accept:true});
  await wait(()=>helper.privateMatchView().pairs[proposal].votes.every(v=>v===true));
  await helper.privateMatch({op:'introduce',proposal});
  // Each person meets a per-match alias, never the other's account.
  const chat='match:'+proposal,people=[buyer,seller];
  await wait(()=>people.every(p=>p.privateMatchView().interests[proposal]?.chat===chat&&p.privateMatchChats()[0]?.connected));
  for(const p of people)assert.equal(p.privateMatchView().interests[proposal].contact,null);
  await seller.privateMatchSend(chat,'Still available');
  await wait(()=>buyer.privateMatchChats()[0].messages.some(m=>m.text==='Still available'));
  await buyer.privateMatchSend(chat,'Wonderful, thanks');
  await wait(()=>seller.privateMatchChats()[0].messages.some(m=>m.text==='Wonderful, thanks'&&!m.mine));
  await wait(()=>people.every(p=>p.privateMatchChats()[0].messages.every(m=>!m.mine||m.delivery==='sent')));
  for(const [me,other] of [[buyer,sellerId],[seller,buyerId]])
    assert(!JSON.stringify({state:me.state(),view:me.privateMatchView(),chats:me.privateMatchChats()}).includes(other));
  assert(bus.frames.every(e=>![14,30402,38383].includes(e.kind)));
  const encrypted=bus.frames.filter(e=>[1059,1060].includes(e.kind));
  assert(encrypted.length>0);
  for(const secret of ['cargo bike','Still available','Wonderful'])assert(!JSON.stringify(bus.frames).includes(secret));
  assert(bus.frames.filter(e=>[1059,1060].includes(e.kind)).every(e=>![buyerId,sellerId,helperId].includes(e.pubkey)));
  // An explicit reveal is signed by the profile key and verified by the other side.
  await buyer.privateMatch({op:'reveal',proposal});
  await wait(()=>seller.privateMatchView().interests[proposal].revealed===buyerId);
  assert.equal(buyer.privateMatchView().interests[proposal].shared_profile,true);
  assert.equal(seller.privateMatchView().interests[proposal].revealed,buyerId);
  assert.equal(buyer.privateMatchView().interests[proposal].revealed,null);
  assert(!JSON.stringify(bus.frames.filter(e=>[1059,1060].includes(e.kind))).includes(buyerId),'the reveal stays inside the encrypted chat');
  assert(encrypted.every(e=>!e.tags.some(([tag,key])=>tag==='p'&&[buyerId,sellerId,helperId].includes(key))));
});

test('a payment code counts once, however often and about whichever order it is sent',async t=>{
  const bus=relay(),make=()=>createMessaging({vault:createVault({backend:memory()}),getRelays:()=>['wss://fixture.invalid'],transportFactory:bus.factory}),a=make(),b=make();
  t.after(async()=>{await a.destroy();await b.destroy();});
  await a.createAccount();await b.createAccount();await wait(()=>a.state().canSend&&b.state().canSend);
  const alice=a.state().ownerPubkey,bob=b.state().ownerPubkey,code='cashuBsyntheticForTests',other='cashuBanotherForTests';
  const orders=[];
  for(const title of ['Lamp','Chair'])orders.push(orderContext((await a.requestOrder({id:bob+':'+title.toLowerCase(),author:bob,title,price:'10',currency:'EUR',side:'offer',status:'active'})).id));
  const got=()=>(b.state().conversations.find(c=>c.pubkey===alice)?.messages??[]).filter(m=>m.text.includes('cashuB')),money=()=>got().map(m=>[m.money,m.came]);
  await wait(()=>b.state().orders?.length===2);
  await a.send(bob,code,orders[0]);await wait(()=>got().length===1);
  await b.foundMoney(code,'kept','19',orders[0].order_id);assert.deepEqual(money(),[['kept','19']]);
  await a.send(bob,'Again: '+code,orders[1]);await wait(()=>got().length===2);
  assert.deepEqual(money(),[['kept','19'],['gone',undefined]],'the second order is not paid with it');
  await b.foundMoney(code,'gone');await b.foundMoney(code,'kept','19',orders[1].order_id);
  assert.deepEqual(money(),[['kept','19'],['gone',undefined]]);
  // Both were there before anybody collected it: it came in for the order it was collected for.
  await a.send(bob,other,orders[0]);await a.send(bob,other,orders[1]);await wait(()=>got().length===4);
  await b.foundMoney(other,'kept','7',orders[1].order_id);assert.deepEqual(money().slice(2),[['gone',undefined],['kept','7']]);
  // The same coins in another order look like another code. A wallet that was restored elsewhere can send those.
  const {getEncodedToken}=await import('@cashu/cashu-ts'),coin=(letter,amount)=>({id:'009a1f293253e41e',amount,secret:letter.repeat(64),C:'02'+'ab'.repeat(32)}),write=proofs=>getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs});
  const one=write([coin('a',8),coin('b',2)]),turned=write([coin('b',2),coin('a',8)]);
  await a.send(bob,one,orders[0]);await a.send(bob,turned,orders[1]);await wait(()=>got().length===6);
  await b.foundMoney(one,'kept','9',orders[0].order_id);await b.foundMoney(turned,'kept','9',orders[1].order_id);
  assert.deepEqual(money().slice(4),[['kept','9'],['gone',undefined]],'the wallet has the coins, but only once');
  // Whoever takes their money back says so, and nobody has to guess who has it.
  const mine='cashuBtakenBackForTests',sent=()=>got().at(-1);
  await a.send(bob,mine,orders[0]);await wait(()=>got().length===7);assert.equal(sent().money,undefined);
  await a.foundMoney(mine,'kept','10');await wait(()=>sent().tookBack);
  assert.equal(sent().money,'gone');assert(b.state().orders.find(order=>order.id===orders[0].order_id).tookBack.buyer.includes(sent().id));
  // The chat says it too, a moment after the order does.
  const said=()=>b.state().conversations.find(c=>c.pubkey===alice).messages.filter(m=>m.text==='Took the money back.').length;
  await wait(()=>said()>0);
  await a.foundMoney(mine,'kept','10');assert.equal(a.state().orders.find(order=>order.id===orders[0].order_id).tookBack.buyer.length,1,'once is enough');
  await new Promise(done=>setTimeout(done,200));assert.equal(said(),1);
});

test('the first order reaches every device of a seller, also when their newest list of devices arrives late',async t=>{
  // Every version of the list stays on the servers, and a slow server can bring the older one first.
  const bus=relay(),held=[];
  let seller,lists=0,slow=true,skew=-2000;Date.now=()=>realNow()+skew;
  const make=(delayLate=false)=>createMessaging({vault:createVault({backend:memory()}),getRelays:()=>['wss://fixture.invalid'],transportFactory:()=>{const own=bus.factory();return{...own,
    subscribe:(filters,{onEvent})=>own.subscribe(filters,{onEvent:event=>delayLate&&slow&&event.kind===37368&&event.pubkey===seller&&lists++?held.push(()=>onEvent(event)):onEvent(event)})};}});
  const phone=make(),web=make(),buyer=make(true),orders=device=>device.state().orders?.length??0;
  t.after(async()=>{Date.now=realNow;for(const device of [phone,web,buyer])await device.destroy();});
  await phone.createAccount();await wait(()=>phone.state().canSend);seller=phone.state().ownerPubkey;const key=phone.exportKey(),phoneKey=phone.state().devicePubkey;
  // A list counts whole seconds, so the second one has to be newer.
  skew=0;await web.loginWithKey({key});await wait(()=>web.state().canSend);
  await wait(()=>bus.frames.some(e=>e.kind===30078&&e.pubkey===phoneKey));await phone.destroy();
  await buyer.createAccount();await wait(()=>buyer.state().canSend);lists=0;held.length=0;
  const before=bus.frames.length;
  await buyer.requestOrder({id:seller+':lamp',author:seller,title:'Lamp',price:'10',currency:'EUR',side:'offer',status:'active'});
  await wait(()=>bus.frames.slice(before).some(e=>e.kind===1059||e.kind===1060));
  await wait(()=>held.length);await new Promise(resolve=>setTimeout(resolve,50));assert.equal(orders(web),0,'only the older list is known');
  // The slow server answers now, and from here on in time.
  slow=false;while(held.length)held.shift()();
  await wait(()=>orders(web)===1&&web.state().conversations.length===1);
});

test('a list of devices that arrives while a message is still going out is not missed',async()=>{
  const {createLateDevices}=await import('../src/messaging/late-devices.ts'),rows=new Map(),out=[];
  const vault={get:async key=>structuredClone(rows.get(key)),put:async(key,value)=>rows.set(key,structuredClone(value)),del:async key=>rows.delete(key),list:async prefix=>[...rows.keys()].filter(key=>key.startsWith(prefix))};
  const devices=[{identityPubkey:'phone',createdAt:10},{identityPubkey:'web',createdAt:900}],rumor={id:'order',created_at:1000,kind:14,content:'',tags:[],pubkey:'me'};
  const late=createLateDevices({vault,now:()=>1000,devicesOf:()=>devices,current:()=>true,send:async(peer,message)=>{out.push([peer,message.id]);for(const device of devices)late.queued(message.id,device.identityPubkey);}});
  // Only the phone was known when this message went out, and nobody announces the newer list a second time.
  late.queued('order','phone');await late.check('seller');assert.deepEqual(out,[]);
  await late.sent('seller',rumor);assert.deepEqual(out,[['seller','order']]);
  await late.check('seller');assert.equal(out.length,1,'once');
});

test('messages from before a device joined never go to it by themselves',async()=>{
  const {createLateDevices}=await import('../src/messaging/late-devices.ts'),rows=new Map(),out=[];
  const vault={get:async key=>structuredClone(rows.get(key)),put:async(key,value)=>rows.set(key,structuredClone(value)),del:async key=>rows.delete(key),list:async prefix=>[...rows.keys()].filter(key=>key.startsWith(prefix))};
  let at=1000,devices=[{identityPubkey:'phone',createdAt:10}],allowed=true;const rumor=(id,created_at,tags=[])=>({id,created_at,kind:14,content:'',tags,pubkey:'me'});
  const open=()=>createLateDevices({vault,now:()=>at,devicesOf:peer=>peer==='seller'?devices:[],current:()=>allowed,send:async(peer,message)=>{out.push(message.id);for(const device of devices)late.queued(message.id,device.identityPubkey);}});
  let late=open();await late.load();
  late.queued('first','phone');await late.sent('seller',rumor('first',1000));await late.check('seller');assert.deepEqual(out,[]);
  devices=[...devices,{identityPubkey:'joined later',createdAt:1001}];await late.check('seller');assert.deepEqual(out,[],'it was not there yet');
  devices=[...devices,{identityPubkey:'web',createdAt:900}];await late.check('somebody else');assert.deepEqual(out,[]);
  allowed=false;await late.check('seller');assert.deepEqual(out,[],'cancelled meanwhile');allowed=true;
  // The page can be closed in between.
  late=open();await late.load();await late.check();assert.deepEqual(out,['first']);await late.check();assert.deepEqual(out,['first'],'once');
  for(const device of ['phone','web'])late.queued('brief',device);await late.sent('seller',rumor('brief',1000,[['expiration','1100']]));assert.equal(rows.size,2);
  at=1200;devices=[...devices,{identityPubkey:'tablet',createdAt:500}];await late.check();assert.deepEqual(out,['first','first']);assert.equal(rows.size,1,'a message that disappears is gone here, too');
  at+=24*60*60;await late.check();assert.equal(rows.size,0);
  for(let i=0;i<70;i++){at++;await late.sent('seller',rumor('m'+i,at));}assert.equal(rows.size,64);
});
