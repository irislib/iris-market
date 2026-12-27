import test from 'node:test';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {getEncodedToken} from '@cashu/cashu-ts';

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
const {createPrivatePhotos}=await import('../src/private-photos.ts');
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
function setup(initial,words=undefined,more={}){
  for(const node of [...page().children])node.remove();
  document.getElementById('preferences-dialog').replaceChildren();
  const fake=fakeMessaging(initial);
  const api=setupAccount({getRelays:()=>[],isPreview:()=>false,accountPage:page(),messagePage:page(),createMessaging:fake.factory,words,...more});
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

test('a pasted backup key signs in, and one that was cut off waits in the field',async()=>{
  const {generateSecretKey,nip19}=await import('nostr-tools');const whole=nip19.nsecEncode(generateSecretKey());
  const {api,calls}=setup(base);await api.restored;await settle();api.showAccount();const surface=accountSurface();surface.querySelector('#account-existing-toggle').click();
  const key=surface.querySelector('#account-key'),paste=async text=>{const event=new Event('paste',{bubbles:true,cancelable:true});event.clipboardData={getData:()=>text};key.dispatchEvent(event);await settle();return event.defaultPrevented;};
  assert.equal(await paste(whole.slice(0,40)),false);assert.equal(calls.length,0);
  assert.equal(await paste(whole),true);assert.deepEqual(calls.at(-1),['loginWithKey',whole]);assert.equal(key.value,'');assert.equal(page().innerHTML.includes(whole),false);
});

test('one mistyped recovery word is put right in the field, and pasted words sign in',async()=>{
  const words='leader monkey parrot ring guide accident before fence cannon height naive bean';
  const {api,calls}=setup(base);await api.restored;await settle();api.showAccount();const surface=accountSurface();surface.querySelector('#account-existing-toggle').click();
  const key=surface.querySelector('#account-key'),later=()=>new Promise(resolve=>setTimeout(resolve,30));
  key.dispatchEvent(new Event('focus'));await later();
  key.value=words.replace('monkey','monky');key.dispatchEvent(new Event('input',{bubbles:true}));flushSync();
  assert.equal(key.classList.contains('key-hidden'),false);
  surface.querySelector('#account-key-form').requestSubmit();await later();await settle();
  assert.equal(calls.length,0);assert.match(key.value,/monky/);assert.match(surface.textContent,/“monky” isn’t a recovery word/);
  const event=new Event('paste',{bubbles:true,cancelable:true});event.clipboardData={getData:()=>words.toUpperCase()};key.dispatchEvent(event);await later();await settle();
  assert.equal(event.defaultPrevented,true);assert.deepEqual(calls.at(-1),['loginWithKey',words]);assert.equal(key.value,'');assert.equal(page().innerHTML.includes(words),false);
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

test('the copy online is off until somebody turns it on, says how it goes, and can be turned off for another device',async()=>{
  const ready={...base,status:'ready',mode:'local',ownerPubkey:owner,canSign:true,devices:[{pubkey:owner,current:true}]},copy={on:false,saving:false,failed:false,leaving:false,reading:false,offer:false,others:[]};
  const {api,calls,messaging,emit}=setup({...ready,recoveryWords:true,serverCopy:copy});
  Object.assign(messaging,{setServerCopy:async on=>{calls.push(['copy',on]);},lookForCopies:async()=>{calls.push(['look']);},removeCopy:async entry=>{calls.push(['remove',entry]);throw new Error('offline');}});
  await api.restored;await settle();api.showAccount();await settle();
  const part=()=>accountSurface().querySelector('#account-server-copy'),line=()=>part().querySelector('[role=status]').textContent;
  assert.equal(part().querySelector('input').checked,false);assert.equal(line(),'');assert.deepEqual(calls.filter(([name])=>name==='look'),[['look']]);
  part().querySelector('input').click();await settle();assert.deepEqual(calls.at(-1),['copy',true]);
  const show=async change=>{emit({...ready,recoveryWords:true,serverCopy:{...copy,...change}});await settle();};
  await show({on:true,saving:true});assert.equal(line(),'Saving the copy…');
  await show({on:true,savedAt:1});assert.match(line(),/^Saved\./);
  await show({on:true,failed:true});assert.match(line(),/could not be saved yet/);
  await show({leaving:true});assert.equal(line(),'Turning the copy off…');
  await show({others:[{entry:'e1',at:1790000000}]});byText(part(),'Turn it off').click();await settle();
  assert.deepEqual(calls.at(-1),['remove','e1']);assert.match(part().querySelector('[role=alert]').textContent,/could not be turned off/);
  emit(ready);await settle();assert(!part(),'a profile without words has nothing to lock a copy with');
});
test('leaving is offered only where the profile does not open again by itself',async()=>{
  const ready={...base,status:'ready',mode:'local',ownerPubkey:owner,canSign:true,devices:[{pubkey:owner,current:true}]},{api,emit}=setup(ready);await api.restored;await settle();api.showAccount();await settle();
  const leave=()=>{const button=accountSurface().querySelector('#account-lock');return button.hidden?undefined:button.textContent;};
  assert.equal(leave(),undefined);
  emit({...ready,password:true});await settle();assert.equal(leave(),'Lock');
  emit({...ready,mode:'shared'});await settle();assert.equal(leave(),'Sign out');
});
test('coming back with the words says what came, leads to the money, and asks once about the copy',async()=>{
  localStorage.removeItem('market-words-money:'+owner);let wallets=0;
  const copy={on:false,saving:false,failed:false,leaving:false,reading:true,offer:false,others:[]},ready={...base,status:'ready',mode:'local',ownerPubkey:owner,canSign:true,recoveryWords:true,devices:[{pubkey:owner,current:true}]};
  const {api,calls,messaging,emit}=setup({...ready,serverCopy:copy},undefined,{onWallet:()=>wallets++});
  Object.assign(messaging,{setServerCopy:async on=>{calls.push(['copy',on]);},declineServerCopy:async()=>{calls.push(['decline']);},lookForCopies:async()=>{}});
  await api.restored;await settle();api.showAccount();await settle();
  const back=()=>accountSurface().querySelector('#account-back');assert(!back(),'the words were made here');
  const there={...ready,wordsFromElsewhere:true};
  emit({...there,serverCopy:copy});await settle();assert.match(back().textContent,/Getting your earlier orders and messages/);
  back().querySelector('#account-back-money').click();assert.equal(wallets,1);
  emit({...there,serverCopy:{...copy,reading:false,offer:true,came:true}});await settle();assert.match(back().textContent,/orders and messages from your online copy/);
  byText(accountSurface(),'Keep a copy').click();await settle();assert.deepEqual(calls.at(-1),['copy',true]);
  byText(accountSurface(),'Not now').click();await settle();assert.deepEqual(calls.at(-1),['decline']);
  emit({...there,serverCopy:{...copy,reading:false,came:true}});await settle();assert.match(back().textContent,/orders and messages from your online copy/,'they are still here');
  localStorage.setItem('market-words-money:'+owner,'1');emit({...there,serverCopy:{...copy,reading:false}});await settle();assert(!back(),'everything is answered');localStorage.removeItem('market-words-money:'+owner);
});
test('orders of the same thing from the same person are told apart by when they were made',async()=>{
  const now=Math.floor(Date.now()/1000),order=(id,createdAt,title='Lamp')=>({id,buyer:peer,seller:owner,items:[{title}],status:'accepted',createdAt});
  const messages=['a','b','c'].map((id,n)=>({id:'m'+id,text:'Hello',mine:false,createdAt:now-n,delivery:'received',reactions:[],context:{order_id:id}}));
  const {api}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:false,conversations:[{pubkey:peer,messages}],orders:[order('a',now-86400*3),order('b',now-86400*2),order('c',now,'Chair')]});await api.restored;await settle();
  await api.showInbox();const titles=[...inboxSurface().querySelectorAll('.chat-thread-title')].map(node=>node.textContent);
  assert.equal(titles[2],'Order · Chair');assert.match(titles[0],/^Order · Lamp · .*\d/);assert.match(titles[1],/^Order · Lamp · .*\d/);assert.notEqual(titles[0],titles[1]);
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

test('protected payments stay in the list beside an open chat, which shows its own once',async()=>{
  const conversations=[{pubkey:peer,messages:[{id:'m1',text:'Hello',mine:false,createdAt:1,delivery:'received',reactions:[]}]}];
  const renderEscrowTrades=(host,person)=>{const group=document.createElement('section');group.dataset.escrowTrades='true';for(const trade of person?['mine']:['mine','other']){const row=document.createElement('button');row.dataset.trade=trade;group.append(row);}host.append(group);};
  const {api}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations},undefined,{renderEscrowTrades});await api.restored;await settle();await api.showInbox();
  const inbox=inboxSurface(),shown=root=>[...inbox.querySelectorAll(root+' [data-trade]')].filter(row=>!row.hidden).map(row=>row.dataset.trade);
  assert.deepEqual(shown(':scope > [data-escrow-trades]'),['mine','other']);
  inbox.querySelector('#chat-list .chat-row').click();await settle();
  assert.deepEqual([shown(':scope > [data-escrow-trades]'),shown('#chat-person')],[['other'],['mine']]);
  inbox.querySelector('.chat-back').click();await settle();
  assert.deepEqual([shown(':scope > [data-escrow-trades]'),shown('#chat-person')],[['mine','other'],[]]);
});
test('a message that was begun is there again after a reload, for this person and conversation only',async()=>{
  const kept=new Map(),words={read:async name=>kept.get(name)??'',write:(name,text)=>{text?kept.set(name,text):kept.delete(name);},flush:async()=>{}};
  const conversations=[{pubkey:peer,messages:[{id:'m1',text:'Hello',mine:false,createdAt:1700000000,delivery:'received',reactions:[]}]}],ready={...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations};
  const open=async()=>{const {api,calls}=setup(ready,words);await api.restored;await settle();await api.showInbox();inboxSurface().querySelector('#chat-list .chat-row').click();await settle();flushSync();return {calls,text:inboxSurface().querySelector('#chat-text')};};
  let {text}=await open();text.value='Is it st';text.dispatchEvent(new Event('input',{bubbles:true}));assert.equal(kept.size,1);assert.match([...kept.keys()][0],new RegExp('^'+owner+'/chat/'+peer));
  let calls;({text,calls}=await open());assert.equal(text.value,'Is it st');
  text.value='Is it still there?';text.dispatchEvent(new Event('input',{bubbles:true}));inboxSurface().querySelector('#chat-send').requestSubmit();await settle();
  assert.deepEqual(calls.at(-1),['send',peer,'Is it still there?']);assert.equal(kept.size,0);
});

test('a payment collected on another device is not offered again, and taking money back names who did it',async()=>{
  const now=Math.floor(Date.now()/1000),context={thread_id:'lamp',order_id:peer+':lamp'};
  const order=status=>({id:context.order_id,buyer:peer,seller:owner,status:'accepted',items:[],shipment:{stops:[]},payment:{mint:'https://testnut.cashu.space',amount:'8',unit:'sat',status}});
  const row=(id,text,extra={})=>({id,text,mine:false,createdAt:now,delivery:'received',reactions:[],context,...extra});
  const state=(status,messages)=>({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,orders:[order(status)],conversations:[{pubkey:peer,messages}]});
  const code=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{amount:8,id:'009a1f293253e41e',secret:'aa',C:'02'+'11'.repeat(32)}]});
  const {api}=setup(state('received',[row('paid',code)]));await api.restored;await settle();
  await api.showMessages();const inbox=inboxSurface();inbox.querySelector('#chat-list .chat-row').click();
  for(let i=0;i<40&&!inbox.querySelector('.chat-token');i++)await settle();
  assert.match(inbox.querySelector('.chat-token').textContent,/Collected/);
  assert(!/Open in wallet/.test(inbox.querySelector('.chat-token').textContent));
  const other=setup(state('received',[row('back','Took the money back.',{mine:true,system:true,orderId:context.order_id})]));await other.api.restored;await settle();
  await other.api.showMessages();
  assert.equal(inboxSurface().querySelector('.chat-row-preview').textContent,'You took the money back.');
});

test('Messages puts the newest conversation first, says what it is about and leads back to the list',async()=>{
  const now=Math.floor(Date.now()/1000),third='c'.repeat(64);
  const text=(id,value,createdAt,extra={})=>({id,text:value,mine:false,createdAt,delivery:'received',reactions:[],...extra});
  const conversations=[
    {pubkey:peer,messages:[text('o1','Order placed',now-90*86400,{context:{thread_id:'order-1',order_id:'order-1'}})]},
    {pubkey:third,messages:[text('q1','Is the lamp\nstill available?',now-5),text('q2','cashuBo2F0gaJhaUg',now-2,{mine:true})]},
  ];
  const {api,emit}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations});await api.restored;await settle();
  await api.showMessages();
  const inbox=inboxSurface(),rows=()=>[...inbox.querySelectorAll('#chat-list .chat-row')];
  assert.deepEqual(rows().map(row=>row.dataset.person),[third,peer]);
  assert.equal(rows()[0].querySelector('.chat-row-preview').textContent,'You: Payment');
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
  // Words brought along from another page go after what was typed here already.
  await api.openChat(third);api.composeMessage('Is it heavy?');assert.equal(draft.value,'Half a thought\n\nIs it heavy?');
  // An order may be cancelled because the money went back, so nobody is named as the one who did it.
  emit({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations:[{pubkey:peer,messages:[text('o2','Order cancelled: Lamp.',now,{mine:true,system:true})]}]});await api.showMessages();await settle();
  assert.equal(rows()[0].querySelector('.chat-row-preview').textContent,'Order cancelled: Lamp.');
});

test('an open chat finds out whether codes sent in it were collected, and asks only now and then',async()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',asked=[];
  const row=(id,text,mine,money)=>({id,text,mine,money,createdAt:10,delivery:'delivered',reactions:[]});
  const state=money=>({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations:[{pubkey:peer,messages:[row('mine',code,true,money),row('theirs',code+'B',false)]}]});
  const {api,emit}=setup(state(),undefined,{onLookFor:async token=>{asked.push(token);}});await api.restored;await settle();
  await api.openChat(peer);flushSync();await settle();
  assert.deepEqual(asked,[code],'somebody else’s code can name any server');
  await api.showMessages();await api.openChat(peer);flushSync();await settle();assert.equal(asked.length,1);
  emit(state('gone'));flushSync();await settle();assert.equal(asked.length,1);
});

test('a payment code that was used before is not sent, and an unanswered question holds nothing up',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const turn=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));};
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',asked=[];let answer=async()=>true;
  const {api,calls}=setup({...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true,conversations:[{pubkey:peer,messages:[]}]},undefined,{isCodeUsed:async token=>{asked.push(token);return answer();}});
  await api.restored;await turn();await api.openChat(peer);flushSync();
  const inbox=inboxSurface(),text=inbox.querySelector('#chat-text'),sent=()=>calls.filter(([name])=>name==='send').length;
  const send=async words=>{text.value=words;text.dispatchEvent(new Event('input',{bubbles:true}));inbox.querySelector('#chat-send').requestSubmit();await turn();flushSync();};
  await send(`For the lamp ${code}`);
  assert.deepEqual([asked,sent()],[[code],0]);
  assert.match(inbox.querySelector('#chat-error').textContent,/already used, so it holds no money\. It was not sent/);
  assert.equal(text.value,`For the lamp ${code}`);
  answer=async()=>{throw Error('Service away');};await send(code);assert.equal(sent(),1);
  answer=()=>new Promise(()=>{});await send(code);assert.equal(sent(),1);
  t.mock.timers.tick(5000);await turn();assert.equal(sent(),2);
  await send('Hello');assert.deepEqual([asked.length,sent()],[3,3]);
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
  assert.equal(control.root.querySelector('[role=status]').textContent,'Sending the notice…');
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

test('photos go out locked with Send, wait for a tap when a stranger sent them, and never follow into another chat',async t=>{
  const blobs=new Map(),puts=[];let refuse=true;const before=globalThis.fetch;
  globalThis.fetch=async(url,options={})=>{
    if(options.method==='PUT'){puts.push(url);if(refuse)return new Response('',{status:503});blobs.set(options.headers['X-SHA-256'],new Uint8Array(await options.body.arrayBuffer()));return new Response('{}',{status:201});}
    const data=blobs.get(String(url).match(/[a-f0-9]{64}/)?.[0]);return data?new Response(data):new Response('',{status:404});
  };
  const jpeg=new Uint8Array(4000).fill(7);jpeg.set([0xff,0xd8,0xff,0xe0]);
  globalThis.createImageBitmap=async()=>({width:40,height:30,close(){}});
  globalThis.OffscreenCanvas=class{getContext(){return{drawImage(){}};}async convertToBlob(){return new Blob([jpeg],{type:'image/jpeg'});}};
  t.after(()=>{globalThis.fetch=before;delete globalThis.createImageBitmap;delete globalThis.OffscreenCanvas;});
  const now=Math.floor(Date.now()/1000),ready={...base,status:'ready',ownerPubkey:owner,canSign:true,canSend:true};
  const talk=(...messages)=>[{pubkey:peer,messages:messages.map((message,index)=>({id:'p'+index,createdAt:now-60+index,delivery:'received',reactions:[],...message}))},{pubkey:other,messages:[{id:'o1',text:'Hey',mine:false,createdAt:now-90,delivery:'received',reactions:[]}]}];
  const {api,calls,emit}=setup({...ready,conversations:talk({text:'Is it whole?',mine:false},{text:'Yes',mine:true})});await api.restored;await settle();await api.showInbox();
  const inbox=inboxSurface(),row=key=>[...inbox.querySelectorAll('#chat-list .chat-row')].find(node=>node.dataset.person===key);
  const choose=files=>{const input=inbox.querySelector('#chat-photos');Object.defineProperty(input,'files',{configurable:true,value:files});input.dispatchEvent(new Event('change',{bubbles:true}));flushSync();};
  const wait=async done=>{for(let i=0;i<200&&!done();i++){await new Promise(resolve=>setTimeout(resolve,5));flushSync();}assert.ok(done());};
  const photo=()=>new File(['camera'],'IMG_0042.JPG',{type:'image/jpeg'}),drafts=()=>inbox.querySelectorAll('.chat-photo-draft li').length;
  row(peer).click();choose([photo()]);assert.equal(drafts(),1);row(other).click();flushSync();assert.equal(drafts(),0,'a photo stays with the person it was chosen for');
  row(peer).click();choose([new File(['x'],'a.pdf',{type:'application/pdf'})]);assert.match(inbox.querySelector('#chat-error').textContent,/JPEG/);assert.equal(drafts(),0);
  choose([photo(),photo()]);assert.equal(puts.length,0,'nothing leaves before Send');inbox.querySelector('[aria-label="Remove photo 2"]').click();flushSync();assert.equal(drafts(),1);
  const text=inbox.querySelector('#chat-text');text.value='The lid';text.dispatchEvent(new Event('input',{bubbles:true}));
  const send=()=>{inbox.querySelector('#chat-send').requestSubmit();flushSync();},sent=()=>calls.filter(call=>call[0]==='send');
  send();assert.equal(inbox.querySelector('#chat-send-button').textContent,'Sending…');await wait(()=>/still here/.test(inbox.querySelector('#chat-error').textContent));
  assert.equal(sent().length,0);assert.equal(drafts(),1);assert.equal(text.value,'The lid');
  refuse=false;send();await wait(()=>sent().length===1);const message=sent()[0][2];assert.match(message,/^The lid\nnhash1[a-z0-9]+\/photo\.jpg$/);await wait(()=>drafts()===0);assert.equal(text.value,'');
  const link=message.split('\n')[1];
  emit({...ready,conversations:talk({text:'Is it whole?',mine:false},{text:message,mine:true},{text:link,mine:false})});flushSync();await wait(()=>inbox.querySelectorAll('.chat-photo img').length===2);
  assert.ok(!inbox.querySelector('#chat-messages').textContent.includes('nhash1'));assert.match(row(peer).textContent,/Photo/);assert.ok(!row(peer).textContent.includes('nhash1'));
  assert.match(await api.sendPhoto(photo(),{number:2}),/^nhash1[a-z0-9]+\/photo-2\.jpg$/,'a dispute sends its photos the same way');assert.match(await api.openPhoto(link.split('/')[0]),/^blob:/);
  jpeg[10]=1;const strange=await createPrivatePhotos().send(photo());
  emit({...ready,conversations:talk({text:strange+'\n'+strange.replace('photo.jpg','bill.pdf'),mine:false})});flushSync();await settle();
  assert.equal(inbox.querySelector('.chat-photo').textContent,'Show photo','a stranger’s picture waits');assert.equal(inbox.querySelector('.chat-file').textContent,'Save bill.pdf');
  inbox.querySelector('button.chat-photo').click();await wait(()=>inbox.querySelector('.chat-photo img'));
});
