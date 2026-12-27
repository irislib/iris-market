import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { AppKeys } from 'nostr-double-ratchet';
import { createMessaging, canPublishToDevice } from '../src/messaging/client.ts';
import { createVault } from '../src/messaging/vault.ts';
import { prepareSignerAuthorization } from '../src/messaging/authorization.ts';
import { buildReviewDraft } from '../src/reviews.ts';
import { createProfileWithOptionalName } from '../src/profile-setup.ts';

function memoryBackend() {
  let row;
  return {read:async()=>structuredClone(row),write:async(value,expected)=>{if(expected!==undefined&&(row?.version??0)!==expected)throw new Error('Another writer');row=structuredClone(value);}};
}
function silentNetwork() {
  const calls=[];
  const pending=(kind,value,{signal}={})=>{calls.push({kind,value});return new Promise((_,reject)=>{if(signal?.aborted)reject(signal.reason);else signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});});};
  return {calls,factory:()=>({query:(filters,options)=>pending('query',filters,options),publish:(event,options)=>pending('publish',event,options),subscribe:()=>({close(){}}),close(){}})};
}
const waitFor=async predicate=>{const deadline=Date.now()+1500;while(!predicate()){if(Date.now()>deadline)throw new Error('Local state did not settle');await new Promise(resolve=>setTimeout(resolve,5));}};
const make=(vault,network)=>createMessaging({vault,getRelays:()=>['wss://silent.invalid'],transportFactory:network.factory});
const listing={kind:30402,created_at:1,tags:[['d','offline-listing'],['title','Bicycle']],content:'Available locally'};

test('a mistyped backup key is never repeated on screen',async t=>{
  const app=make(createVault({backend:memoryBackend()}),silentNetwork());t.after(()=>app.destroy());
  const key=nip19.nsecEncode(generateSecretKey()),swapped=key.slice(0,-1)+(key.endsWith('q')?'p':'q');
  for(const typed of [swapped,key.slice(0,-3),key+'q',swapped.toUpperCase(),key.slice(0,20)+' '+key.slice(20)]){
    const error=await app.loginWithKey({key:typed}).then(()=>assert.fail('accepted'),cause=>cause);
    assert.equal(error.message,'That key has a typing mistake. Copy it again.');
  }
  const other=await app.loginWithKey({key:nip19.npubEncode(getPublicKey(generateSecretKey()))}).catch(cause=>cause);
  assert.equal(other.message,'That’s not a backup key or 12 words. A key starts with nsec1.');
  assert.equal((await app.loginWithKey({key:` ${key.toUpperCase()} `})).status,'ready','the same key in capitals is the same key');
});

test('new profile, name, listing and conversation persist while every relay stays silent', {timeout:3000}, async t=>{
  const network=silentNetwork(),vault=createVault({backend:memoryBackend()}),app=make(vault,network);
  t.after(()=>app.destroy());
  const created=await app.createAccount();
  assert.equal(created.status,'ready');assert.equal(created.canSign,true);assert.equal(created.error,'');
  await app.updateProfile({name:'Taylor'});
  const receipt=await app.publishEvent(listing);
  assert.equal(receipt.delivery,'queued');assert.deepEqual(receipt.accepted,[]);
  const peer=getPublicKey(generateSecretKey());await app.open(peer);
  await waitFor(()=>app.state().canSend);
  const stored=await vault.get('market/account');
  assert.ok(stored.proof);assert.equal(stored.installed,true);
  assert.ok(await vault.get(`market/public/${stored.proof.id}`));
  assert.equal(app.state().displayName,'Taylor');
  assert.equal(network.calls.some(call=>call.kind==='query'&&call.value[0]?.kinds?.includes(37368)),false);
  await app.lock();const restored=await app.restore();
  assert.equal(restored.status,'ready');assert.equal(restored.canSign,true);assert.equal(restored.needsLogin,false);
  assert.equal(restored.ownerPubkey,created.ownerPubkey);assert.equal(restored.displayName,'Taylor');
  assert.ok(restored.conversations.some(chat=>chat.pubkey===peer));
  assert.equal(restored.pendingListings[0].id,receipt.event.id);
  restored.pendingListings[0].content='tampered view';
  assert.equal(app.state().pendingListings[0].content,receipt.event.content);
  assert.equal(JSON.parse(restored.profileEvent.content).name,'Taylor');
  assert.equal((await vault.get(`market/public/${receipt.event.id}`)).id,receipt.event.id);
  assert.equal(network.calls.some(call=>call.kind==='publish'&&[1059,1060].includes(call.value.kind)),false);
});

test('a browser closed halfway through its first sign-up can still send', {timeout:8000}, async t=>{
  const prefix='v1/device-manager/',own=async vault=>getPublicKey(Uint8Array.from((await vault.get('market/account')).deviceSecret));
  const ready=async()=>{const vault=createVault({backend:memoryBackend()}),app=make(vault,silentNetwork());await app.createAccount();await waitFor(()=>app.state().canSend);return {vault,app};};
  // Both halves of the key reach storage in one write, so there is no halfway.
  const vault=createVault({backend:memoryBackend()}),seen=[],putMany=vault.putMany,put=vault.put;
  vault.putMany=rows=>{seen.push(rows.map(([name])=>name).filter(name=>name.startsWith(prefix+'identity')));return putMany(rows);};
  vault.put=(name,value)=>{if(name.startsWith(prefix+'identity'))seen.push([name]);return put(name,value);};
  const app=make(vault,silentNetwork());t.after(()=>app.destroy());await app.createAccount();await waitFor(()=>app.state().canSend);
  assert.deepEqual(seen.filter(names=>names.length),[[prefix+'identity-public-key',prefix+'identity-private-key']]);
  // Half a key, or a whole one nobody approved, is what earlier versions could leave behind.
  for(const damage of [vault=>vault.del(prefix+'identity-private-key'),async vault=>{const other=generateSecretKey();await vault.putMany([[prefix+'identity-public-key',getPublicKey(other)],[prefix+'identity-private-key',Array.from(other)]]);}]){
    const before=await ready();await before.app.lock();await before.vault.unlock();await damage(before.vault);const invite=await before.vault.get(prefix+'invite');before.vault.lock();
    const after=make(before.vault,silentNetwork());t.after(()=>after.destroy());await after.restore();
    await waitFor(()=>after.state().chatStatus!==undefined&&!!after.state().devicePubkey);await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(after.state().devicePubkey,await own(before.vault));
    assert.equal(await before.vault.get(prefix+'identity-public-key'),await own(before.vault));assert.ok(invite);
  }
});

for(const hasPreparedProof of [false,true])test(`legacy incomplete local profile restores without discovery (${hasPreparedProof?'saved proof':'no proof'})`,{timeout:2000},async t=>{
  const key=generateSecretKey(),owner=getPublicKey(key),device=generateSecretKey(),network=silentNetwork(),vault=createVault({backend:memoryBackend()});
  const proof=hasPreparedProof?finalizeEvent(prepareSignerAuthorization(owner,getPublicKey(device),null),key):undefined;
  await vault.create({'market/account':{owner,mode:'local',installed:false,ownerSecret:Array.from(key),deviceSecret:Array.from(device),...(proof?{proof}:{})}});vault.lock();
  const app=make(vault,network);t.after(()=>app.destroy());
  const restored=await app.restore();
  assert.equal(restored.status,'ready');assert.equal(restored.canSign,true);assert.equal(restored.canSend,false);assert.equal(restored.needsLogin,false);assert.equal(restored.error,'');
  assert.equal(restored.devicePubkey,getPublicKey(device));assert.equal(app.exportKey(),nip19.nsecEncode(key));
  await app.updateProfile({name:'Already here'});
  const receipt=await app.publishEvent(listing);assert.equal(receipt.delivery,'queued');
  await app.lock();assert.equal((await app.restore()).displayName,'Already here');
  assert.equal((await vault.get(`market/public/${receipt.event.id}`)).id,receipt.event.id);
  assert.equal(network.calls.some(call=>call.kind==='publish'&&[1059,1060].includes(call.value.kind)),false);
});

test('queued public publication keeps its exact event across restart until acknowledged', {timeout:3000},async t=>{
  let accepted=false;const attempts=[];
  const network={factory:()=>({query:async()=>({events:[],complete:true,sources:[]}),subscribe:()=>({close(){}}),publish:async event=>{attempts.push(event.id);return {remoteAccepted:accepted};},close(){}})};
  const vault=createVault({backend:memoryBackend()}),app=make(vault,network);t.after(()=>app.destroy());
  await app.createAccount();const receipt=await app.publishEvent(listing);
  await waitFor(()=>attempts.includes(receipt.event.id));
  assert.ok(await vault.get(`market/public/${receipt.event.id}`));assert.equal(receipt.delivery,'queued');
  await app.lock();accepted=true;await app.restore();
  await waitFor(()=>app.state().pendingPublic===0);
  assert.equal(await vault.get(`market/public/${receipt.event.id}`),undefined);
  assert.ok(attempts.filter(id=>id===receipt.event.id).length>=2);
});

test('unknown or revoked destination devices never receive queued ciphertext',()=>{
  const owner='1'.repeat(64),device='2'.repeat(64),event={kind:1060,tags:[['v','2'],['header','sealed']]};
  const direct={recipientOwnerPubkey:owner,recipientDeviceOwnerPubkey:owner,recipientDevicePubkey:owner};
  const delegated={...direct,recipientDevicePubkey:device,createdAt:1};
  const records=new Map([[owner,{appKeysCreatedAt:0,devices:new Map([[owner,{activeSession:{}}],[device,{activeSession:{}}]])}]]);
  assert.equal(canPublishToDevice(event,direct,[],records),true);
  assert.equal(canPublishToDevice(event,direct,[]),false);
  assert.equal(canPublishToDevice(event,delegated,[],records),false);
  assert.equal(canPublishToDevice(event,delegated,[{ownerPubkey:owner,appKeys:new AppKeys([{identityPubkey:device,createdAt:1}])}]),true);
  assert.equal(canPublishToDevice(event,delegated,[{ownerPubkey:owner,appKeys:new AppKeys([])}]),false);
  assert.equal(canPublishToDevice(event,undefined,[],records),false);
  assert.equal(canPublishToDevice(event,direct,[{ownerPubkey:owner,appKeys:new AppKeys([])}],records),false);
  assert.equal(canPublishToDevice({...event,tags:[['p',owner]]},direct,[],records),false);
});

test('public review is durable before silent relays reply, isolated from private messages and restored exactly', {timeout:3000},async t=>{
  const backend=memoryBackend(),network=silentNetwork(),vault=createVault({backend}),app=make(vault,network);t.after(()=>app.destroy());
  const created=await app.createAccount(),target=getPublicKey(generateSecretKey());
  const draft=buildReviewDraft({target,author:created.ownerPubkey,rating:4,body:'Carefully packed.'});
  const receipt=await app.publishEvent(draft),id=receipt.event.id;
  assert.equal(receipt.delivery,'queued');assert.deepEqual(receipt.accepted,[]);
  assert.equal((await vault.get(`market/public/${id}`)).id,id);assert.equal(app.state().pendingReviews[0].id,id);
  assert.equal(JSON.stringify(await backend.read()).includes('Carefully packed.'),false);
  receipt.event.tags.find(tag=>tag[0]==='body')[1]='Mutated receipt';
  const view=app.state();view.pendingReviews[0].tags.find(tag=>tag[0]==='body')[1]='Mutated state';
  assert.equal(app.state().pendingReviews[0].tags.find(tag=>tag[0]==='body')[1],'Carefully packed.');
  assert.deepEqual(app.state().conversations,[]);assert.deepEqual(app.state().orders,[]);
  await app.lock();const restored=await app.restore();assert.equal(restored.pendingReviews[0].id,id);
  assert.equal(restored.pendingReviews[0].tags.find(tag=>tag[0]==='body')[1],'Carefully packed.');
  assert.deepEqual(restored.conversations,[]);assert.deepEqual(restored.orders,[]);
});

test('review allowlist rejects private payloads, forged signers and unsupported facts before queuing or signing', {timeout:3000},async t=>{
  const network=silentNetwork(),vault=createVault({backend:memoryBackend()}),app=make(vault,network);t.after(()=>app.destroy());
  const state=await app.createAccount(),key=nip19.decode(app.exportKey()).data,target=getPublicKey(generateSecretKey());
  const draft=buildReviewDraft({target,author:state.ownerPubkey,rating:5});
  for(const changed of [{...draft,content:'private message'},{...draft,tags:[...draft.tags,['shipment','private route']]},{...draft,kind:14},{...draft,kind:1059}]){
    await assert.rejects(app.publishSignedEvent(finalizeEvent(changed,key)),/Invalid public account event/);
  }
  await assert.rejects(app.publishSignedEvent(finalizeEvent(draft,generateSecretKey())),/Invalid public account event/);
  await assert.rejects(app.signEvent({...draft,tags:[...draft.tags,['location','60,24']]}),/Unsupported review fields/);
  assert.deepEqual(app.state().pendingReviews,[]);
  // A signed but unsupported record left in storage must not be re-published on restore.
  const invalid=finalizeEvent({...draft,content:'private message'},key);
  await vault.put(`market/public/${invalid.id}`,invalid);await app.lock();await app.restore();
  assert.deepEqual(app.state().pendingReviews,[]);assert.equal(network.calls.some(call=>call.kind==='publish'&&call.value.id===invalid.id),false);
});

test('delivery and listing persist as one local publication before relay work and survive reopening', {timeout:3000}, async t=>{
  const network=silentNetwork(),backend=memoryBackend(),vault=createVault({backend}),app=make(vault,network);t.after(()=>app.destroy());
  await app.createAccount();
  const option=await app.signEvent({kind:30406,created_at:Math.floor(Date.now()/1000),content:'',tags:[['d','post'],['title','Delivery'],['price','5','EUR'],['country','FI'],['service','standard']]});
  const item=await app.signEvent({...listing,tags:[...listing.tags,['shipping_option',`30406:${option.pubkey}:post`]]});
  const receipts=await app.publishSignedEvents([option,item]);assert.equal(receipts.length,2);assert(receipts.every(receipt=>receipt.delivery==='queued'));
  for(const event of [option,item])assert.equal((await vault.get(`market/public/${event.id}`)).id,event.id);
  await app.lock();await app.restore();assert.equal(app.state().pendingListings[0].id,item.id);assert.equal((await vault.get(`market/public/${option.id}`)).id,option.id);
  const invalid=await app.signEvent({...option,kind:30406,tags:[['d','invalid']]});
  await assert.rejects(app.publishSignedEvents([invalid,item]),/Invalid public account event/);
});

test('a failed atomic batch storage write leaves neither event locally queued',async()=>{
  const backend=memoryBackend(),vault=createVault({backend});await vault.create();
  const original=backend.write;backend.write=async()=>{throw Error('disk unavailable');};
  await assert.rejects(vault.putMany([['market/public/option',{id:'option'}],['market/public/item',{id:'item'}]]));
  assert.equal(await vault.get('market/public/option'),undefined);assert.equal(await vault.get('market/public/item'),undefined);
  backend.write=original;
});

test('background publication cannot see either delivery event before the whole pair is durable', {timeout:3000}, async t=>{
  const vault=createVault({backend:memoryBackend()}),save=vault.putMany.bind(vault);let pairDurable=false,observed=0;
  vault.putMany=async entries=>{await save(entries);if(entries.some(([,event])=>event.kind===30406)){assert.equal(entries.length,2);pairDurable=true;}};
  const app=createMessaging({vault,getRelays:()=>[],transportFactory:()=>({query:async()=>({events:[],complete:true}),publish:async event=>{if([30402,30406].includes(event.kind)){assert(pairDurable);observed++;}return {remoteAccepted:true,accepted:[]};},subscribe:()=>({close(){}}),close(){}})});t.after(()=>app.destroy());
  await app.createAccount();
  const option=await app.signEvent({kind:30406,created_at:Math.floor(Date.now()/1000),content:'',tags:[['d','atomic'],['title','Delivery'],['price','0','EUR'],['country','FI'],['service','standard']]});
  const item=await app.signEvent({...listing,tags:[...listing.tags,['shipping_option',`30406:${option.pubkey}:atomic`]]});
  await app.publishSignedEvents([option,item]);await waitFor(()=>observed===2);
});

for (const name of ['', ' \t\n ']) test(`optional name ${JSON.stringify(name)} creates no profile metadata`, {timeout:3000}, async t=>{
  const network=silentNetwork(),vault=createVault({backend:memoryBackend()}),app=make(vault,network);t.after(()=>app.destroy());
  let updates=0;const update=app.updateProfile.bind(app);app.updateProfile=value=>{updates++;return update(value);};
  await createProfileWithOptionalName(app,name);const owner=app.state().ownerPubkey;assert.ok(owner);assert.equal(updates,0);
  assert.equal(app.state().displayName,undefined);assert.equal(app.state().profileEvent,undefined);assert.equal(await vault.get('market/profile-patch'),undefined);
  const stored=await vault.get('market/account');assert.equal(stored.displayName,undefined);assert.equal(stored.profileEvent,undefined);
  await app.lock();const restored=await app.restore();assert.equal(restored.ownerPubkey,owner);assert.equal(restored.displayName,undefined);assert.equal(restored.profileEvent,undefined);
  assert.equal(network.calls.some(call=>call.kind==='publish'&&call.value.kind===0),false);
});

test('explicit optional name is trimmed and updates the new profile once', {timeout:3000}, async t=>{
  const network=silentNetwork(),vault=createVault({backend:memoryBackend()}),app=make(vault,network);t.after(()=>app.destroy());
  const updates=[];const update=app.updateProfile.bind(app);app.updateProfile=value=>{updates.push(value);return update(value);};
  await createProfileWithOptionalName(app,'  Alice  ');assert.deepEqual(updates,[{name:'Alice'}]);assert.equal(app.state().displayName,'Alice');
  await waitFor(()=>app.state().profileEvent);assert.equal(app.state().profileEvent.kind,0);assert.equal(JSON.parse(app.state().profileEvent.content).name,'Alice');
});

test('sending to a new contact returns a durable queued message while discovery is silent', {timeout:3000}, async t=>{
  const network=silentNetwork(),backend=memoryBackend(),app=make(createVault({backend}),network);
  t.after(()=>app.destroy());
  await app.createAccount();
  await waitFor(()=>app.state().canSend);
  const peer=getPublicKey(generateSecretKey());
  const id=await app.send(peer,'Can you deliver this?');
  const message=()=>app.state().conversations.find(chat=>chat.pubkey===peer)?.messages.find(item=>item.id===id);
  assert.equal(message()?.delivery,'queued');
  await app.lock();
  await app.restore();
  assert.equal(message()?.text,'Can you deliver this?');
  assert.equal(message()?.delivery,'queued');
});

test('a new device is reachable even when the page closed right after sign-up', {timeout:3000}, async t=>{
  // The approval and its place in the send queue are saved in one step.
  const silent=silentNetwork(),fresh=createVault({backend:memoryBackend()}),writes=[];
  const watched={...fresh,put:(key,value)=>{writes.push([key]);assert.ok(key!=='market/account'||!value.proof||writes.some(keys=>keys.includes(`market/public/${value.proof.id}`)),'approval saved without queueing it');return fresh.put(key,value);},
    putMany:rows=>{writes.push(rows.map(([key])=>key));return fresh.putMany(rows);}};
  const first=make(watched,silent);t.after(()=>first.destroy());
  await first.createAccount();await waitFor(()=>first.state().canSend);
  assert.ok(writes.some(keys=>keys.includes('market/account')&&keys.some(key=>key.startsWith('market/public/'))));
});

for(const [name,extra] of [['made here',{mode:'local',freshOwner:true}],['restored with its key',{mode:'local'}],['signed in elsewhere',{mode:'shared'}]])
test(`servers that lost a device list get it again: profile ${name}`, {timeout:3000}, async t=>{
  const key=generateSecretKey(),owner=getPublicKey(key),device=generateSecretKey(),published=[];
  const proof=finalizeEvent(prepareSignerAuthorization(owner,getPublicKey(device),null),key);
  const vault=createVault({backend:memoryBackend()});
  await vault.create({'market/account':{owner,installed:true,proof,...(extra.mode==='local'?{ownerSecret:Array.from(key)}:{}),deviceSecret:Array.from(device),...extra}});vault.lock();
  const network={factory:()=>({query:async()=>({events:[],complete:true,sources:[{complete:true}]}),subscribe:()=>({close(){}}),publish:async event=>{published.push(event.id);return {remoteAccepted:true};},close(){}})};
  const app=make(vault,network);t.after(()=>app.destroy());
  await app.restore();
  await waitFor(()=>app.state().canSend&&published.includes(proof.id));
});
