import test from 'node:test';
import assert from 'node:assert/strict';
import {generateSecretKey, getPublicKey} from 'nostr-tools';
import {createMessaging} from '../src/messaging/client.ts';
import {createVault} from '../src/messaging/vault.ts';
import {createTabTurn} from '../src/messaging/tabs.ts';

function sharedBackend() {
  let row;
  return {read:async()=>structuredClone(row),write:async(value,expected)=>{if((row?.version??0)!==(expected??0))throw new Error('Data changed in another tab. Reload this page.');row=structuredClone(value);}};
}
const quiet=()=>({query:async()=>({events:[],complete:true,sources:[]}),publish:async()=>({remoteAccepted:false}),subscribe:()=>({close(){}}),close(){}});
const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
const waitFor=async predicate=>{const end=Date.now()+3000;while(!predicate()){if(Date.now()>end)throw new Error('Tabs did not settle');await new Promise(resolve=>setTimeout(resolve,5));}};

/** A browser window with several tabs that share saved data, a lock and a channel. */
function browser() {
  const channels=new Set(),backend=sharedBackend(),tabs=[];
  const show=async tab=>{for(const item of tabs)item.page.visibilityState=item===tab?'visible':'hidden';for(const item of tabs)item.page.dispatchEvent(new Event('visibilitychange'));tab.view.dispatchEvent(new Event('focus'));await settle();};
  return {tabs,show,async tab({visible=true}={}) {
    const page=Object.assign(new EventTarget(),{visibilityState:visible?'visible':'hidden'}),view=new EventTarget();
    if(visible)for(const item of tabs)item.page.visibilityState='hidden';
    const channel={onmessage:null,postMessage(data){for(const other of channels)if(other!==channel)queueMicrotask(()=>other.onmessage?.({data}));},close(){channels.delete(channel);}};channels.add(channel);
    const turn=createTabTurn({channel,page,view,patience:500}),app=createMessaging({turn,vault:createVault({backend}),getRelays:()=>['wss://silent.invalid'],transportFactory:quiet});
    const opened=turn.start({onYield:async()=>{await opened;await app.pause();},onReturn:()=>app.paused()?app.resume():app.state().status==='signed-out'?app.restore():undefined}).then(()=>app.restore());
    const tab={app,opened,async close(){tabs.splice(tabs.indexOf(tab),1);await app.destroy();turn.close();},page,view};tabs.push(tab);return tab;
  }};
}
const listing=(author,title)=>({id:`${author}:${title}`,author,title,price:'10',currency:'SAT',side:'offer'});

test('the tab in use runs the account and an older tab catches up when you return', {timeout:20000}, async t=>{
  const window=browser(),first=await window.tab();await first.opened;t.after(()=>Promise.all([...window.tabs].map(tab=>tab.close())));
  await first.app.createAccount();
  const seller=getPublicKey(generateSecretKey());
  await first.app.requestOrder(listing(seller,'Lamp'));

  const second=await window.tab();await second.opened;
  await waitFor(()=>first.app.paused());
  assert.equal(first.app.state().status,'ready','a paused tab keeps showing the account');
  assert.equal(first.app.state().orders.length,1);
  await second.app.requestOrder(listing(seller,'Chair'));
  assert.equal(second.app.state().orders.length,2);

  await window.show(first);await waitFor(()=>!first.app.paused()&&first.app.state().orders.length===2);
  await waitFor(()=>second.app.paused());
  await first.app.requestOrder(listing(seller,'Table'));
  assert.equal(first.app.state().orders.length,3);

  // An action taken in the paused tab brings it back before anything is saved.
  await second.app.requestOrder(listing(seller,'Shelf'));
  assert.deepEqual(second.app.state().orders.map(order=>order.items[0].title).sort(),['Chair','Lamp','Shelf','Table']);
});

test('a tab opened in the background waits, and takes over when the other tab closes', {timeout:20000}, async t=>{
  const window=browser(),first=await window.tab();await first.opened;t.after(()=>Promise.all([...window.tabs].map(tab=>tab.close())));
  await first.app.createAccount();
  const background=await window.tab({visible:false});await settle();
  assert.equal(background.app.state().status,'signed-out');assert.equal(first.app.paused(),false);
  await first.app.requestOrder(listing(getPublicKey(generateSecretKey()),'Lamp'));
  await first.close();
  await background.opened;assert.equal(background.app.state().orders.length,1);
});

test('locking a paused tab stays locked', {timeout:20000}, async t=>{
  const window=browser(),first=await window.tab();await first.opened;t.after(()=>Promise.all([...window.tabs].map(tab=>tab.close())));
  await first.app.createAccount();
  const second=await window.tab();await second.opened;
  await waitFor(()=>first.app.paused());await first.app.lock();
  await window.show(first);await settle();
  assert.notEqual(first.app.state().status,'ready');assert.equal(first.app.paused(),false);
});

test('a tab that does not answer cannot keep the account from the tab in use', {timeout:20000}, async t=>{
  const window=browser(),first=await window.tab();await first.opened;t.after(()=>Promise.all([...window.tabs].map(tab=>tab.close())));
  await first.app.createAccount();first.app.pause=()=>new Promise(()=>{});
  const second=await window.tab();await second.opened;
  assert.equal(second.app.state().status,'ready');
});
