import test from 'node:test';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';

// Surfaces dispatch DOM events into happy-dom nodes.
globalThis.Event=window.Event;
// Assertions follow clicks directly, so apply Svelte's updates synchronously.
const nativeClick=HTMLElement.prototype.click;
HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const storage=new Map([['iris:shared-login:enabled','0']]);
Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)}});
document.body.innerHTML='<button id="account-button">Sign in</button><button id="inbox-tab">Messages</button><button id="header-menu-button"><span>…</span></button><button id="profile-menu" hidden></button><section id="preferences-dialog"></section><main id="workspace-page"></main>';

const {setupAccount}=await import('../src/account-ui.ts');
const {sellerNoticeControl}=await import('../src/merchant-notice-ui.ts');
const {editChatTimer}=await import('../src/chat-timers-ui.ts');
const {setupPeople}=await import('../src/people.ts');
setupPeople({getRelays:()=>[],isPreview:()=>true});

const owner='a'.repeat(64),peer='b'.repeat(64),other='c'.repeat(64);
const base={status:'signed-out',devices:[],conversations:[],orders:[],receiptPreferences:{delivered:true,seen:true},retention:{mode:'follow'},chatTimers:{}};
function fakeMessaging(initial){
  const calls=[];let onChange;
  const messaging={
    restore:async()=>initial,state:()=>initial,destroy(){},refreshHistory:async()=>{},markSeen:async()=>{},
    loginWithKey:async options=>{calls.push(['loginWithKey',options.key]);},
    unlock:async password=>{calls.push(['unlock',password]);},
    open:async key=>{calls.push(['open',key]);},
    send:async(key,text)=>{calls.push(['send',key,text]);},
    privateMatchView:()=>null,setReceiptPreferences:async()=>{},
  };
  return {calls,messaging,emit:value=>onChange(value),factory:options=>{onChange=options.onChange;return messaging;}};
}
const page=()=>document.getElementById('workspace-page');
const byText=(root,text)=>[...root.querySelectorAll('*')].filter(node=>node.textContent.trim()===text).at(-1);
let current;
function setup(initial){
  for(const node of [...page().children])node.remove();
  document.getElementById('preferences-dialog').replaceChildren();
  const fake=fakeMessaging(initial);
  const api=setupAccount({getRelays:()=>[],isPreview:()=>false,accountPage:page(),messagePage:page(),createMessaging:fake.factory});
  current={api,...fake};
  return current;
}
const accountSurface=()=>page().querySelector('.account-dialog:not(.inbox-dialog)');
const inboxSurface=()=>page().querySelector('.inbox-dialog');

test('signed-out profile shows onboarding; existing profile options and key login keep the key out of the page',async()=>{
  const {api,calls}=setup({...base});await api.restored;await settle();
  api.showAccount();
  const surface=accountSurface();
  assert.equal(surface.hidden,false);
  assert.equal(surface.classList.contains('profile-onboarding'),true);
  assert.equal(surface.querySelector('h2').hidden,false);assert.equal(surface.querySelector('h2').textContent,'Create your profile');
  assert.equal(surface.querySelector('#account-create').hidden,false);
  assert.equal(surface.querySelector('#account-existing').hidden,true);
  assert.equal(surface.querySelector('#account-ready').hidden,true);
  assert.equal(surface.querySelector('#account-name').hasAttribute('autofocus'),true);
  surface.querySelector('#account-existing-toggle').click();
  assert.equal(surface.querySelector('#account-existing').hidden,false);
  assert.equal(surface.querySelector('#account-create').hidden,true);
  assert.equal(surface.querySelector('h2').textContent,'Existing profile');
  assert.equal(surface.classList.contains('profile-onboarding'),false);
  const key=surface.querySelector('#account-key');key.value='nsec1secret';
  surface.querySelector('#account-key-form').requestSubmit();await settle();
  assert.equal(key.value,'');
  assert.deepEqual(calls.at(-1),['loginWithKey','nsec1secret']);
  assert.equal(page().innerHTML.includes('nsec1secret'),false);
  surface.querySelector('#account-existing-back').click();
  assert.equal(surface.querySelector('#account-create').hidden,false);
});

test('locked and ready profiles show unlock, devices and receipt settings',async()=>{
  const {api,calls,emit}=setup({...base,status:'locked',password:true,ownerPubkey:owner});await api.restored;await settle();
  api.showAccount();const surface=accountSurface();
  assert.equal(surface.querySelector('h2').textContent,'Continue with your profile');
  assert.equal(surface.querySelector('#account-login').hidden,true);
  assert.equal(surface.querySelector('#account-unlock').hidden,false);
  const password=surface.querySelector('#account-password');password.value='pw';
  surface.querySelector('#account-unlock').requestSubmit();await settle();
  assert.deepEqual(calls.at(-1),['unlock','pw']);assert.equal(password.value,'');
  emit({...base,status:'ready',ownerPubkey:owner,displayName:'Alice',canSign:true,canSend:true,mode:'local',devices:[{pubkey:owner,current:true},{pubkey:other,current:false}]});flushSync();
  assert.equal(surface.querySelector('h2').textContent,'Your profile');
  assert.equal(surface.querySelector('#account-ready').hidden,false);
  assert.equal(surface.querySelector('#account-unlock').hidden,true);
  assert.equal(surface.querySelector('#account-person .user-name').textContent,'Alice');
  assert.deepEqual([...surface.querySelectorAll('.device-row')].map(row=>row.textContent),['This device','Linked device 2Revoke']);
  const settings=document.querySelector('#preferences-dialog');
  assert.equal(byText(settings,'Messages').tagName,'SUMMARY');
  assert.equal(byText(settings,'Message history · As set in each chat').disabled,false);
  assert.deepEqual([...settings.querySelectorAll('input[type=checkbox]')].slice(0,2).map(input=>input.checked),[true,true]);
  localStorage.setItem(`market-tools-v1/${owner}/escrow`,'1');window.dispatchEvent(new Event('market-tools-change'));flushSync();
  let offered=0;window.addEventListener('offer-escrow-services',()=>offered++,{once:true});
  byText(settings,'Offer escrow services').click();assert.equal(offered,1);
});

test('Messages lists threads, marks unread, shows queued delivery and sends without waiting on relays',async()=>{
  const now=Math.floor(Date.now()/1000);
  const conversations=[{pubkey:peer,messages:[
    {id:'m1',text:'Hello there',mine:false,createdAt:now-60,delivery:'received',reactions:[]},
    {id:'m2',text:'Hi!',mine:true,createdAt:now-30,delivery:'queued',reactions:[{emoji:'👍',count:1,reacted_by_me:false}]},
  ]}];
  const {api,calls,emit}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:false,conversations});await api.restored;await settle();
  await api.showInbox();
  const inbox=inboxSurface();
  assert.equal(inbox.hidden,false);
  assert.equal(inbox.querySelector('#chat-threads').getAttribute('aria-pressed'),'true');
  const rows=[...inbox.querySelectorAll('#chat-list .chat-row')];
  assert.equal(rows.length,1);
  assert.equal(rows[0].querySelector('.chat-thread-title').textContent,'Conversation');
  assert.equal(rows[0].getAttribute('aria-pressed'),'false');
  assert.equal(inbox.querySelector('.chat-empty').textContent,'Choose a conversation.');
  assert.equal(inbox.querySelector('#chat-send').hidden,true);
  rows[0].click();
  const selected=inbox.querySelector('#chat-list .chat-row');
  assert.equal(selected.getAttribute('aria-pressed'),'true');
  assert.equal(inbox.querySelector('#chat-person .user-row').dataset.person,peer);
  assert.equal(byText(inbox.querySelector('#chat-person'),'Disappearing messages · Off').disabled,true);
  const messages=[...inbox.querySelectorAll('#chat-messages .chat-message')];
  assert.deepEqual(messages.map(node=>node.dataset.messageId),['m1','m2']);
  assert.equal(messages[1].className,'chat-message mine');
  assert.equal(messages[1].querySelector('.chat-delivery').textContent,'Queued');
  assert.equal(messages[1].querySelector('.chat-delivery').getAttribute('aria-label'),'Message queued');
  assert.equal(messages[1].querySelector('.chat-reaction-chip').getAttribute('aria-pressed'),'false');
  assert.equal(inbox.querySelector('.chat-empty'),null);
  assert.equal(inbox.querySelector('#chat-status').textContent,'Connecting this device. You can send as soon as it’s ready.');
  assert.equal(inbox.querySelector('#chat-send').hidden,false);
  assert.equal(inbox.querySelector('#chat-send-button').disabled,true);
  const text=inbox.querySelector('#chat-text');text.value='Is it still available?';text.dispatchEvent(new Event('input',{bubbles:true}));
  inbox.querySelector('#chat-send').requestSubmit();await settle();
  assert.deepEqual(calls.at(-1),['send',peer,'Is it still available?']);
  assert.equal(text.value,'');
  const sent=calls.length,enter=async(keyboard,init={})=>{
    globalThis.matchMedia=()=>({matches:keyboard});text.value='Tomorrow then';text.dispatchEvent(new Event('input',{bubbles:true}));
    const event=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,...init});text.dispatchEvent(event);await settle();return event.defaultPrevented;
  };
  assert.equal(await enter(false),false);assert.equal(await enter(true,{shiftKey:true}),false);assert.equal(await enter(true,{isComposing:true}),false);
  assert.equal(calls.length,sent);
  assert.equal(await enter(true),true);assert.equal(calls.length,sent);
  emit({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations});flushSync();
  assert.equal(await enter(true),true);assert.deepEqual(calls.at(-1),['send',peer,'Tomorrow then']);
  inbox.querySelector('#chat-people').click();
  assert.equal(inbox.querySelector('#chat-people').getAttribute('aria-pressed'),'true');
  assert.equal(inbox.querySelector('.chat-thread-title'),null);
  assert.equal(storage.get('market-message-grouping'),'people');
  api.hideInbox();flushSync();
  assert.equal(inbox.querySelectorAll('.chat-message').length,0);
});

test('Messages puts the newest conversation first, says what it is about and leads back to the list',async()=>{
  const now=Math.floor(Date.now()/1000),third='c'.repeat(64);
  const text=(id,value,createdAt,extra={})=>({id,text:value,mine:false,createdAt,delivery:'received',reactions:[],...extra});
  const conversations=[
    {pubkey:peer,messages:[text('o1','Order placed',now-90*86400,{context:{thread_id:'order-1',order_id:'order-1'}})]},
    {pubkey:third,messages:[text('q1','Is the lamp\nstill available?',now-5),text('q2','cashuBo2F0gaJhaUg',now-2,{mine:true})]},
  ];
  const {api}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations});await api.restored;await settle();
  await api.showMessages();
  const inbox=inboxSurface(),rows=()=>[...inbox.querySelectorAll('#chat-list .chat-row')];
  assert.deepEqual(rows().map(row=>row.dataset.person),[third,peer]);
  assert.equal(rows()[0].querySelector('.chat-row-preview').textContent,'You: Bitcoin');
  assert.match(rows()[0].querySelector('.chat-row-time').textContent,/\d\d.\d\d/);
  assert.equal(rows()[1].querySelector('.chat-row-preview').textContent,'Order placed');
  assert.doesNotMatch(rows()[1].querySelector('.chat-row-time').textContent,/:/);
  assert.equal(rows()[0].getAttribute('aria-label'),null);
  assert.equal(inbox.classList.contains('chat-open'),false);
  rows()[0].click();
  assert.equal(inbox.classList.contains('chat-open'),true);
  const draft=inbox.querySelector('#chat-text');draft.value='Half a thought';draft.dispatchEvent(new Event('input',{bubbles:true}));
  inbox.querySelector('.chat-back').click();
  assert.equal(inbox.classList.contains('chat-open'),false);
  assert.equal(inbox.querySelectorAll('.chat-message').length,0);
  rows()[0].click();assert.equal(draft.value,'Half a thought');
  // Someone reached by name shows everything with them, not an empty thread.
  await api.openChat(peer);
  assert.deepEqual([...inbox.querySelectorAll('.chat-message')].map(node=>node.dataset.messageId),['o1']);
  await api.showMessages();
  assert.equal(inbox.classList.contains('chat-open'),false);
});

test('an opened order clears its own updates, never what someone wrote about it',async()=>{
  const now=Math.floor(Date.now()/1000),order='order-1',context={thread_id:'t',order_id:order};
  const line=(id,extra={})=>({id,text:id,mine:false,createdAt:now,delivery:'received',reactions:[],orderId:order,context,...extra});
  const conversations=[{pubkey:peer,messages:[line('accepted',{system:true})]},{pubkey:'c'.repeat(64),messages:[line('sent',{system:true}),line('typed')]}];
  const {api}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations});await api.restored;await settle();
  api.orderOpened(order);await api.showMessages();
  const unread=[...inboxSurface().querySelectorAll('#chat-list .chat-row')].map(row=>[row.dataset.person,!!row.querySelector('.unread-dot')]);
  assert.deepEqual(unread,[[peer,false],['c'.repeat(64),true]]);
});

test('signed-out Messages asks for a profile first',async()=>{
  const {api}=setup({...base});await api.restored;await settle();
  await api.showInbox();
  assert.equal(inboxSurface().hidden,true);
  assert.equal(accountSurface().hidden,false);
});

test('seller notice control moves with listing renders and reflects queued state',async()=>{
  const queued=[];
  const control=sellerNoticeControl(peer,{status:async()=>'available',queue:async key=>{queued.push(key);return 'queued';}},()=>true);
  await settle();
  const host=document.createElement('div');document.body.append(host);host.append(control.root);
  assert.equal(control.root.className,'seller-notice');
  assert.equal(control.root.hidden,false);
  const button=control.root.querySelector('button');
  assert.equal(button.disabled,false);
  button.click();await settle();
  assert.deepEqual(queued,[peer]);
  assert.equal(button.hidden,true);
  assert.equal(control.root.querySelector('[role=status]').textContent,'Anonymous notice queued.');
  control.show('unavailable');assert.equal(control.root.hidden,true);
  host.remove();
});

test('disappearing messages editor validates and saves seconds, then removes itself',async()=>{
  const saved=[];
  editChatTimer({seconds:null,save:async value=>{saved.push(value);}});
  const dialog=document.querySelector('dialog.chat-timer-dialog');
  assert.equal(dialog.getAttribute('aria-label'),'Disappearing messages');
  const [mode,unit]=dialog.querySelectorAll('select');
  assert.equal(dialog.querySelector('.chat-timer-duration').hidden,true);
  mode.value='expire';mode.dispatchEvent(new Event('change',{bubbles:true}));flushSync();
  assert.equal(dialog.querySelector('.chat-timer-duration').hidden,false);
  const amount=dialog.querySelector('input[type=number]');amount.value='2';amount.dispatchEvent(new Event('input',{bubbles:true}));
  unit.value='3600';unit.dispatchEvent(new Event('change',{bubbles:true}));
  dialog.querySelector('form').requestSubmit();await settle();
  assert.deepEqual(saved,[7200]);
  assert.equal(document.querySelector('dialog.chat-timer-dialog'),null);
});

test('somebody who has a profile is asked for the backup key first, and is told when no other device answers',async context=>{
  const {api,messaging,calls}=setup({...base});await api.restored;await settle();api.showAccount();
  let options;messaging.loginWithSigner=given=>{options=given;given.onConnectionLink('nostrconnect://one');return new Promise((_,reject)=>given.signal.addEventListener('abort',()=>reject(new DOMException('Stopped','AbortError'))));};
  const surface=accountSurface();surface.querySelector('#account-existing-toggle').click();
  const order=['#account-key-form','#account-extension','#account-link-device','#account-remote-option'].map(id=>surface.querySelector(id));
  for(let i=1;i<order.length;i++)assert(order[i-1].compareDocumentPosition(order[i])&4,'the backup key comes first');
  context.mock.timers.enable({apis:['setTimeout']});
  try{
    surface.querySelector('#account-link-device').click();for(let i=0;i<5;i++)await Promise.resolve();flushSync();
    const link=()=>surface.querySelector('#account-connect');
    assert.equal(link().hidden,false);assert.equal(surface.querySelector('#account-connect-link').value,'nostrconnect://one');
    assert.match(link().textContent,/In Iris Chat on your other device/);assert.equal(link().closest('details'),null,'nothing about signer apps around it');
    assert.equal(surface.querySelector('#account-connect-late').hidden,true);
    context.mock.timers.tick(60_000);flushSync();
    assert.equal(surface.querySelector('#account-connect-late').hidden,false);assert.match(surface.querySelector('#account-connect-late').textContent,/Iris Chat is open and online, or cancel and use your backup key/);
    surface.querySelector('#account-cancel-connect').click();assert.equal(options.signal.aborted,true);
  }finally{context.mock.timers.reset();}
  await settle();assert.equal(surface.querySelector('#account-connect').hidden,true);assert.deepEqual(calls,[]);
});
