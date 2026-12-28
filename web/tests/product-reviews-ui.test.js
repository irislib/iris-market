import test from 'node:test';
import assert from 'node:assert/strict';
import {finalizeEvent,getPublicKey} from 'nostr-tools/pure';

import './support/dom.mjs';
import {flushSync} from 'svelte';

// Assertions follow clicks directly, so apply Svelte's updates synchronously.
const nativeClick=HTMLElement.prototype.click;
HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const {setupProductReviews}=await import('../src/product-reviews-ui.ts');
const {setupPeople}=await import('../src/people.ts');setupPeople({getRelays:()=>[],isPreview:()=>true});
const all=node=>[node,...node.querySelectorAll('*')];
// The innermost element whose whole text matches.
const find=(node,text)=>all(node).filter(child=>child.textContent===text).at(-1);
const secret=new Uint8Array(32).fill(21),author=getPublicKey(secret),seller=getPublicKey(new Uint8Array(32).fill(22));
const target=`30402:${seller}:table`,listing={id:`${seller}:table`,author:seller};
const review=(extra=[],rating='1',content='<img src=x onerror=alert(1)> Sturdy table.')=>finalizeEvent({kind:31555,created_at:Math.floor(Date.now()/1000),content,tags:[['d',`a:${target}`],['rating',rating,'thumb'],['rating','0.8','quality'],...extra]},secret);
function queryFor(value){return async filters=>({events:filters[0].kinds[0]===5?[]:[value],complete:true});}

test('read-only product panel renders recommendations, identity and safe text without stars or publishing',async()=>{
  const value=review();let opened;
  const ui=setupProductReviews({listing,query:queryFor(value),onProfile:pubkey=>opened=pubkey});
  await ui.start();assert(find(ui.element,'Product reviews'));assert(find(ui.element,'Recommends this item'));
  assert(find(ui.element,'1 review · Purchases not verified'));assert.equal(find(ui.element,value.content).tagName,'P');assert(find(ui.element,'quality: 80%'));
  const person=all(ui.element).find(child=>child.dataset.person===author);person.click();assert.equal(opened,author);
  assert.equal(all(ui.element).some(child=>child.matches('form,img:not(.user-avatar)')||child.hasAttribute('onerror')||/[★☆]/.test(child.textContent)),false);
  ui.destroy();
});

test('fractional thumb values are labeled scores and never become counts or stars',async()=>{
  const ui=setupProductReviews({listing,query:queryFor(review([],'0.4'))});await ui.start();
  assert(find(ui.element,'Recommendation score: 40%'));assert.equal(find(ui.element,'Doesn’t recommend this item')===undefined,true);ui.destroy();
});

test('empty and incomplete lookups show the known count without a network warning',async()=>{
  const ui=setupProductReviews({listing,query:async()=>({events:[],complete:false})});await ui.start();
  assert(find(ui.element,'No reviews of this item yet'));assert.equal(find(ui.element,'Refresh'),undefined,'nobody has to press for more');
  assert.equal(all(ui.element).some(node=>/unavailable|Couldn/.test(node.textContent)),false);ui.destroy();
});

/** A connection that stays open: `send` is what relays deliver, `open` the filters still listened to. */
function connection(){const entries=[];return{subscribe(filters,{onEvent}){const entry={filters,onEvent};entries.push(entry);return{close(){entries.splice(entries.indexOf(entry),1);}};},open:()=>entries.map(entry=>entry.filters),send:event=>{for(const entry of [...entries])entry.onEvent(event);}};}
const later=()=>new Promise(resolve=>setTimeout(resolve,130));

test('a new review, its new version and its deletion appear without a press, and leaving the listing closes the connection',async()=>{
  const live=connection(),ui=setupProductReviews({listing,query:async()=>({events:[],complete:true}),subscribe:live.subscribe});await ui.start();
  assert(find(ui.element,'No reviews of this item yet'));assert.equal(live.open().length,1);assert.deepEqual(live.open()[0][0]['#d'],[`a:${target}`,target]);
  const now=Math.floor(Date.now()/1000),first=review();live.send(first);await later();
  assert(find(ui.element,'1 review · Purchases not verified'));assert(find(ui.element,'Recommends this item'));
  assert(live.open().flat().some(filter=>filter.kinds[0]===5&&filter['#e']?.includes(first.id)),'its deletion is listened for');
  const second=finalizeEvent({kind:31555,created_at:now+1,content:'Changed my mind.',tags:[['d',`a:${target}`],['rating','0','thumb']]},secret);live.send(second);await later();
  assert(find(ui.element,'Doesn’t recommend this item'));assert.equal(find(ui.element,'Recommends this item'),undefined);
  live.send(finalizeEvent({kind:5,created_at:now+2,content:'',tags:[['e',second.id],['a',`31555:${author}:a:${target}`]]},secret));await later();
  assert(find(ui.element,'No reviews of this item yet'));assert.equal(find(ui.element,'Doesn’t recommend this item'),undefined);
  live.send(first);await later();assert(find(ui.element,'No reviews of this item yet'),'an older version does not come back');
  ui.destroy();assert.equal(live.open().length,0);
});

test('a lookup that fails shows the reviews as soon as the connection delivers them',async()=>{
  const live=connection(),ui=setupProductReviews({listing,query:async()=>{throw Error('Relay disconnected');},subscribe:live.subscribe});await ui.start();
  assert(find(ui.element,'No reviews of this item yet'));assert.equal(all(ui.element).some(node=>/Couldn|unavailable|disconnected/.test(node.textContent)),false);
  live.send(review());await later();assert(find(ui.element,'Recommends this item'));ui.destroy();
});

test('a review that was deleted stays away while the first lookup still runs',async()=>{
  const live=connection(),gone=review(),deletion=finalizeEvent({kind:5,created_at:gone.created_at+1,content:'',tags:[['e',gone.id]]},secret);let answer;
  const ui=setupProductReviews({listing,query:filters=>filters[0].kinds[0]===5?Promise.resolve({events:[deletion],complete:true}):answer?Promise.resolve({events:[gone],complete:true}):new Promise(resolve=>{answer=()=>resolve({events:[gone],complete:true});}),subscribe:live.subscribe});
  const started=ui.start();live.send(gone);await later();assert.equal(find(ui.element,'Recommends this item'),undefined);
  answer();await started;assert(find(ui.element,'No reviews of this item yet'));await later();assert.equal(find(ui.element,'Recommends this item'),undefined);ui.destroy();
});

test('navigation aborts a pending query and late results cannot repopulate the detached panel',async()=>{
  let done,signal;const ui=setupProductReviews({listing,query:(_filters,options)=>{signal=options.signal;return new Promise(resolve=>done=resolve);}});
  const pending=ui.start();ui.destroy();assert(signal.aborted);done({events:[review()],complete:true});await pending;
  assert.equal(find(ui.element,'Recommends this item')===undefined,true);assert.equal(all(ui.element).some(child=>child.className==='review-card'),false);
});

test('visible expired reviews disappear without a refresh and cleanup cancels the timer',async t=>{
  const time=Date.now();t.mock.timers.enable({apis:['Date','setTimeout'],now:time});
  const ui=setupProductReviews({listing,query:queryFor(review([['expiration',String(Math.floor(time/1000)+2)]]))});await ui.start();
  assert(find(ui.element,'Recommends this item'));t.mock.timers.tick(2100);assert.equal(find(ui.element,'Recommends this item')===undefined,true);
  assert(find(ui.element,'No reviews of this item yet'));ui.destroy();
});

test('preview and unavailable readers never trigger public queries',async()=>{
  let calls=0;const ui=setupProductReviews({listing,preview:true,query:async()=>{calls++;return{events:[]};}});await ui.start();assert.equal(calls,0);assert(ui.element.hidden);ui.destroy();
  const unavailable=setupProductReviews({listing});await unavailable.start();assert(find(unavailable.element,'No reviews of this item yet'));assert.equal(all(unavailable.element).some(node=>/unavailable/.test(node.textContent)),false);unavailable.destroy();
  assert.throws(()=>setupProductReviews({listing:{...listing,author}}),/author/);
});
