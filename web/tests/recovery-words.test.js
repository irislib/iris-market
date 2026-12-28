import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {getPublicKey,nip19} from 'nostr-tools';
import {areWords,copyEntry,copySecret,deviceWalletSeed,firstWalletSeed,newWords,profileSecret,readWords,wordsToCheck} from '../src/recovery-words.ts';
import {createMessaging} from '../src/messaging/client.ts';
import {createVault} from '../src/messaging/vault.ts';

globalThis.Event=window.Event;
const hex=bytes=>Buffer.from(bytes).toString('hex');
const shared=JSON.parse(readFileSync(new URL('../../shared/recovery-words.json',import.meta.url),'utf8'));
const silent=()=>{const wait=(_value,_more,{signal}={})=>new Promise((_,reject)=>signal?.addEventListener('abort',()=>reject(signal.reason),{once:true}));return {query:wait,publish:wait,subscribe:()=>({close(){}}),close(){}};};
function backend(){let row;return {row:()=>row,read:async()=>structuredClone(row),write:async value=>{row=structuredClone(value);}};}
const make=(store=backend())=>createMessaging({vault:createVault({backend:store}),getRelays:()=>['wss://silent.invalid'],transportFactory:silent});

test('the words give the same keys as in the apps',()=>{
  for(const row of shared.profiles){
    assert.equal(readWords(row.words),row.words);
    assert.equal(hex(profileSecret(row.words)),row.profile);
    assert.equal(firstWalletSeed(row.words),row.firstWallet);
    assert.equal(deviceWalletSeed(row.words,row.device),row.deviceWallet);
    assert.equal(getPublicKey(copySecret(row.words)),row.copyName);
    assert.equal(copyEntry(row.words,row.device),row.copyEntry);
  }
  // The example that every other app checks itself against.
  assert.equal(shared.profiles[0].profile,'7f7ff03d123792d6ac594bfa67bf6d0c0ab55b6b1fdb6249303fe861f1ccba9a');
  for(const {text,words,problem} of shared.typed)if(words){assert.equal(readWords(text),words);assert(areWords(text));}else{assert.throws(()=>readWords(text),{message:problem});assert(!areWords(text));}
  for(let i=0;i<200;i++){const [first,second]=wordsToCheck();assert(first>=0&&first<second&&second<12);}
});

test('a new profile comes back on another device from its words alone, without a connection',async t=>{
  const first=make(),second=make();t.after(()=>Promise.all([first.destroy(),second.destroy()]));
  const {ownerPubkey,recoveryWords}=await first.createAccount();
  assert.equal(recoveryWords,true);
  const {words,madeHere}=first.recoveryWords();
  assert.equal(words.split(' ').length,12);assert.equal(madeHere,true);
  assert.equal(JSON.stringify(first.state()).includes(words),false,'the words are not part of what the page shows');
  assert.equal(nip19.decode(first.exportKey()).type,'nsec');
  const restored=await second.loginWithKey({key:words.toUpperCase().split(' ').join('\n')});
  assert.equal(restored.ownerPubkey,ownerPubkey);
  assert.deepEqual(second.recoveryWords(),{words,madeHere:false});
  assert.notEqual(second.state().devicePubkey,first.state().devicePubkey);
});

test('a profile that came from a key has no words, and gets them once somebody types them',async t=>{
  const words=newWords(),store=backend(),app=make(store);t.after(()=>app.destroy());
  assert.equal((await app.loginWithKey({key:nip19.nsecEncode(profileSecret(words))})).recoveryWords,false);
  assert.equal(app.recoveryWords(),undefined);
  await app.lock();
  assert.equal((await app.loginWithKey({key:words})).recoveryWords,true);
  assert.equal(app.recoveryWords().words,words);
});

test('the words are shown, and two of them typed back before they count as saved',async()=>{
  const {showRecoveryWords}=await import('../src/account/recovery-words-ui.ts');
  const words=shared.profiles[0].words,list=words.split(' ');
  const dialog=()=>document.querySelector('.recovery-words'),press=text=>{[...dialog().querySelectorAll('button')].find(node=>node.textContent.trim()===text).click();flushSync();};
  const type=(node,value)=>{node.value=value;node.dispatchEvent(new Event('input',{bubbles:true}));flushSync();};
  const answer=showRecoveryWords({words,saved:false,money:true});await settle();
  assert.deepEqual([...dialog().querySelectorAll('li')].map(node=>node.textContent),list);
  press('I wrote them down');
  assert.equal(dialog().querySelectorAll('li').length,12,'the list stays where it was');
  assert(!list.some(word=>new RegExp(`\\b${word}\\b`).test(dialog().querySelector('.word-list').textContent)),'nobody copies them from the screen now');
  const fields=()=>[...dialog().querySelectorAll('input')],places=fields().map(node=>Number(node.getAttribute('aria-label').match(/\d+/)[0])-1);
  assert.deepEqual(places,[...dialog().querySelectorAll('li')].flatMap((node,index)=>node.querySelector('input')?[index]:[]),'each empty place is where its word was');
  type(fields()[0],'wrong');type(fields()[1],list[places[1]]);press('Done');
  assert.match(dialog().querySelector('[role=alert]').textContent,new RegExp(`^Word ${places[0]+1} is different`));
  type(fields()[0],` ${list[places[0]].toUpperCase()} `);
  assert.equal(await answer,true);assert.equal(dialog(),null);
  const later=showRecoveryWords({words,saved:false,money:false});await settle();
  assert.match(dialog().textContent,/Money has its own backup/);
  dialog().close();assert.equal(await later,false);
  const again=showRecoveryWords({words,saved:true,money:true});await settle();press('Done');assert.equal(await again,false);
});
