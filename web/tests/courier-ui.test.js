import test from 'node:test';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {courierListingType,courierListings,courierServiceDraft,courierJobs,orderReviewParticipants,setupCourierWorkspace} from '../src/courier-ui.ts';
import {serviceAreaCircle} from '../src/service-area.ts';

// Assertions follow clicks and submits directly, so apply Svelte's updates synchronously.
const nativeClick=window.HTMLElement.prototype.click;
window.HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const submit=root=>{root.querySelector('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));flushSync();};
const all=node=>[node,...node.querySelectorAll('*')];
// The innermost element whose whole text matches.
const find=(node,text)=>all(node).filter(child=>child.textContent===text).at(-1);
const areaInput=root=>root.querySelector('input');
const author='a'.repeat(64),buyer='b'.repeat(64),courier='c'.repeat(64),outsider='d'.repeat(64);
const pickup=serviceAreaCircle([24.94,60.17],10),serviceAreas={pickup,destination:pickup};
const listing=(id,tags=['parcel'],extra={})=>({id,author,title:`Request ${id}`,side:'request',category:'transport',tags,location:'Helsinki',status:'active',createdAt:10,...extra});
const order=(extra={})=>({id:'order',buyer,seller:author,items:[{id:'item',title:'Parcel',price:'10',currency:'EUR',quantity:1}],status:'accepted',shipment:{stops:[{id:'pickup',status:'pending',courierPubkey:courier}]},updatedAt:10,archived:false,...extra});
function fixture(options={}){
  let owner=courier,rows=[listing('parcel'),listing('ride',['passenger'])],jobs=[order()],moreCalls=0;
  const announced=[],edited=[],opened=[],reviewed=[],storage=new Map();let signIns=0;
  let selected=null;const picker={element:document.createElement('section'),getValue:()=>selected,validate:()=>selected,setValue:value=>{selected=value;},async show(){this.element.hidden=false;},hide(){this.element.hidden=true;},async destroy(){this.element.remove();}};
  const ui=setupCourierWorkspace({getListings:()=>rows,getOwner:()=>owner,getOrders:()=>jobs,onListing:item=>opened.push(item),onAnnounce:value=>announced.push(value),onEditListing:item=>edited.push(item),onReviews:key=>reviewed.push(key),onSignIn:()=>signIns++,renderOrder:job=>{const button=document.createElement('button');button.textContent=`Job ${job.id}`;return button;},storage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},createAreaPicker:()=>picker,...options});
  if(options.section!==null)ui.element.querySelector('nav button').click();
  return {ui,picker,root:ui.element,announced,edited,opened,reviewed,storage,get signIns(){return signIns;},setRows:value=>{rows=value;ui.refresh();},setOwner:value=>{owner=value;ui.refresh();}};
}

test('only explicit transport service tags classify gigs, including passenger-only courier listings',()=>{
  assert.equal(courierListingType(listing('x',['transport'])) ,null);
  assert.equal(courierListingType(listing('x',[],{title:'Buy a passenger car'})),null);
  assert.equal(courierListingType(listing('x',['courier','passenger'])),'passenger');
  assert.equal(courierListingType(listing('x',['Delivery'])),'parcel');
  assert.equal(courierListingType(listing('x',['ride','parcel'])),'both');
});

test('work uses actual active requests, excludes own listings and checks expiry and submitted area',()=>{
  const rows=[listing('yes'),listing('old',['parcel'],{expiration:9}),listing('zero',['parcel'],{expiration:0}),listing('sold',['parcel'],{status:'sold'}),listing('offer',['parcel'],{side:'offer'}),listing('own',['parcel'],{author:courier}),listing('other',['parcel'],{location:'Turku'}),listing('ride',['ride'])];
  assert.deepEqual(courierListings(rows,{owner:courier,area:' HELSINKI ',now:10}).map(item=>item.id),['yes']);
  assert.deepEqual(courierListings(rows,{owner:courier,type:'passenger',now:10}).map(item=>item.id),['ride']);
  assert.deepEqual(courierListings([rows[0],rows[0]],{now:10}).map(item=>item.id),['yes']);
});

test('service draft keeps area explicit and public, with shared listing tags and no automatic publication',()=>{
  for(const type of ['parcel','passenger','both']){
    const value=courierServiceDraft(type,' Helsinki ',serviceAreas);assert.equal(value.side,'offer');assert.equal(value.category,'transport');assert.equal(value.location,'Helsinki');assert.equal(value.price,'');assert.equal(courierListingType(value),type);
    assert.deepEqual(Object.keys(value).sort(),['category','description','location','price','serviceAreas','side','tags','title']);assert.deepEqual(value.serviceAreas,serviceAreas);
  }
  assert.equal(courierServiceDraft('parcel','',serviceAreas).location,'');
  for(const area of ['x'.repeat(161),'a\nb'])assert.throws(()=>courierServiceDraft('parcel',area,serviceAreas),/area name/);
  assert.equal(courierServiceDraft('parcel','Helsinki').location,'Helsinki');assert(!('serviceAreas' in courierServiceDraft('parcel','Helsinki')));
  assert.throws(()=>courierServiceDraft('parcel',''),/city or area/);
  assert.throws(()=>courierServiceDraft('parcel','Helsinki',{pickup}),/destination area/);
  assert.throws(()=>courierServiceDraft('unknown','Helsinki'));
});

test('private jobs require assignment, omit archived records and put active work first',()=>{
  const rows=[order({id:'done',status:'delivered',updatedAt:50}),order({id:'active'}),order({id:'archived',archived:true}),order({id:'unassigned',shipment:{stops:[]}})];
  assert.deepEqual(courierJobs(rows,courier).map(job=>job.id),['active','done']);
  assert.deepEqual(courierJobs(rows,outsider),[]);assert.deepEqual(courierJobs(rows,undefined),[]);
});

test('completed-job review links work in both directions without exposing order details or enabling self reviews',()=>{
  const delivered=order({status:'delivered',shipment:{stops:[{courierPubkey:courier},{courierPubkey:courier}]}});
  assert.deepEqual(orderReviewParticipants(delivered,buyer),[{pubkey:author,label:'Seller'},{pubkey:courier,label:'Courier'}]);
  assert.deepEqual(orderReviewParticipants(delivered,courier),[{pubkey:buyer,label:'Customer'},{pubkey:author,label:'Seller'}]);
  assert.deepEqual(orderReviewParticipants(delivered,outsider),[]);
  assert.deepEqual(orderReviewParticipants(order(),buyer),[]);
  assert.deepEqual(orderReviewParticipants({...delivered,status:'cancelled'},buyer),[]);
});

test('someone with a job sees it first; a page in use stays open; others start with finding work',()=>{
  const pressed=root=>root.querySelector('nav [aria-pressed="true"]').textContent;
  const busy=fixture({section:null});assert.equal(pressed(busy.root),'My jobs · 1');assert(find(busy.root,'Job order'));
  find(busy.root,'Find work').click();busy.ui.refresh();assert.equal(pressed(busy.root),'Find work');busy.ui.destroy();
  const free=fixture({section:null});free.setOwner(outsider);assert(find(free.root,'My jobs'),'no count without a job');free.ui.destroy();
});

test('a new job without a route counts for its courier only',()=>{
  const job=order({seller:courier,deliveryRequest:{pickup:{},destination:{}},shipment:{stops:[]}});
  assert.deepEqual(courierJobs([job],courier).map(item=>item.id),['order']);assert.deepEqual(courierJobs([job],buyer),[]);
});

test('workspace defaults to parcels, preserves preference, and never treats untagged purchases as work',()=>{
  const f=fixture();assert(find(f.root,'Request parcel'));assert.equal(find(f.root,'Request ride'),undefined);
  find(f.root,'Rides').click();assert(find(f.root,'Request ride'));assert.equal(find(f.root,'Request parcel'),undefined);
  assert.equal(f.storage.get('market-courier-type-v1'),'passenger');
  find(f.root,'Both').click();assert(find(f.root,'Request parcel'));assert(find(f.root,'Request ride'));
  f.setRows([listing('car',[],{title:'Buying a car'})]);assert(find(f.root,'No matching requests'));assert.equal(find(f.root,'Buying a car'),undefined);f.ui.destroy();
});

test('public feed refresh leaves area input mounted and typing does not apply a new filter',()=>{
  const f=fixture(),area=areaInput(f.root);
  area.value='Turku';f.ui.refresh();assert.ok(areaInput(f.root)===area,'the same input stays mounted');assert.equal(area.value,'Turku');assert(find(f.root,'Request parcel'));
  submit(f.root);assert(find(f.root,'No matching requests'));
  area.value='Helsinki';submit(f.root);assert(find(f.root,'Request parcel'));f.ui.destroy();
});

test('announcing opens a draft only on explicit submit; existing service edit uses original listing',()=>{
  const f=fixture(),mine=listing('my-service',['courier','passenger'],{author:courier,side:'offer'});f.setRows([mine]);
  find(f.root,'Rides').click();find(f.root,'My service').click();assert.equal(f.announced.length,0);
  submit(f.root);assert.equal(f.announced.length,0);assert(find(f.root,'Enter a city or area, or choose one on the map.'));
  const area=areaInput(f.root);area.value='Helsinki';f.ui.refresh();assert.equal(f.announced.length,0);
  f.picker.setValue(serviceAreas);
  submit(f.root);
  assert.equal(f.announced.length,1);assert.equal(f.announced[0].location,'Helsinki');assert.deepEqual(f.announced[0].tags,['courier','passenger']);
  find(f.root,'Edit listing').click();assert.ok(f.edited[0]===mine);find(f.root,'My reviews').click();assert.deepEqual(f.reviewed,[courier]);f.ui.destroy();
});

test('signed-out work browsing stays public, private jobs require sign-in, and identity change clears drafts',()=>{
  const f=fixture();f.setOwner(undefined);assert(find(f.root,'Request parcel'));
  find(f.root,'My jobs').click();find(f.root,'Sign in to see your jobs').click();assert.equal(f.signIns,1);assert.equal(find(f.root,'Job order'),undefined);
  f.setOwner(courier);assert(find(f.root,'Job order'));find(f.root,'My service').click();const area=areaInput(f.root);area.value='Unpublished area';f.picker.setValue(serviceAreas);f.setOwner(outsider);assert.equal(area.value,'');assert.equal(f.picker.getValue(),null);f.ui.hide();assert.equal(f.picker.element.hidden,true);f.ui.show();assert.equal(f.picker.element.hidden,false);f.ui.destroy();
});

test('pagination reveals the next local page before asking for more inventory and never retries automatically',async()=>{
  let requests=0;const f=fixture({loadMore:async()=>{requests++;throw Error('Offline');},pagination:()=>({hasMore:true})});f.setRows(Array.from({length:30},(_,i)=>listing(`item${i}`)));
  const cards=()=>[...f.root.querySelectorAll('.order-card-title')].filter(node=>node.textContent.startsWith('Request item'));
  assert.equal(cards().length,24);find(f.root,'Load more').click();await settle();assert.equal(cards().length,30);assert.equal(requests,0);
  find(f.root,'Load more').click();await settle();assert.equal(requests,1);assert(find(f.root,'Could not load more requests. Try again.'));f.ui.refresh();assert.equal(requests,1);f.ui.destroy();
});

test('preview cannot announce availability and untrusted listing text is never interpreted as markup',()=>{
  const preview=fixture({isPreview:()=>true});find(preview.root,'My service').click();assert.equal(find(preview.root,'Offer service').disabled,true);submit(preview.root);assert.equal(preview.announced.length,0);preview.ui.destroy();
  const f=fixture();f.setRows([listing('x',['parcel'],{title:'<img src=x onerror=alert(1)>'})]);assert(find(f.root,'<img src=x onerror=alert(1)>'));assert.equal(f.root.querySelector('img'),null,'listing text never becomes markup');f.ui.destroy();
});

test('a job shows that its payment came although the order itself stays the same, and an unchanged card stays',()=>{
  const job=order(),jobs=[job];let step='Waiting for payment';
  const ui=setupCourierWorkspace({getListings:()=>[],getOwner:()=>courier,getOrders:()=>jobs,renderOrder:item=>Object.assign(document.createElement('button'),{textContent:item.id+' '+step})});
  ui.refresh();flushSync();ui.element.querySelectorAll('nav button')[1].click();
  const card=find(ui.element,'order Waiting for payment');assert(card);
  ui.refresh();flushSync();assert.equal(find(ui.element,'order Waiting for payment'),card);
  step='Collect payment';ui.refresh();flushSync();
  assert(find(ui.element,'order Collect payment'));assert(!find(ui.element,'order Waiting for payment'));
});
