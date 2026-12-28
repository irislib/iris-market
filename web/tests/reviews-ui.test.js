import test from 'node:test';
import assert from 'node:assert/strict';
import {generateSecretKey,getPublicKey,finalizeEvent} from 'nostr-tools/pure';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';

// Assertions follow clicks directly, so apply Svelte's updates synchronously.
const nativeClick=HTMLElement.prototype.click;
HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const {setupProfileReviews}=await import('../src/reviews-ui.ts');
const {buildReviewDraft,parseReview,REVIEW_KIND}=await import('../src/reviews.ts');
const {setupPeople}=await import('../src/people.ts');setupPeople({getRelays:()=>[],isPreview:()=>true});
const all=node=>[node,...node.querySelectorAll('*')];
// The innermost element whose whole text matches.
const find=(node,text)=>all(node).filter(child=>child.textContent===text).at(-1);
const attr=(node,name,value)=>all(node).find(child=>child.getAttribute(name)===value);
const type=(field,value)=>{field.value=value;field.dispatchEvent(new window.Event('input',{bubbles:true}));flushSync();};
const submit=async form=>{form.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));await settle();flushSync();};
function fixture(options={}){
  const secret=generateSecretKey(),owner=getPublicKey(secret),target=getPublicKey(generateSecretKey());let account={owner,canSign:true,pending:[]};
  const signed=[],published=[];
  const ui=setupProfileReviews({target,getAccount:()=>account,query:async()=>({events:[],complete:true}),publish:async draft=>{published.push(draft);const event=finalizeEvent(draft,secret);signed.push(event);account.pending=[event];return{event,delivery:'queued'};},...options});
  return{ui,root:ui.element,owner,target,secret,published,signed,account:()=>account,setAccount:value=>{account=value;ui.refresh();}};
}

test('review composer explicitly publishes, renders plain text, and keeps local queued status without a relay response',async()=>{
  const f=fixture();await settle();find(f.root,'Write review').click();
  assert(find(f.root,'Your rating and review will be public.'));assert.equal(f.published.length,0);
  const form=f.root.querySelector('form'),text=form.querySelector('textarea');
  assert.equal(find(form,'Publish review').disabled,true);attr(form,'aria-label','4 stars').click();type(text,'<img src=x onerror=alert(1)> Carefully packed.');
  await submit(form);assert.equal(f.published.length,1);assert.equal(form.hidden,true);
  assert(find(f.root,'Waiting to publish'));assert.equal(find(f.root,text.value).tagName,'P');assert.match(f.ui.summary().label,/4.0.*1 review/);
  assert.equal(all(f.root).some(node=>node.matches('img:not(.user-avatar)')||node.hasAttribute('onerror')),false);assert.equal(parseReview(f.signed[0]).author,f.owner);f.ui.close();
});

test('editing a review preserves its subject and original date, replacing one author rating in the summary',async()=>{
  const f=fixture();await settle();find(f.root,'Write review').click();attr(f.root,'aria-label','2 stars').click();
  const form=f.root.querySelector('form');await submit(form);const first=parseReview(f.signed[0]);
  find(f.root,'Edit review').click();attr(f.root,'aria-label','5 stars').click();await submit(form);const second=parseReview(f.signed[1]);
  assert.equal(second.subject,first.subject);assert.equal(second.createdAt,first.createdAt);assert(second.updatedAt>first.updatedAt);
  assert.equal(f.ui.summary().count,1);assert.match(f.ui.summary().label,/5.0/);f.ui.close();
});

test('profile lock clears an open draft; signed-out and own-profile views cannot publish',async()=>{
  let signedIn=0;const f=fixture({onSignIn:()=>signedIn++});await settle();find(f.root,'Write review').click();
  const form=f.root.querySelector('form'),text=form.querySelector('textarea');type(text,'Unsubmitted note');
  f.setAccount({canSign:false,pending:[]});assert.equal(form.hidden,true);assert.equal(text.value,'');find(f.root,'Write review').click();assert.equal(signedIn,1);assert.equal(f.published.length,0);f.ui.close();
  const owner=getPublicKey(generateSecretKey()),self=setupProfileReviews({target:owner,getAccount:()=>({owner,canSign:true}),query:async()=>({events:[],complete:true}),publish:async()=>{throw Error('Must not publish');}});
  assert.equal(find(self.element,'Write review').hidden,true);find(self.element,'Write review').click();assert.equal(self.element.querySelector('form').hidden,true);self.close();
});

test('empty and incomplete lookups show the known count without a network warning',async()=>{
  const f=fixture({query:async()=>({events:[],complete:false})});await settle();
  assert(find(f.root,'0 reviews'));assert.equal(f.ui.summary().label,'0 reviews');
  assert.equal(all(f.root).some(node=>/unavailable|refresh reviews|No reviews/.test(node.textContent)),false);
  assert.equal(find(f.root,'Refresh'),undefined,'nobody has to press for more');f.ui.close();
});

test('a failed background lookup keeps the known count, and reviews appear as soon as the connection delivers them',async()=>{
  let deliver,closed=0;const f=fixture({query:async()=>{throw Error('Relay disconnected');},subscribe:(filters,{onEvent})=>{assert.equal(filters[0].kinds[0],REVIEW_KIND);deliver=onEvent;return{close(){closed++;}};}});await settle();
  assert(find(f.root,'0 reviews'));assert.equal(f.ui.summary().count,0);
  assert.equal(all(f.root).some(node=>/Couldn|unavailable|disconnected/.test(node.textContent)),false);
  const reviewer=generateSecretKey(),event=finalizeEvent(buildReviewDraft({target:f.target,author:getPublicKey(reviewer),rating:5,body:'Quick reply.'}),reviewer);
  deliver(event);await settle();flushSync();assert(find(f.root,'Quick reply.'));assert.equal(f.ui.summary().count,1);
  deliver({...event,content:'Forged'});await settle();flushSync();assert.equal(find(f.root,'Forged'),undefined);
  f.ui.close();assert.equal(closed,1,'leaving closes the connection');
});

test('late lookups are aborted on navigation and do not replace an open review draft',async()=>{
  let resolve,signal;const f=fixture({query:(_filters,options)=>{signal=options.signal;return new Promise(done=>resolve=done);}});await settle();
  find(f.root,'Write review').click();const form=f.root.querySelector('form'),text=form.querySelector('textarea');type(text,'Keep this draft');
  resolve({events:[],complete:true});await settle();assert.equal(form.hidden,false);assert.equal(text.value,'Keep this draft');
  f.ui.close();assert.equal(signal.aborted,true);assert.equal(text.value,'');
});

test('a validly signed but changed publishing receipt is rejected and leaves the form retryable',async()=>{
  const secret=generateSecretKey(),owner=getPublicKey(secret),target=getPublicKey(generateSecretKey());
  const ui=setupProfileReviews({target,getAccount:()=>({owner,canSign:true}),query:async()=>({events:[],complete:true}),publish:async draft=>({delivery:'queued',event:finalizeEvent({...draft,tags:draft.tags.map(tag=>tag[0]==='rating'?['rating','1','5']:tag)},secret)})});
  await settle();find(ui.element,'Write review').click();attr(ui.element,'aria-label','5 stars').click();const form=ui.element.querySelector('form');
  await submit(form);assert.equal(form.hidden,false);assert(find(form,'The signer returned a different review.'));assert.equal(ui.summary().count,0);ui.close();
});
