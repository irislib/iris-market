import test from 'node:test';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {finalizeEvent,generateSecretKey,getPublicKey} from 'nostr-tools/pure';

// The composer reads its form with FormData and dispatches DOM events, so use the DOM's own classes.
globalThis.FormData=window.FormData;globalThis.Event=window.Event;
if(typeof globalThis.Option!=='function')globalThis.Option=function(text='',value=text){const option=document.createElement('option');option.textContent=text;option.value=value;return option;};
const nativeClick=window.HTMLElement.prototype.click;
window.HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const fire=(node,name)=>{node.dispatchEvent(new window.Event(name,{bubbles:true}));flushSync();};
const {setupComposer}=await import('../src/composer.ts');

const secret=generateSecretKey(),owner=getPublicKey(secret);
const postButton=document.createElement('button');postButton.id='post-button';document.body.append(postButton);

function fixture({canSign=true,preview=false,drafts=null,who=()=>owner}={}){
  const signed=[],published=[],shown=[];let ready;
  const account={
    state:()=>({canSign,ownerPubkey:who(),mode:'local'}),
    messaging:{signEvent:async draft=>{const event=finalizeEvent(draft,secret);signed.push(event);return event;},publishSignedEvents:async events=>{published.push(...events);return events.map(event=>({id:event.id,queued:true}));}},
    showAccount:options=>shown.push(options),closeAccount(){},onReady:callback=>{ready=callback;},
  };
  const page=document.createElement('main');document.body.append(page);
  const composer=setupComposer({account,page,drafts,isPreview:()=>preview,defaultCurrency:()=>'EUR',onPublished:(event,receipt,showSaved)=>published.push({event,receipt,showSaved})});
  const root=page.lastElementChild,$=selector=>root.querySelector(selector),field=name=>root.querySelector(`[name=${name}]`);
  const type=(name,value)=>{field(name).value=value;fire(field(name),'input');};
  // happy-dom misjudges the area picker's decimal step as invalid, so submit the form as the browser would after validation.
  const form=root.querySelector('form'),publish=()=>{form.dispatchEvent(new window.SubmitEvent('submit',{bubbles:true,cancelable:true,submitter:root.querySelector('#post-submit')}));flushSync();};
  form.reportValidity=()=>true;const review=()=>$('#post-look').click();
  return {composer,root,$,field,type,review,publish,signed,published,shown,ready:()=>ready?.(),enableSigning(){canSign=true;}};
}

test('composer renders the editor in its original structure and opens from the post button',()=>{
  const f=fixture();
  assert.equal(f.root.className,'composer-dialog app-page');assert.equal(f.root.hidden,true);
  assert.deepEqual([...f.root.children].map(node=>node.id||node.tagName),['post-close','H2','post-form','post-preview','post-progress','post-error']);
  assert.equal(f.$('h2').textContent,'Post a listing');
  assert.deepEqual([...f.$('#post-form').querySelectorAll('input[type=file],[name=title],[name=price],[name=description],[name=category],[name=location]')].map(field=>field.name||field.id),['post-files','title','price','description','category','location'],'photos come first');
  assert.equal(f.$('.post-more').previousElementSibling.className,'post-trade-tools','payment options come before the rarely used ones');assert.equal(f.field('category').value,'other');
  assert.equal(f.field('location').closest('label').nextElementSibling.className,'post-service-areas');
  assert.equal(f.$('.post-service-areas').lastElementChild.className,'service-area-picker');
  assert.equal(f.field('pinPrecision').value,'4');
  assert.deepEqual([...f.field('expiration').options].map(option=>option.value),['','1d','1w','30d','90d','365d','keep']);
  const keep=f.$('option[value=keep]');assert.equal(keep.hidden,true);assert.equal(keep.disabled,true);
  postButton.click();
  assert.equal(f.root.hidden,false);assert.equal(f.field('currency').value,'EUR');assert.equal(f.$('#post-preview').hidden,true);
  assert.equal(f.$('#post-transport-type').hidden,true);assert.equal(f.$('.post-service-areas').hidden,true);
});

test('listing type tabs act as one radio group',()=>{
  const f=fixture();f.composer.open();
  const [selling,buying]=f.root.querySelectorAll('[data-post-side]');
  assert.equal(selling.getAttribute('aria-checked'),'true');assert.equal(buying.getAttribute('aria-checked'),'false');assert.equal(buying.tabIndex,-1);
  buying.click();
  assert.equal(f.field('side').value,'request');assert.equal(buying.getAttribute('aria-checked'),'true');assert.equal(selling.tabIndex,-1);
  // Whoever wants something reads about what they need, not about what they sell.
  const words=()=>[f.field('price').parentElement.firstChild.textContent,f.field('description').placeholder,/The buyer’s money/.test(f.$('.post-trade-tools').textContent),f.$('.post-bitcoin summary').textContent];
  assert.deepEqual(words(),['Budget','What you need, and anything a seller should know',false,'Buying bitcoin?']);
  selling.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Home',bubbles:true}));flushSync();
  assert.equal(f.field('side').value,'offer');assert.equal(document.activeElement===selling,true);
  assert.deepEqual(words(),['Price','Condition, size and anything a buyer should know',true,'Selling bitcoin?']);
});

test('transport category reveals its type and areas; delivery reveals destinations',()=>{
  const f=fixture();f.composer.open();
  f.field('category').value='transport';fire(f.field('category'),'change');
  assert.equal(f.$('#post-transport-type').hidden,false);assert.equal(f.field('transportType').disabled,false);assert.equal(f.$('.post-service-areas').hidden,false);
  const fields=f.$('#post-delivery-fields');assert.equal(fields.hidden,true);
  f.field('shippingEnabled').checked=true;fire(f.field('shippingEnabled'),'change');
  assert.equal(fields.hidden,false);assert.equal(fields.disabled,false);
  const add=f.$('#post-country-add');add.value='FI';fire(add,'change');add.value='SE';fire(add,'change');
  assert.equal(add.value,'');assert.equal(add.querySelector('option[value=FI]').disabled,true);
  const chips=[...f.$('#post-delivery-countries').children];
  assert.deepEqual(chips.map(chip=>chip.getAttribute('aria-label')),['Remove Finland','Remove Sweden']);
  chips[0].click();
  assert.deepEqual([...f.$('#post-delivery-countries').children].map(chip=>chip.textContent),['Sweden ×']);assert.equal(add.querySelector('option[value=FI]').disabled,false);
});

test('selected files are listed and removable before upload',()=>{
  const f=fixture();f.composer.open();
  const input=f.$('#post-files');
  Object.defineProperty(input,'files',{configurable:true,get:()=>[new File(['a'],'a.pdf',{type:'application/pdf'}),new File(['b'],'b.pdf',{type:'application/pdf'})]});
  fire(input,'change');
  assert.deepEqual([...f.$('#post-file-list').children].map(row=>row.querySelector('span').textContent),['a.pdf','b.pdf','Add more']);
  f.root.querySelector('[aria-label="Remove a.pdf"]').click();
  assert.deepEqual([...f.$('#post-file-list').children].map(row=>row.querySelector('span').textContent),['b.pdf','Add more']);
  Object.defineProperty(input,'files',{configurable:true,get:()=>Array.from({length:8},(_,index)=>new File(['x'],index+'.pdf'))});
  fire(input,'change');
  assert.equal(f.$('#post-error').textContent,'Choose up to 8 photos or files.');
});

test('preview never publishes; only the explicit Publish control signs and queues the listing',async()=>{
  const f=fixture();f.composer.open();
  f.type('title','Oak desk');f.type('price','95');f.type('description','Solid oak.');
  f.review();
  assert.equal(f.$('#post-error').textContent,'');assert.equal(f.$('#post-form').hidden,true);assert.equal(f.$('#post-preview').hidden,false);assert.equal(f.root.classList.contains('showing-preview'),true);
  assert.equal(f.$('h2').textContent,'Preview');assert.equal(document.activeElement===f.$('h2'),true);
  assert.equal(f.$('#post-preview-content h1').textContent,'Oak desk');assert.equal(f.$('#post-publish').textContent,'Publish listing');
  assert.equal(f.signed.length,0);assert.equal(f.published.length,0);
  f.$('#post-edit').click();
  assert.equal(f.$('#post-form').hidden,false);assert.equal(f.$('#post-preview-content').children.length,0);assert.equal(f.$('h2').textContent,'Post a listing');
  assert.equal(f.field('title').value,'Oak desk');
  f.review();f.$('#post-publish').click();
  assert.equal(f.$('#post-publish').textContent,'Saving…');assert.equal(f.$('#post-publish').disabled,true);assert.equal(f.field('title').disabled,true);
  await settle();flushSync();
  assert.equal(f.signed.length,1);assert.equal(f.published.length,2);
  const [event,{receipt,showSaved}]=f.published;assert.equal(event.id,f.signed[0].id);assert.equal(receipt.queued,true);assert.equal(showSaved,true);
  assert.equal(f.root.hidden,true);assert.equal(f.field('title').value,'');assert.equal(f.field('title').disabled,false);
  assert.equal(f.$('#post-form').hidden,false);assert.equal(f.$('#post-publish').textContent,'Publish listing');
});

test('one tap publishes from the form, Enter does not, and an unreadable price stops it there',async()=>{
  const f=fixture();f.composer.open();f.type('title','Oak desk');f.type('price','abc12');f.publish();await settle();
  assert.match(f.$('#post-error').textContent,/price/i);assert.equal(f.signed.length,0);assert.equal(f.$('#post-form').hidden,false);
  f.type('price','95');const enter=new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true});f.field('title').dispatchEvent(enter);assert.equal(enter.defaultPrevented,true);
  f.publish();assert.equal(f.$('#post-submit').textContent,'Saving…');await settle();flushSync();
  assert.equal(f.signed.length,1);assert.equal(f.published[1].showSaved,true);assert.equal(f.root.hidden,true);
});

test('publishing from the form without a signer comes back to the form, with everything still there',()=>{
  const f=fixture({canSign:false});f.composer.open();f.type('title','Lamp');f.publish();
  assert.deepEqual(f.shown,[{posting:true,reason:'Your listing comes next. Buyers see this name and can write to you here.'}]);f.composer.hide({preservePending:true});f.ready();
  assert.equal(f.$('#post-form').hidden,false);assert.equal(f.field('title').value,'Lamp');assert.equal(f.signed.length,0);
});

test('publishing without a signer asks for an account and resumes the composer when ready',()=>{
  const f=fixture({canSign:false});f.composer.open();
  f.type('title','Lamp');f.review();f.$('#post-publish').click();
  assert.deepEqual(f.shown,[{posting:true,reason:'Your listing comes next. Buyers see this name and can write to you here.'}]);assert.equal(f.signed.length,0);
  f.composer.hide({preservePending:true});assert.equal(f.root.hidden,true);
  f.ready();assert.equal(f.root.hidden,false);assert.equal(f.$('#post-preview').hidden,false,'the reviewed draft is still waiting for Publish');
});

test('preview fixtures cannot be posted to the live market',()=>{
  const f=fixture({preview:true});f.composer.open();
  f.type('title','Lamp');f.review();f.$('#post-publish').click();
  assert.equal(f.$('#post-error').textContent,'Switch to the live market to post.');assert.equal(f.signed.length,0);
});

test('editing an own listing fills the form and keeps its expiry by default',()=>{
  const f=fixture(),listing={author:owner,identifier:'desk-1',side:'request',title:'Desk',description:'Wanted',price:'10',currency:'EUR',location:'Helsinki',category:'home',tags:['home','oak'],originalTags:[['shipping_option','30406:x:y']],createdAt:1};
  f.composer.edit({...listing,author:'someone-else'});assert.equal(f.root.hidden,true);
  f.composer.edit(listing);
  assert.equal(f.$('h2').textContent,'Edit listing');assert.equal(f.field('side').value,'request');assert.equal(f.field('title').value,'Desk');assert.equal(f.field('tags').value,'oak');
  const keep=f.$('option[value=keep]');assert.equal(f.field('expiration').value,'keep');assert.equal(keep.hidden,false);assert.equal(keep.disabled,false);assert.match(keep.textContent,/^Keep current \(/);
  assert.equal(f.$('#post-remove-delivery').hidden,false);assert.equal(f.$('#post-delivery-hint').textContent,'Existing delivery options are kept unless you change these fields. Then choose the destinations again.');
  f.$('#post-remove-delivery').click();
  assert.equal(f.$('#post-remove-delivery').hidden,true);assert.equal(f.$('#post-delivery-hint').textContent,'Existing delivery will be removed when you publish.');
  assert.equal(f.composer.prefill({side:'offer',category:'other',title:'Other'}),false);
  assert.equal(f.field('title').value,'Desk');assert.match(f.$('.post-resumed').textContent,/You haven’t saved these changes yet\./);
  f.$('#post-start-over').click();
  assert.equal(f.$('h2').textContent,'Post a listing');assert.equal(f.field('title').value,'Other');assert.equal(f.$('.post-resumed'),null);
});

test('protected payment can be added to a listing that never offered it, and is not added by itself',async t=>{
  const provider=globalThis.IrisEscrowDefault,storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  globalThis.IrisEscrowDefault={profile:'9'.repeat(64)};Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null,setItem(){}}});
  t.after(()=>{globalThis.IrisEscrowDefault=provider;if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete globalThis.localStorage;});
  const f=fixture(),box=()=>f.$('.post-trade-tools input[type=checkbox]'),shown=()=>!f.$('.post-trade-tools').hidden&&!box().closest('label').hidden;
  const listing={author:owner,identifier:'desk-1',side:'offer',title:'Desk',description:'Oak',price:'10',currency:'EUR',location:'Helsinki',category:'home',tags:['home'],originalTags:[],createdAt:1};
  f.composer.edit(listing);assert(shown());assert.equal(box().checked,false);assert.equal(f.$('.post-bitcoin').hidden,true);
  box().checked=true;box().dispatchEvent(new Event('change',{bubbles:true}));flushSync();
  f.review();f.$('#post-publish').click();await settle();flushSync();
  assert(f.signed.at(-1).tags.some(tag=>tag[0]==='iris-escrow'));
  // One that has it keeps it, and the next new listing starts as usual.
  f.composer.edit({...listing,escrow:{trade:'goods'}});assert(!shown());
  f.composer.open();f.$('#post-start-over').click();assert(shown()&&box().checked);
});
test('an unfinished listing is kept until its writer starts over',()=>{
  const f=fixture();f.composer.open();assert.equal(f.$('.post-resumed'),null);
  f.type('title','Lamp');f.type('price','12');f.composer.hide();f.composer.open();
  assert.equal(f.field('title').value,'Lamp');assert.match(f.$('.post-resumed').textContent,/We kept what you wrote\./);
  f.$('#post-start-over').click();
  assert.equal(f.root.hidden,false);assert.equal(f.field('title').value,'');assert.equal(f.field('price').value,'');assert.equal(f.$('.post-resumed'),null);
});

test('a new listing never starts on the edit-only expiry choice',()=>{
  const f=fixture();
  // Browsers select the hidden "Keep current" option when it is inserted before the generated choices.
  f.field('expiration').value='keep';
  assert.equal(f.composer.prefill({side:'offer',category:'transport',title:'Courier · Kallio',tags:['parcel']}),true);
  assert.equal(f.field('expiration').value,'90d','new listings default to three months');assert.equal(f.field('title').value,'Courier · Kallio');
});

test('offering escrow services asks only what an escrow provider can answer',()=>{
  const f=fixture(), shown=name=>!f.field(name).closest('[hidden]');
  assert.equal(f.composer.prefill({side:'offer',category:'services',title:'Escrow services',tags:['escrow-provider']}),true);
  assert.equal(shown('category'),false);assert.equal(shown('location'),false);assert.equal(f.$('.post-side-tabs').hidden,true);
  assert.equal(shown('title'),true);assert.equal(shown('price'),true);assert.match(f.field('description').placeholder,/settle disputes/);
  assert.equal(f.field('category').value,'services');
});

test('a prefilled announcement stays an editable draft',()=>{
  const f=fixture();
  assert.equal(f.composer.prefill({side:'request',category:'transport',title:'Ride to Tampere',tags:['passenger']}),true);
  assert.equal(f.root.hidden,false);assert.equal(f.field('side').value,'request');assert.equal(f.field('title').value,'Ride to Tampere');
  assert.equal(f.field('transportType').value,'passenger');assert.equal(f.$('#post-transport-type').hidden,false);
  assert.equal(f.$('#post-form').hidden,false);assert.equal(f.signed.length,0);assert.equal(f.published.length,0);
});

test('the words of a service follow its kind until somebody writes their own',()=>{
  const f=fixture(),offer=(title,...tags)=>f.composer.prefill({side:'offer',category:'transport',title,description:title+' in Espoo.',location:'Espoo',tags:['courier',...tags]});
  const kind=value=>{f.field('transportType').value=value;fire(f.field('transportType'),'change');return [f.field('title').value,f.field('description').value];};
  assert.equal(offer('Rides','passenger'),true);
  assert.deepEqual(kind('parcel'),['Deliveries','Deliveries in Espoo.']);assert.deepEqual(kind('both'),['Deliveries and rides','Deliveries and rides in Espoo.']);
  // Nothing was written yet, so another choice on the page before starts over.
  f.composer.hide();assert.equal(offer('Rides','passenger'),true);
  f.composer.hide();assert.equal(offer('Deliveries','parcel'),true);assert.equal(f.field('title').value,'Deliveries');assert.equal(f.field('transportType').value,'parcel');assert.equal(f.$('.post-resumed'),null);
  f.type('title','Cargo bike');assert.deepEqual(kind('passenger'),['Cargo bike','Rides in Espoo.']);
  f.composer.hide();assert.equal(offer('Rides','passenger'),false,'what somebody wrote is kept');assert.equal(f.field('title').value,'Cargo bike');
});

/** What a browser keeps between two visits. */
function browserDrafts(){
  const rows=new Map(),calls=[];
  return {rows,calls,drafts:{
    read:async who=>rows.has(who)?structuredClone(rows.get(who)):undefined,
    write:async(who,draft,files)=>{calls.push(files?.length);rows.set(who,{draft:structuredClone(draft),files:files??rows.get(who)?.files??[]});},
    remove:async(who,id)=>{if(rows.get(who)?.draft.id===id)rows.delete(who);},
  }};
}
const saved=async t=>{t.mock.timers.tick(350);await settle();};
test('a half-written listing is still there after the page is loaded again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {rows,calls,drafts}=browserDrafts(),before=fixture({drafts});before.composer.open();
  before.$('[data-post-side=request]').click();before.type('title','Old chair');before.type('price','12');before.type('description','Two legs');
  before.field('shippingEnabled').checked=true;fire(before.field('shippingEnabled'),'input');fire(before.field('shippingEnabled'),'change');before.type('shippingPrice','4');
  await saved(t);assert.equal(rows.get(owner).draft.values.title,'Old chair');assert.deepEqual(calls,[0],'typing is saved once, when it pauses');
  before.type('title','Old wooden chair');await saved(t);assert.deepEqual(calls,[0,undefined],'photos are not saved again with every word');
  const {id}=rows.get(owner).draft;
  const after=fixture({drafts});await settle();after.composer.open();
  assert.match(after.$('.post-resumed').textContent,/We kept what you wrote/);
  assert.deepEqual(['title','price','description','shippingPrice','side'].map(name=>after.field(name).value),['Old wooden chair','12','Two legs','4','request']);
  assert.equal(after.field('shippingEnabled').checked,true);assert.equal(after.$('#post-delivery-fields').hidden,false);
  after.review();assert.equal(after.$('#post-error').textContent,'');after.$('#post-publish').click();await settle();await settle();
  assert.equal(after.signed.at(-1).tags.find(tag=>tag[0]==='d')[1],id,'posting it twice around a reload changes one listing');
  await saved(t);assert.equal(rows.size,0,'a posted listing is not offered again');
});
test('a kept listing arrives in a form that is already open, moves along when its writer signs in, and can be thrown away',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {rows,drafts}=browserDrafts();let who='';
  const guest=fixture({drafts,who:()=>who});guest.composer.open();guest.type('title','Lamp');await saved(t);assert.deepEqual([...rows.keys()],['']);
  who=owner;const later=fixture({drafts,who:()=>who});later.composer.open();assert.equal(later.field('title').value,'');
  await settle();flushSync();assert.equal(later.field('title').value,'Lamp');assert.match(later.$('.post-resumed').textContent,/We kept/);
  later.type('price','3');await saved(t);assert.deepEqual([...rows.keys()],[owner]);
  later.$('#post-start-over').click();await saved(t);assert.equal(rows.size,0);assert.equal(later.field('title').value,'');
});
test('somebody else in the same browser does not see it, and changing another listing leaves it alone',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {rows,drafts}=browserDrafts(),writer=fixture({drafts});writer.composer.open();writer.type('title','Lamp');await saved(t);
  const other=fixture({drafts,who:()=>'f'.repeat(64)});await settle();other.composer.open();await settle();assert.equal(other.field('title').value,'');
  const event=finalizeEvent({kind:30402,created_at:1700000000,content:'Oak',tags:[['d','desk'],['title','Desk'],['k','sell'],['t','other'],['price','5','EUR'],['status','active']]},secret);
  const {parseEvent}=await import('../src/market.ts');
  writer.type('title','Tall lamp');writer.composer.edit(parseEvent(event));writer.type('title','Oak desk');await saved(t);
  assert.equal(rows.get(owner).draft.values.title,'Tall lamp');
  writer.$('#post-start-over')?.click();
});
