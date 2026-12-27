import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {generateSecretKey,getPublicKey} from 'nostr-tools';
import {createLockedFiles} from '../src/locked-files.ts';
import {createMessaging} from '../src/messaging/client.ts';
import {createServerCopy,readCopyText,readIndex} from '../src/messaging/server-copy.ts';
import {createVault} from '../src/messaging/vault.ts';
import {copyEntry,copySecret,newWords,profileSecret} from '../src/recovery-words.ts';

const shared=JSON.parse(readFileSync(new URL('../../shared/server-copy.json',import.meta.url),'utf8'));
const device=()=>getPublicKey(generateSecretKey());
function memoryBackend(){let row;return {read:async()=>structuredClone(row),write:async value=>{row=structuredClone(value);}};}
/** A file server, and a relay that keeps the newest note of each name. */
function servers(){
  const blocks=new Map(),notes=new Map(),log=[],net={blocks,notes,log,down:false};
  net.fetch=async(url,options={})=>{
    if(net.down)throw new TypeError('offline');
    const method=options.method??'GET',name=options.headers?.['X-SHA-256']??url.match(/[a-f0-9]{64}/)[0];
    const auth=options.headers?.Authorization&&JSON.parse(atob(options.headers.Authorization.slice(6)));
    log.push(`${method} ${name}`);
    if(method==='PUT'){assert(auth.tags.some(([tag,value])=>tag==='x'&&value===name));blocks.set(name,{owner:auth.pubkey,data:new Uint8Array(await options.body.arrayBuffer())});return new Response(null,{status:200});}
    assert.equal(method,'GET','nobody deletes files from a server');
    return blocks.has(name)?new Response(blocks.get(name).data):new Response(null,{status:404});
  };
  net.transport={
    query:async([filter])=>{log.push('query');return {events:[...notes.values()].filter(event=>filter.authors.includes(event.pubkey)&&(!filter['#d']||filter['#d'].includes(event.tags[0][1]))),complete:!net.down,sources:[{id:'one',complete:!net.down}]};},
    publish:async event=>{if(net.down)return {remoteAccepted:false};log.push('publish');const name=event.pubkey+event.tags[0][1];if(!(notes.get(name)?.created_at>=event.created_at))notes.set(name,event);return {remoteAccepted:true};},
    subscribe:()=>({close(){}}),close(){},dispatch:async()=>({remoteAccepted:false}),
  };
  net.files=sign=>createLockedFiles({upload:'https://files.test',media:'https://files.test'},net.fetch,sign);
  return net;
}
/** Records of one kind, as a device keeps them. */
function records(...texts){
  const kept=new Map(texts.map(text=>[text,{text}])),taken=[];
  return {kept,taken,list:()=>[...kept].map(([key,value])=>({key,at:1,value:()=>value})),read:value=>({key:value.text,at:1}),
    take:async(values,joined)=>{taken.push([values,joined]);for(const value of values)kept.set(value.text,value);return values.length;}};
}
async function open(net,words,own,sources,options={}){
  const vault=createVault({backend:memoryBackend()});await vault.create();
  const copy=createServerCopy({vault,words,device:own,madeHere:true,followed:()=>true,sources,transport:net.transport,openFiles:net.files,changed(){},check(){},soon:5,...options});
  await copy.load();return copy;
}
const until=async done=>{for(let tries=0;!done();tries++){assert(tries<400,'nothing happened');await new Promise(resolve=>setTimeout(resolve,5));}};

test('nothing goes online until somebody asks for it, and turning it off throws the key away',async t=>{
  const net=servers(),words=newWords(),own=device(),messages=records(...Array.from({length:40},(_,i)=>`message ${i}`)),copy=await open(net,words,own,{messages});t.after(()=>copy.close());
  copy.touch();await new Promise(resolve=>setTimeout(resolve,30));
  assert.deepEqual(net.log,[]);assert.equal(copy.view().on,false);
  await copy.set(true);
  assert(copy.view().savedAt&&!copy.view().failed);
  const files=net.blocks.size;assert(files>4&&files<=16);
  const me=getPublicKey(profileSecret(words));assert([...net.blocks.values()].every(({owner})=>owner===me),'a server can tell whose files to keep');
  assert([...net.notes.values()].every(note=>note.pubkey!==me&&!JSON.stringify(note).includes(me)),'but the note doesn’t say whose it is');
  const visible=JSON.stringify([...net.notes.values()])+[...net.blocks.values()].map(({data})=>new TextDecoder('latin1').decode(data)).join('');
  assert(!visible.includes('message 1'));assert(!visible.includes(own));
  net.log.length=0;messages.kept.set('one more',{text:'one more'});copy.touch();
  await until(()=>net.log.includes('publish'));
  await until(()=>!copy.view().saving);
  assert.equal(net.log.filter(line=>line.startsWith('PUT')).length,1,'one new message changes one file');
  net.log.length=0;copy.touch();await new Promise(resolve=>setTimeout(resolve,40));assert.deepEqual(net.log,[],'without news nobody is asked');
  await copy.set(false);
  assert.equal(copy.view().on,false);assert.equal(copy.view().leaving,false);assert.equal(copy.view().savedAt,undefined);
  const [note]=net.notes.values();assert.equal(net.notes.size,1);assert.deepEqual(readIndex(copySecret(words),note).files,[],'nothing holds the keys any more');
  const here=records(),fresh=await open(net,words,device(),{messages:here},{madeHere:false});t.after(()=>fresh.close());
  await until(()=>net.log.at(-1)==='query'&&!fresh.view().reading);assert.deepEqual(here.taken,[],'and the words bring nothing back');
});

test('the words alone bring the records back as history, without what should disappear',async t=>{
  const net=servers(),words=newWords(),orders=records('an order'),messages=records('hello');messages.kept.set('soon gone',{text:'soon gone',expires:99});
  const lost=await open(net,words,device(),{orders,messages});t.after(()=>lost.close());await lost.set(true);
  const here={orders:records(),messages:records()},fresh=await open(net,words,device(),here,{madeHere:false});t.after(()=>fresh.close());
  await until(()=>here.messages.taken.length);
  assert.deepEqual(here.orders.taken,[[[{text:'an order'}],Number.MAX_SAFE_INTEGER]]);
  assert.deepEqual(here.messages.taken,[[[{text:'hello'}],Number.MAX_SAFE_INTEGER]]);
  await until(()=>!fresh.view().reading);assert.equal(fresh.view().on,false,'a device never starts a copy by itself');
  const other=await open(net,newWords(),device(),{messages:records()},{madeHere:false});t.after(()=>other.close());
  await other.look();assert.deepEqual(other.view().others,[]);
});

test('what came from a copy before the list of devices did says nothing about who was first',async t=>{
  const net=servers(),words=newWords(),lost=await open(net,words,device(),{messages:records('hello')});await lost.set(true);lost.close();
  const signIn=async(followed,...own)=>{const here=records(...own),copy=await open(net,words,device(),{messages:here},{madeHere:false,followed:()=>followed});t.after(()=>copy.close());await until(()=>here.taken.length);return copy;};
  const early=await signIn(false);assert.equal(early.cameFirst(),true);await early.forgetCameFirst();assert.equal(early.cameFirst(),false);
  assert.equal((await signIn(true)).cameFirst(),false);
  assert.equal((await signIn(false,'written here')).cameFirst(),false);
});

test('somebody who had a copy is asked once whether the new device keeps one too',async t=>{
  const net=servers(),words=newWords(),signIn=async()=>{const here=records(),copy=await open(net,words,device(),{messages:here},{madeHere:false});t.after(()=>copy.close());await until(()=>net.log.at(-1)!=='waiting'&&!copy.view().reading);return copy;};
  assert.equal((await signIn()).view().offer,false,'there was no copy');
  const lost=await open(net,words,device(),{messages:records('hello')});await lost.set(true);
  const first=await signIn();await until(()=>first.view().offer);await first.decline();assert.equal(first.view().offer,false);assert.equal(first.view().on,false);
  const second=await signIn();await until(()=>second.view().offer);await second.set(true);assert.deepEqual([second.view().offer,second.view().on],[false,true]);
  await second.set(false);assert.equal(second.view().offer,false);
  const third=await signIn();await until(()=>third.view().offer);assert.equal(third.view().came,true);await third.look();assert.equal(third.view().offer,true);
  await lost.set(false);lost.close();
  await third.look();assert.deepEqual([third.view().offer,third.view().came],[false,true],'nobody keeps one any more');
});
test('what waits goes out at once when the page may be gone soon',async t=>{
  const net=servers(),messages=records('hello'),copy=await open(net,newWords(),device(),{messages},{soon:60_000});t.after(()=>copy.close());await copy.set(true);
  net.log.length=0;copy.hurry();await new Promise(resolve=>setTimeout(resolve,20));assert.deepEqual(net.log,[],'nothing waits');
  messages.kept.set('again',{text:'again'});copy.touch();copy.hurry();await until(()=>net.log.includes('publish'));
});
test('a file that is out of reach is tried again and holds nothing else up',async t=>{
  const net=servers(),words=newWords(),lost=await open(net,words,device(),{messages:records('hello')});await lost.set(true);lost.close();
  const here=records('mine'),[name]=net.blocks.keys(),fetch=net.fetch;let out=true;
  net.fetch=async(url,options)=>out&&options?.method!=='PUT'&&url.includes(name)?new Response(null,{status:503}):fetch(url,options);
  const fresh=await open(net,words,device(),{messages:here},{madeHere:false});t.after(()=>fresh.close());
  await fresh.set(true);assert.deepEqual([fresh.view().failed,!!fresh.view().savedAt,here.taken.length],[false,true,0]);
  out=false;fresh.touch();await until(()=>here.taken.length);assert.deepEqual(here.taken[0][0],[{text:'hello'}]);
});
test('a copy turned off from another device stays off',async t=>{
  const net=servers(),words=newWords(),tablet=device(),messages=records('hello'),theirs=await open(net,words,tablet,{messages}),mine=await open(net,words,device(),{messages:records()});
  t.after(()=>{theirs.close();mine.close();});
  await theirs.set(true);await mine.look();
  assert.deepEqual(mine.view().others.map(({entry})=>entry),[copyEntry(words,tablet)]);
  await mine.remove(copyEntry(words,tablet));
  const files=net.blocks.size;assert.deepEqual(mine.view().others,[]);
  messages.kept.set('later',{text:'later'});theirs.touch();
  await until(()=>!theirs.view().on);assert.equal(net.blocks.size,files);
  await theirs.set(true);assert(theirs.view().savedAt,'it can be turned on again');
});

test('without a connection it is tried again, and says so',async t=>{
  const net=servers(),copy=await open(net,newWords(),device(),{messages:records('hello')});t.after(()=>copy.close());
  net.down=true;await copy.set(true);assert.equal(copy.view().failed,true);assert.equal(copy.view().on,true);assert.equal(copy.view().savedAt,undefined);
  net.down=false;copy.touch();await until(()=>copy.view().savedAt);assert.equal(copy.view().failed,false);
  net.down=true;await copy.set(false);assert.equal(copy.view().leaving,true,'its note is still there');assert.equal(copy.view().on,false);
});

test('copies of the apps and the website open on either side',async()=>{
  for(const side of ['web','app']){
    const {note,blocks,device:from}=shared[side],key=copySecret(shared.words);
    assert.equal(note.pubkey,getPublicKey(key));assert.equal(note.tags[0][1],copyEntry(shared.words,from));
    const index=readIndex(key,note),files=createLockedFiles({upload:'',media:'https://files.test'},async url=>new Response(Buffer.from(blocks[url.match(/[a-f0-9]{64}/)[0]],'base64')));
    const found=[];for(const nhash of index.files){found.push(...readCopyText(await files.open(nhash,1e6)));}
    assert.deepEqual(found.sort(([a],[b])=>a<b?-1:1),shared.records);
  }
});

test('a chat comes back in a new browser after signing in with the words',{timeout:20_000},async t=>{
  const net=servers(),peer=device(),at=Math.floor(Date.now()/1000)-60;
  const start=()=>{const vault=createVault({backend:memoryBackend()}),app=createMessaging({vault,getRelays:()=>['wss://silent.invalid'],transportFactory:()=>net.transport,copyFiles:net.files});t.after(()=>app.destroy());return {vault,app};};
  const old=start();await old.app.createAccount();
  await old.vault.put(`market/messages/${peer}`,[{id:'a'.repeat(64),text:'Is it still there? cashuBsecret',mine:false,createdAt:at,delivery:'received'}]);
  await old.app.lock();await old.app.restore();await until(()=>old.app.state().serverCopy);
  await old.app.setServerCopy(true);assert(old.app.state().serverCopy.savedAt);
  const {words}=old.app.recoveryWords(),fresh=start();
  await fresh.app.loginWithKey({key:words});
  await until(()=>fresh.app.state().conversations.some(chat=>chat.pubkey===peer));
  const [message]=fresh.app.state().conversations.find(chat=>chat.pubkey===peer).messages;
  assert.equal(message.text,'Is it still there? Cashu payment');assert.equal(message.read,true,'old messages are not news');
});
