import test from 'node:test';
import {getEncodedToken} from '@cashu/cashu-ts';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {createBasket} from '../src/basket.ts';
globalThis.Event=window.Event;

// Assertions follow clicks directly, so apply Svelte's updates synchronously.
const nativeClick=HTMLElement.prototype.click;
HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
let visibility='visible';
Object.defineProperty(document,'visibilityState',{get:()=>visibility,configurable:true});
document.hasFocus=()=>true;
document.documentElement.dataset.appearance='light';
const geo={calls:[],cleared:[],watchPosition(success,failure,options){this.calls.push({success,failure,options});return this.calls.length;},clearWatch(id){this.cleared.push(id);}};
Object.defineProperty(navigator,'geolocation',{value:geo,configurable:true});
globalThis.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
const {setupPeople}=await import('../src/people.ts');setupPeople({getRelays:()=>[],isPreview:()=>true});
const {setupOrders}=await import('../src/orders-ui.ts');
const all=node=>[node,...node.querySelectorAll('*')];
// The innermost element whose whole text matches.
const find=(node,text)=>all(node).filter(element=>element.textContent===text).at(-1);
const submit=form=>{form.dispatchEvent(new SubmitEvent('submit',{bubbles:true,cancelable:true}));flushSync();};
const buyer='b'.repeat(64),seller='a'.repeat(64),courier='c'.repeat(64);
function fixture({signedOut=false,delivered=false,eta=undefined,buyerView=false,offers=[],payment=undefined,escrow,basket,requestOrder,pagination,loadMore,onCollect,onTakeBack,onBringBack,onLookFor,onFindOther,onListing,onSale,onTakeDown,backup,hasListings,current,satsFor,ratingOf}={}){
  visibility='visible';geo.calls=[];geo.cleared=[];
  let state={status:signedOut?'signed-out':'ready',ownerPubkey:signedOut?undefined:buyerView?buyer:courier,orders:[],conversations:[]},reads=0,signIns=0;
  const listeners=new Set(),updates=[],reviews=[],announced=[],deliveries=[],payments=[];
  const job={id:'job',buyer,seller,payment,items:[{id:'item',title:'Private parcel',price:'10',currency:'EUR',quantity:1}],status:delivered?'delivered':'accepted',createdAt:100,updatedAt:100,shipment:{eta,stops:[{id:'pickup',label:'Pickup',address:'Private pickup',status:'pending',...(buyerView?{}:{courierPubkey:courier})}]},archived:false,sync:'queued',locationFresh:false};state.orders=[job];
  const account={state:()=>state,backup:()=>backup??null,showAccount:()=>signIns++,closeAccount(){},onState:fn=>{listeners.add(fn);return()=>listeners.delete(fn);},messaging:{requestOrder,requestDelivery:async(id,service,destination,pickup,note)=>{deliveries.push({id,service,destination,pickup,note});const result={...job,id:'delivery',seller:service.author,deliveryRequest:{pickup:job.shipment.stops[0],destination}};state.orders.push(result);return result;},updateOrder:async(id,patch)=>{updates.push({id,patch});}}};
  const page=document.createElement('main');document.body.append(page);
  const ui=setupOrders({searchPlaces:async()=>[],account,page,escrow,basket,onCollect,onTakeBack,onBringBack,onLookFor,onFindOther,onListing,onSale,onTakeDown,hasListings,current,satsFor,ratingOf,onReceiveToken(){},onPay:(order,{warning,...options})=>payments.push({id:order.id,...options,...(warning?.(order)?{warning:warning(order)}:{})}),onReview:key=>reviews.push(key),courier:{pagination,loadMore,getListings:()=>{reads++;return[...offers,{id:'public',author:seller,title:'Public parcel request',tags:['parcel'],category:'transport',side:'request',status:'active'}];},onListing(){},onAnnounce:value=>announced.push(value)}});
  return{ui,page,job,account,updates,reviews,announced,deliveries,payments,get reads(){return reads;},get signIns(){return signIns;},setState:patch=>{state={...state,...patch};for(const fn of listeners)fn(state);},cleanup(){try{globalThis.sessionStorage?.clear();}catch{}window.dispatchEvent(new window.Event('pagehide'));page.remove();}};
}

test('arrival countdown advances without network updates or replacing controls and disappears on completion',t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:1000000});
  const f=fixture({eta:1120});try{
    f.ui.open('job');const headline=find(f.page,'About 2 min'),button=find(f.page,'Share live location');assert(headline);
    t.mock.timers.tick(75000);assert.equal(headline.textContent,'Less than a minute');assert(find(f.page,'Share live location')===button);
    t.mock.timers.tick(45000);assert.equal(headline.textContent,'Taking longer than expected');
    f.job.status='delivered';f.setState({});assert.equal(find(f.page,'Estimated arrival'),undefined);
  }finally{f.cleanup();}
});

test('asking for payment shows the agreed price, also when nobody knows its worth in sats',async()=>{
  const f=fixture({delivered:true});try{
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    find(f.page,'Request payment').click();await settle();
    const form=f.page.querySelector('.order-payment-form');
    assert.match(form.querySelector('.order-basket-row').textContent,/^Agreed price.*10/);
    assert.equal(form.querySelector('input').value,'');assert.match(form.textContent,/exchange rate isn’t available right now, so enter the amount yourself/);
  }finally{f.cleanup();}
});

test('a seller accepts and asks for the agreed price in one press, and can still do only one of them',async()=>{
  const f=fixture();try{
    f.job.status='requested';f.job.items[0].price='2500';f.job.items[0].currency='TESTSAT';f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    const names=()=>[...f.page.querySelectorAll('.order-actions button')].map(b=>b.textContent.trim());
    assert.deepEqual(names().slice(0,2),['Accept and ask for 2,500 test sats','Accept only']);
    find(f.page,'Accept and ask for 2,500 test sats').click();await settle();await settle();
    assert.deepEqual(f.updates.map(u=>u.patch??u[1]),[{status:'accepted'},{payment:{amount:'2500',mint:'https://testnut.cashu.space',unit:'sat',status:'requested'}}]);
    // Accepted earlier, or the second half did not go through: one press asks for it.
    f.updates.length=0;f.job.status='accepted';f.job.fulfillment='merchant-delivery';f.setState({});
    assert(find(f.page,'Ask for another amount'));find(f.page,'Ask for 2,500 test sats').click();await settle();await settle();
    assert.deepEqual(f.updates.map(u=>u.patch??u[1]),[{payment:{amount:'2500',mint:'https://testnut.cashu.space',unit:'sat',status:'requested'}}]);
    // Without a known price there is nothing to ask for yet.
    f.job.status='requested';f.job.items[0].currency='XYZ';f.setState({});
    assert.equal(names()[0],'Accept order');assert(!names().some(name=>/ask for/i.test(name)));
  }finally{f.cleanup();}
});

test('a price in euros stands beside the sats it asks for',async()=>{
  const f=fixture({satsFor:()=>10936});try{
    f.job.status='requested';f.job.items[0].price='5';f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    assert.match(f.page.querySelector('.order-actions button').textContent,/^Accept and ask for 10,936 sats \(.*5.*\)$/);
  }finally{f.cleanup();}
});

test('when no usual payment service takes new money, the seller chooses where to be paid',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {DEFAULT_SUPPORTED_MINTS,mintRefused}=await import('../src/wallet/mints.ts');DEFAULT_SUPPORTED_MINTS.forEach(mintRefused);
  const f=fixture();try{
    f.job.status='requested';f.job.items[0].price='2500';f.job.items[0].currency='SATS';f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    find(f.page,'Accept and ask for 2,500 sats').click();
    // The wallet gets three seconds to name a service of its own.
    for(let i=0;i<10&&!f.page.querySelector('.order-payment-form');i++){await settle();t.mock.timers.tick(3000);await settle();flushSync();}
    assert(f.page.querySelector('.order-payment-form'));
    assert.deepEqual(f.updates.map(u=>u.patch??u[1]),[{status:'accepted'}]);
  }finally{f.cleanup();}
});

test('someone with orders is asked to back up their profile until they have',async()=>{
  globalThis.localStorage??=window.localStorage;let copies=0;
  const backup={copy:async()=>{copies++;}},ask=async(run,options)=>{const f=fixture({buyerView:true,...options});try{f.ui.open();await run(f);}finally{f.cleanup();}};
  try{
    await ask(f=>assert.equal(find(f.page,'Don’t lose your profile'),undefined));
    await ask(async f=>{
      const card=f.page.querySelector('.backup-reminder'),words=card.querySelector('p').textContent,buttons=[...card.querySelectorAll('button')];
      find(f.page,'Copy backup key').click();await settle();assert.equal(copies,1);assert(find(f.page,'Copied'));assert(find(f.page,'I saved it'));
      assert.equal(card.querySelector('p').textContent,words,'the card says the same');assert.deepEqual([...card.querySelectorAll('button')],buttons,'and its buttons stay in place');
    },{backup});
    // Copying alone is not saving.
    await ask(async f=>{find(f.page,'Later').click();await settle();assert.equal(find(f.page,'Don’t lose your profile'),undefined);},{backup});
    await ask(f=>assert.equal(find(f.page,'Don’t lose your profile'),undefined),{backup});
    window.localStorage.clear();
    // A listing alone is enough to lose, an empty profile is not.
    await ask(async f=>{f.setState({orders:[]});assert.equal(find(f.page,'Don’t lose your profile'),undefined);},{backup});
    await ask(async f=>{f.setState({orders:[]});assert(find(f.page,'Don’t lose your profile'));},{backup,hasListings:()=>true});
    await ask(async f=>{assert.equal(find(f.page,'Back up on login.example').getAttribute('href'),'https://login.example/backup');find(f.page,'Back up on login.example').click();await settle();find(f.page,'I saved it').click();await settle();},{backup:{url:'https://login.example/backup'}});
    const {backupReminder}=await import('../src/backup-reminder.ts');assert.equal(backupReminder.due(buyer,Date.now()+1e11),false);
    backupReminder.later(buyer,0);assert.equal(backupReminder.due(buyer,6*86_400_000),false);assert.equal(backupReminder.due(buyer,8*86_400_000),true);
  }finally{window.localStorage.clear();}
});

test('signed-out courier workspace shows real public work without unlocking private orders',()=>{
  const f=fixture({signedOut:true});try{
    f.ui.open(undefined,'deliveries');assert(find(f.page,'Public parcel request'));assert.equal(f.signIns,0);assert.equal(geo.calls.length,0);
    find(f.page,'My jobs').click();assert.equal(find(f.page,'Private parcel'),undefined);find(f.page,'Sign in to see your jobs').click();assert.equal(f.signIns,1);
  }finally{f.cleanup();}
});

test('public courier refresh does not rebuild an open private job or start location sharing',()=>{
  const f=fixture();try{
    f.ui.open('job','deliveries');const button=find(f.page,'Share live location'),reads=f.reads;
    f.ui.refreshCourier();assert.equal(f.reads,reads);assert(find(f.page,'Share live location')===button);assert.equal(geo.calls.length,0);
  }finally{f.cleanup();}
});

test('provider gets prominent next-stop directions and an arrival action without starting GPS',async()=>{
  const f=fixture();try{
    f.ui.open('job','deliveries');
    const card=all(f.page).find(node=>node.className==='transport-next-stop');assert(card);
    assert(find(card,'Pickup'));assert(find(card,'Private pickup'));assert(find(card,'0 of 1 stops completed'));
    assert.equal(new URL(find(card,'Directions').href).searchParams.get('destination'),'Private pickup');
    find(card,'Mark arrived').click();await settle();
    assert.deepEqual(f.updates,[{id:'job',patch:{stopId:'pickup',status:'arrived'}}]);assert.equal(geo.calls.length,0);
  }finally{f.cleanup();}
});

test('live location is explicitly per-job, stoppable, and stale callbacks cannot resume it',async()=>{
  const f=fixture();try{
    f.ui.open('job','deliveries');assert.equal(geo.calls.length,0);find(f.page,'Share live location').click();assert.equal(geo.calls.length,1);
    assert.equal(find(f.page,'Stop sharing location').getAttribute('aria-pressed'),'true');
    const callback=geo.calls[0].success;callback({coords:{longitude:25.123456,latitude:60.123456}});await settle();
    assert.deepEqual(f.updates[0],{id:'job',patch:{location:{coordinates:[25.12346,60.12346],stopId:'pickup'}}});
    f.ui.refreshCourier();assert.equal(geo.cleared.length,0);find(f.page,'Stop sharing location').click();await settle();
    assert.deepEqual(geo.cleared,[1]);assert.deepEqual(f.updates.at(-1),{id:'job',patch:{location:null}});assert.equal(find(f.page,'Share live location').getAttribute('aria-pressed'),'false');
    const count=f.updates.length;callback({coords:{longitude:1,latitude:2}});await settle();assert.equal(f.updates.length,count);
  }finally{f.cleanup();}
});

test('sharing carries on to the next stop and ends with the last one',async()=>{
  const f=fixture();try{
    f.job.shipment.stops.push({id:'dropoff',label:'Destination',address:'Private door',status:'pending',courierPubkey:courier});f.setState({});
    f.ui.open('job','deliveries');find(f.page,'Share live location').click();
    const move=async(longitude)=>{geo.calls[0].success({coords:{longitude,latitude:60}});await settle();return f.updates.at(-1).patch.location;};
    assert.equal((await move(25)).stopId,'pickup');
    f.job.shipment.stops[0].status='completed';f.setState({});assert(find(f.page,'Stop sharing location'));assert.equal(geo.cleared.length,0);
    assert.equal((await move(25.1)).stopId,'dropoff');
    f.job.shipment.stops[1].status='completed';f.setState({});await settle();assert.equal(geo.cleared.length,1);assert.equal(f.updates.at(-1).patch.location,null);
  }finally{f.cleanup();}
});

test('someone who stands still or loses the signal stays on the map',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000000});
  const f=fixture();try{
    f.ui.open('job','deliveries');find(f.page,'Share live location').click();
    const {success,failure}=geo.calls[0];success({coords:{longitude:25,latitude:60}});await settle();const sent=()=>f.updates.filter(({patch})=>patch.location).length;assert.equal(sent(),1);
    t.mock.timers.tick(30000);await settle();assert.equal(sent(),2);
    failure({code:3});assert.equal(geo.cleared.length,0);
    for(let minute=0;minute<20;minute++){t.mock.timers.tick(30000);await settle();}assert(sent()<=21,'an old position is not repeated for ever');const last=sent();t.mock.timers.tick(60000);await settle();assert.equal(sent(),last);
    failure({code:1});assert.deepEqual(geo.cleared,[1]);
  }finally{f.cleanup();}
});

test('sharing goes on while a courier asks for payment, and the job is history once the money went back',async()=>{
  const f=fixture();try{
    f.setState({ownerPubkey:seller});f.job.seller=seller;f.job.deliveryRequest={pickup:{label:'A',address:'A'},destination:{label:'B',address:'B'}};
    f.job.shipment.stops=f.job.shipment.stops.map(stop=>({...stop,courierPubkey:seller}));f.setState({});
    f.ui.open('job','deliveries');await settle();find(f.page,'Share live location').click();
    find(f.page,'Request payment').click();await settle();assert.deepEqual(geo.cleared,[],'another page of the same order');
    f.ui.open('job','deliveries');await settle();assert(find(f.page,'Stop sharing location'));
  }finally{f.cleanup();}
});
test('leaving a job ends sharing; a hidden page only pauses it',async()=>{
  const f=fixture();try{
    f.ui.open('job','deliveries');find(f.page,'Share live location').click();f.ui.hide();await settle();
    assert.deepEqual(geo.cleared,[1]);assert.deepEqual(f.updates.at(-1),{id:'job',patch:{location:null}});
  }finally{f.cleanup();}
  const g=fixture(),see=async value=>{visibility=value;document.dispatchEvent(new window.Event('visibilitychange'));await settle();};try{
    g.ui.open('job','deliveries');find(g.page,'Share live location').click();
    await see('hidden');assert.deepEqual(geo.cleared,[1]);assert.deepEqual(g.updates,[]);
    await see('visible');assert.equal(geo.calls.length,2);assert(find(g.page,'Stop sharing location'));
    // Once stopped it stays stopped, and a job finished meanwhile does not start again.
    find(g.page,'Stop sharing location').click();await see('hidden');await see('visible');assert.equal(geo.calls.length,2);
    find(g.page,'Share live location').click();await see('hidden');g.job.status='delivered';g.setState({});await see('visible');assert.equal(geo.calls.length,3);
  }finally{g.cleanup();}
});

test('lock ends the GPS session without using the now-locked signer',async()=>{
  const f=fixture();try{
    f.ui.open('job','deliveries');find(f.page,'Share live location').click();f.setState({status:'locked'});await settle();
    assert.deepEqual(geo.cleared,[1]);assert.deepEqual(f.updates,[]);assert.equal(f.page.children[0].open,false);
  }finally{f.cleanup();}
});

test('completed-job review actions pass only the chosen public profile, never private shipment data',()=>{
  const f=fixture({delivered:true});try{
    f.ui.open('job','deliveries');assert.equal(find(f.page,'Share live location'),undefined);
    const buttons=all(f.page).filter(node=>node.tagName==='BUTTON'&&node.textContent==='Review');assert.equal(buttons.length,2);
    buttons[0].click();assert.deepEqual(f.reviews,[buyer]);assert.equal(f.page.children[0].open,false);assert.deepEqual(f.updates,[]);assert.deepEqual(f.announced,[]);
  }finally{f.cleanup();}
});


test('ordinary buyer order books a separate courier after reviewing private destination, preserving input across feed refresh',async()=>{
  const service={id:'courier-item',author:courier,title:'Parcel delivery',side:'offer',category:'transport',tags:['parcel'],price:'8',currency:'TESTSAT'};
  const f=fixture({buyerView:true,offers:[service]});try{
    f.ui.open('job');assert(find(f.page,'Book a courier'));find(f.page,'Book a courier').click();
    const address=all(f.page).find(el=>el.getAttribute('aria-label')==='Destination address or meeting point');address.value='A private meeting point';
    f.ui.refreshCourier();assert.equal(address.value,'A private meeting point');assert(address.isConnected);
    const choose=all(f.page).find(el=>el.tagName==='BUTTON'&&el.className.includes('order-service-option'));choose.click();
    assert(find(f.page,'Only this courier receives your destination. The merchant receives their identity and a pickup reference.'));
    const form=all(f.page).find(el=>el.className==='order-delivery-form'),carried=all(f.page).find(el=>el.getAttribute?.('name')==='carried');
    assert(carried.value,'the courier has to know what to carry');carried.value='A heavy lamp';carried.dispatchEvent(new Event('input',{bubbles:true}));submit(form);await settle();
    assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].note,'A heavy lamp');assert.equal(f.deliveries[0].id,'job');assert.equal(f.deliveries[0].service.author,courier);assert.equal(f.deliveries[0].destination.address,'A private meeting point');assert.equal(geo.calls.length,0);
  }finally{f.cleanup();}
});
test('what others say about a courier is looked up for the one that was picked, once',async()=>{
  const finn='e'.repeat(64),service=(id,author)=>({id,author,title:'Parcel delivery '+id,side:'offer',category:'transport',tags:['parcel'],price:'8',currency:'TESTSAT'}),asked=[];
  const f=fixture({buyerView:true,offers:[service('one',finn),service('two',courier)],ratingOf:async key=>{asked.push(key);return key===finn?'★ 4.5 · 2 reviews':'';}});
  const pick=async n=>{f.page.querySelectorAll('.order-service-option')[n].click();await settle();return f.page.querySelector('.order-service-row.chosen .text-button').textContent;};
  try{
    f.ui.open('job');find(f.page,'Book a courier').click();assert.deepEqual(asked,[]);
    const lines=[await pick(0),await pick(1),await pick(0)];assert.deepEqual(lines.slice(0,2).sort(),['No reviews yet · View profile','★ 4.5 · 2 reviews · View profile'].sort());
    assert.equal(lines[2],lines[0]);assert.equal(asked.length,2);
  }finally{f.cleanup();}
});
test('after a driver or courier cancels, the trip is filled in again and they come last',async()=>{
  const finn='e'.repeat(64),service=(id,author)=>({id,author,title:'Parcel delivery '+id,side:'offer',category:'transport',tags:['parcel'],price:'8',currency:'TESTSAT'});
  const f=fixture({buyerView:true,offers:[service('one',finn),service('two',courier)]}),at=Math.floor(Date.now()/1000);
  const gone={id:'gone',buyer,seller:finn,items:[{id:'one',title:'Ride',price:'8',currency:'EUR',quantity:1}],status:'cancelled',cancelledBy:finn,createdAt:at,updatedAt:at,shipment:{stops:[]},deliveryRequest:{pickup:{label:'Pickup',address:'Station'},destination:{label:'Destination',address:'Hotel'},passengers:3}};
  const typed=()=>all(f.page).filter(el=>/address or meeting point/.test(el.getAttribute?.('aria-label')??'')).map(el=>el.value);
  try{
    f.ui.buy({id:courier+':van',author:courier,title:'Van',price:'8',currency:'EUR',side:'offer',category:'transport',tags:['passenger']});assert.deepEqual(typed(),['','']);
    f.setState({orders:[f.job,gone]});
    f.ui.buy({id:courier+':van',author:courier,title:'Van',price:'8',currency:'EUR',side:'offer',category:'transport',tags:['passenger']});assert.deepEqual(typed(),['Station','Hotel']);assert.equal(f.page.querySelector('.order-people [aria-live]').textContent,'3');
    f.ui.open('job');find(f.page,'Book a courier').click();
    const options=[...f.page.querySelectorAll('.order-service-option')].map(el=>el.textContent);
    assert.match(options[0],/delivery two/);assert.match(options[1],/delivery one/);assert.match(options[1],/Couldn’t do it last time/);
  }finally{f.cleanup();}
});
test('an old problem goes away once the order moves on, and stays while nothing has changed',async()=>{
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{throw Error('This money is gone.');}});
  const messages=[],arrives=id=>{messages.push({id,text:token(10),mine:false,context:{order_id:'job'}});f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[...messages]}]});};
  const problem=()=>find(f.page,'This money is gone.'),collect=async()=>{find(f.page,'Collect 10 test sats').click();await settle();assert(problem());};
  try{
    arrives('m1');f.ui.open('job');await settle();await collect();
    f.setState({});await settle();assert(problem(),'nothing about the order changed');
    arrives('m2');await settle();assert.equal(problem(),undefined,'another payment came');
    await collect();f.job.status='cancelled';f.setState({});await settle();assert.equal(problem(),undefined,'the order is cancelled');
  }finally{f.cleanup();}
});
test('money that another device of theirs has already collected is no problem once the order says it came',async()=>{
  const {MONEY_GONE}=await import('../src/wallet/gone.ts');
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{f.job.payment={...f.job.payment,status:'received'};throw Error(MONEY_GONE);}});
  try{
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'m1',text:token(10),mine:false,context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    find(f.page,'Collect 10 test sats').click();await settle();f.setState({});await settle();
    assert(find(f.page,'Payment received'));assert.equal(find(f.page,MONEY_GONE),undefined);
  }finally{f.cleanup();}
});
test('payment uses the normal order action and keeps test funds visibly distinct',()=>{
  const f=fixture({buyerView:true,payment:{amount:'16',mint:'https://testnut.cashu.space',unit:'sat',status:'requested'}});try{
    f.ui.open('job');assert(find(f.page,'16 test sats'));assert(find(f.page,'testnut.cashu.space · Test money · no bitcoin value'));find(f.page,'Pay 16 test sats').click();assert.deepEqual(f.payments,[{id:'job',round:0}]);
    f.job.payment.status='received';f.setState({});assert(find(f.page,'Paid'));assert.equal(find(f.page,'Pay 16 test sats'),undefined);
    f.setState({ownerPubkey:seller});f.ui.open('job');assert(find(f.page,'Payment received'));
  }finally{f.cleanup();}
});


const camera=()=>({id:seller+':camera',author:seller,title:'Camera',price:'20',currency:'SATS',status:'active',side:'offer',escrow:{trade:'goods'}});
const choose=(form,label)=>{const radio=[...form.querySelectorAll('input[type=radio]')].find(el=>el.closest('label').textContent.includes(label));radio.click();return radio;};
const addressField=form=>form.querySelector('[aria-label="Delivery address or meeting point"]');
const home={label:'Delivery',address:'Home street 1'};
/** The test page cannot find the chosen option of a menu by itself, as browsers do. */
const pick=(menu,value)=>{const chosen=[...menu.options].find(option=>option.value===value),look=menu.querySelector.bind(menu);menu.querySelector=selector=>selector===':checked'?chosen:look(selector);chosen.selected=true;menu.dispatchEvent(new window.Event('change',{bubbles:true}));flushSync();};
const enter=(field,value)=>{field.value=value;field.dispatchEvent(new window.Event('input',{bubbles:true}));flushSync();};

test('checkout sends a protected order in one step with the suggested provider and shows what it does and does not do',async()=>{
  const requests=[],direct=[];
  const escrow={showJobs:()=>false,canCheckout:()=>true,newId:()=>'t'.repeat(64),total:(l,order)=>20*order.quantity,suggestedProvider:()=>({profile:courier,name:'Iris Escrow',notice:'Run by AI. No guarantee.'}),
    request:async(l,draft,saved,id)=>{requests.push({draft,id});if(requests.length===1)throw Error('Try again.');},checkout:()=>assert.fail('not needed')};
  const f=fixture({buyerView:true,escrow,requestOrder:async(l,draft)=>{direct.push(draft);return f.job;}});try{
    f.ui.buy(camera());const form=f.page.querySelector('form.order-review');
    // Enter presses the first button that sends the form, so no other one may do that, and Enter in a field does nothing.
    assert.deepEqual([...form.querySelectorAll('button')].filter(button=>button.type==='submit').map(button=>button.textContent),['Send order request']);
    for(const field of form.querySelectorAll('input')){const key=new window.Event('keydown',{bubbles:true,cancelable:true});key.key='Enter';field.dispatchEvent(key);assert(key.defaultPrevented);}
    assert(form.querySelector('input[type=radio]').checked);assert(find(form,'Run by AI. No guarantee.'));
    enter(form.querySelector('input[type=number]'),'3');form.querySelector('textarea').value='Leave it at the door';enter(addressField(form),home.address);
    assert(find(form,'Send order request'));submit(form);await settle();submit(f.page.querySelector('form.order-review'));await settle();
    // Trying again repeats the same order.
    assert.deepEqual(requests.map(r=>r.id),['t'.repeat(64),'t'.repeat(64)]);
    assert.deepEqual(requests[1].draft,{quantity:3,note:'Leave it at the door',fulfillment:'merchant-delivery',deliverTo:home});assert.equal(direct.length,0);
    choose(form,'Pay the seller directly');assert(!find(form,'Run by AI. No guarantee.'));submit(form);await settle();
    assert.equal(requests.length,2);assert.equal(direct.length,1);
  }finally{f.cleanup();}
});

test('checkout shows what delivery costs and counts it, or says to agree on it',async()=>{
  const asked=[],escrow={showJobs:()=>false,canCheckout:()=>true,newId:()=>'t'.repeat(64),total:(l,order)=>{asked.push(order);return 20;},suggestedProvider:()=>({profile:courier,name:'Iris Escrow'})};
  const f=fixture({buyerView:true,escrow});try{
    f.ui.buy({...camera(),price:'9',deliveryCost:{price:'5',currency:camera().currency}});let form=f.page.querySelector('form.order-review');
    assert.match(form.textContent,/Seller arranges delivery · /);assert.match(form.textContent,/Total with delivery\D*14/);assert.doesNotMatch(form.textContent,/Agree on the delivery cost/);
    assert.equal(asked.at(-1).fulfillment,'merchant-delivery','the protected amount includes it');
    enter(form.querySelector('input[type=number]'),'2');assert.match(form.textContent,/Total with delivery\D*23/);
    pick(form.querySelector('select'),'pickup');assert.doesNotMatch(form.textContent,/Total with delivery/);assert.equal(asked.at(-1).fulfillment,'pickup');
    f.ui.buy({...camera(),deliveryCost:{price:'0',currency:camera().currency}});form=f.page.querySelector('form.order-review');
    assert.equal(form.querySelector('select').value,'pickup','their choice is kept');pick(form.querySelector('select'),'merchant-delivery');
    assert.match(form.textContent,/Seller arranges delivery · free/);assert.doesNotMatch(form.textContent,/Total with delivery|Agree on the delivery cost/);
    f.ui.buy(camera());assert.match(f.page.querySelector('form.order-review').textContent,/Agree on the delivery cost with them in messages/);
  }finally{f.cleanup();}
});

test('checkout without a rate says what comes next and continues in one step when the rate arrives',t=>{
  t.mock.timers.enable({apis:['setInterval']});let rate;
  const escrow={showJobs:()=>false,canCheckout:()=>true,newId:()=>'t'.repeat(64),total:()=>rate??null,suggestedProvider:()=>({profile:courier,name:'Iris Escrow'})};
  const f=fixture({buyerView:true,escrow});try{
    f.ui.buy({...camera(),price:'12',currency:'EUR'});const form=f.page.querySelector('form.order-review');
    assert(find(form,'Continue'));assert(!find(form,'Choose escrow provider'));assert(form.textContent.includes('exchange rate isn’t available'));
    find(form,'Use another escrow provider').click();assert(find(form,'Choose escrow provider'));find(form,'Use Iris Escrow').click();
    rate=20000;t.mock.timers.tick(2000);flushSync();
    assert(find(form,'Send order request'));assert(form.textContent.includes('sats at today’s rate'));assert(!form.textContent.includes('isn’t available'));
    rate=undefined;f.ui.buy({...camera(),price:'',currency:'EUR'});assert.match(f.page.querySelector('form.order-review').textContent,/This has no fixed price\. Next, you set the amount in sats\./);
  }finally{f.cleanup();}
});

test('an order form that was left keeps what was typed, only for the same person and listing, until it is sent',async()=>{
  let f=fixture({buyerView:true,requestOrder:async()=>assert.fail('not yet')});const lamp={...camera(),escrow:undefined};
  const form=()=>f.page.querySelector('form.order-review'),how=()=>[...form().querySelectorAll('select')].find(field=>field.querySelector('[value=pickup]'));
  try{
    f.ui.buy(lamp);enter(addressField(form()),home.address);enter(form().querySelector('input[type=number]'),'2');enter(form().querySelector('textarea'),'Ring twice');
    f.ui.buy({...lamp,id:seller+':other'});assert.equal(addressField(form()).value,'','another listing starts empty');
    f.ui.buy(lamp);assert.deepEqual([addressField(form()).value,form().querySelector('input[type=number]').value,form().querySelector('textarea').value],[home.address,'2','Ring twice']);
    f.setState({ownerPubkey:courier});f.ui.buy(lamp);assert.equal(addressField(form()).value,'','another person sees nothing of it');
  }finally{f.cleanup();}
});

test('checkout without a suggested provider keeps the draft and lets the buyer choose one',async()=>{
  let enabled=false;const requests=[];
  const escrow={showJobs:()=>enabled,canCheckout:()=>enabled,enableCheckout:()=>{enabled=true;},newId:()=>'t',total:()=>20,suggestedProvider:()=>null,request:()=>assert.fail('nobody to ask'),checkout:async(l,draft)=>{requests.push(draft);}};
  const f=fixture({buyerView:true,escrow});try{
    f.ui.buy(camera());const form=f.page.querySelector('form.order-review');
    // Nobody to suggest: the buyer has to choose, and paying directly is not chosen for them.
    assert(find(form,'Send order request'));assert.equal(form.querySelectorAll('[name=protection]:checked').length,0);
    enter(addressField(form),home.address);submit(form);await settle();assert(find(form,'Choose how you want to pay.'));assert.deepEqual(requests,[]);choose(form,'Protected payment');enter(form.querySelector('input[type=number]'),'3');enter(addressField(form),home.address);
    window.dispatchEvent(new window.Event('market-tools-change'));
    assert.equal(form.querySelector('input[type=number]').value,'3');assert(find(form,'Choose escrow provider'));submit(form);await settle();
    assert.equal(enabled,true);assert.deepEqual(requests,[{quantity:3,note:'',fulfillment:'merchant-delivery',deliverTo:home}]);
  }finally{f.cleanup();}
});

test('orders with a protected payment show it in place, suppress direct payment and hold the handover until the money is locked',()=>{
  let locked=false,checking=false,shown=[];
  const escrow={showJobs:()=>false,locked:()=>locked,checking:()=>checking,attach:(host,id)=>{shown.push(id);host.textContent='Live payment';return ()=>{host.textContent='';};}};
  for(const owner of [buyer,seller]){locked=false;const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},escrow});try{
    f.job.escrowTradeId='d'.repeat(64);f.job.escrowProvider=courier;f.job.fulfillment='merchant-delivery';f.setState({ownerPubkey:owner});f.ui.open('job');
    assert(find(f.page,'Live payment'));
    for(const label of ['Pay 10 test sats','Confirm payment received','Mark on the way','Mark delivered','Mark received'])assert(!find(f.page,label),label);
    // The buyer’s word is not enough: the seller’s own device has to check the money first.
    locked=true;if(owner===seller){checking=true;f.setState({});assert(!find(f.page,'Mark on the way'));assert(!f.page.querySelector('.order-next'));checking=false;}
    f.setState({});
    assert.equal(!!find(f.page,'Mark on the way'),owner===seller);assert(!find(f.page,'Mark received'),'releasing the money says it arrived');
    delete f.job.payment;f.job.status='requested';locked=false;f.setState({});assert(!find(f.page,'Request payment'));assert(!find(f.page,'Accept order'));
  }finally{f.cleanup();}}
});

test('a delivered order stays in the list until its protected money is released or returned',()=>{
  let released=false,trouble;
  const escrow={showJobs:()=>false,locked:()=>true,released:()=>released,trouble:()=>trouble,attach:()=>()=>{}};
  for(const owner of [buyer,seller]){released=false;trouble=undefined;const f=fixture({buyerView:true,escrow});try{
    f.job.escrowTradeId='d'.repeat(64);f.job.escrowProvider=courier;f.job.fulfillment='merchant-delivery';f.job.status='delivered';f.setState({ownerPubkey:owner});f.ui.open('job');
    assert(!find(f.page,'Archive order'));assert(!f.page.textContent.includes('Archiving only'));
    trouble='wait';f.setState({});assert(!find(f.page,'Archive order'),'someone is looking into it');
    trouble='refunded';f.setState({});assert(find(f.page,'Archive order'));
    trouble=undefined;released=true;f.setState({});assert(find(f.page,'Archive order'));
    released=false;f.job.archived=true;f.setState({});assert(find(f.page,'Restore order'));
  }finally{f.cleanup();}}
});

test('during a dispute what is under way keeps its codes, and an order goes on when the seller got the money',async()=>{
  let trouble='wait',stopped=false;const escrow={showJobs:()=>false,locked:()=>true,released:()=>false,trouble:()=>trouble,stopped:()=>stopped,attach:()=>()=>{}};
  const f=fixture({buyerView:true,escrow}),show=async patch=>{Object.assign(f.job,patch);f.setState({ownerPubkey:patch.as??buyer});f.ui.open('job');await settle();};
  try{
    const code={kind:'dropoff',action:'show',id:'job',key:buyer};
    await show({escrowTradeId:'d'.repeat(64),escrowProvider:courier,fulfillment:'merchant-delivery',status:'in-transit',handoffs:[code]});
    assert(find(f.page,'Show drop-off code'));
    trouble='refunded';stopped=true;await show({});assert(!find(f.page,'Show drop-off code'));
    trouble='decided';stopped=false;await show({status:'accepted',fulfillment:'pickup',handoffs:[],shipment:{stops:[]}});
    assert.match(f.page.textContent,/You still get the order, unless/);assert(find(f.page,'Mark picked up'));assert(find(f.page.querySelector('.order-next'),'Message seller'));assert(!find(f.page,'Archive order'));
    await show({as:seller});assert.match(f.page.textContent,/Go on with the order, unless/);assert(find(f.page.querySelector('.order-next'),'Add pickup address'));assert(!find(f.page,'Archive order'));
  }finally{f.cleanup();}
});

const token=(sats,mint='https://testnut.cashu.space')=>getEncodedToken({mint,unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:sats,secret:'s'+sats+mint,C:'02'+'11'.repeat(32)}]});

test('the order records what arrived, also when the seller lowered the amount meanwhile',async()=>{
  const text=token(60),f=fixture({buyerView:true,payment:{amount:'24',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>'60'});
  try{
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{mine:false,text,context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    find(f.page,'Collect 60 test sats').click();await settle();
    assert.deepEqual(f.updates.at(-1).patch.payment,{amount:'60',mint:'https://testnut.cashu.space',status:'received'},'so all of it goes back after a cancellation');
  }finally{f.cleanup();}
});
test('a direct payment shows as paid to the buyer and is collected and confirmed in one tap by the seller',async()=>{
  const collected=[],text=token(10),f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async token=>{collected.push(token);if(collected.length===1)throw Error('Offline');return '10';}});
  const thread=mine=>[{pubkey:mine?seller:buyer,messages:[{mine,text,context:{order_id:'job'}},{mine,text:token(99),context:{order_id:'another'}}]}];
  const hand=()=>['Confirm payment received','I already have this money'].filter(label=>find(f.page,label));
  try{
    f.ui.open('job');assert(find(f.page,'Pay 10 test sats'));
    f.setState({conversations:thread(true)});await settle();assert(!find(f.page,'Pay 10 test sats'),'never invite paying twice');assert.match(f.page.querySelector('.order-next h3').textContent,/^You sent .* the money$/);
    f.setState({ownerPubkey:seller,conversations:thread(false)});f.ui.open('job');
    assert.match(f.page.querySelector('.order-next h3').textContent,/ sent the money$/);
    assert.deepEqual(hand(),[],'money that waits is collected, never waved through');
    assert.equal(f.page.querySelectorAll('.order-next .button.primary').length,1,'collecting comes before setting off');
    find(f.page,'Collect 10 test sats').click();await settle();assert.equal(f.updates.length,0,'only confirmed after the money arrived');assert(find(f.page,'Offline'));
    // Somebody who collected it in another wallet says so, after a question.
    assert.deepEqual(hand(),['I already have this money']);find(f.page,'I already have this money').click();await settle();
    assert.equal(f.updates.length,0);assert(find(f.page,'Is this money already in your wallet?'));find(f.page,'Not yet').click();await settle();assert(!find(f.page,'Yes, I have it'));
    find(f.page,'Collect 10 test sats').click();await settle();
    assert.deepEqual(collected,[text,text]);assert.equal(f.updates.at(-1).patch.payment.status,'received');
    f.job.payment={...f.job.payment,status:'received'};f.setState({});assert(f.page.querySelector('.order-funds-details'),'the payment itself can still be opened');
  }finally{f.cleanup();}
});

test('a payment made in cash or elsewhere is confirmed only after a question, and too little money is no payment',async()=>{
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{}});
  try{
    f.setState({ownerPubkey:seller});f.ui.open('job');
    find(f.page,'Confirm payment received').click();await settle();assert.equal(f.updates.length,0,'one tap must not settle it');assert(find(f.page,'Do you have the money?'));
    find(f.page,'Yes, I have it').click();await settle();assert.equal(f.updates.at(-1).patch.payment.status,'received');
    for(const text of [token(9),token(10,'https://other.example'),'cashuBnonsense']){
      f.setState({conversations:[{pubkey:buyer,messages:[{mine:false,text,context:{order_id:'job'}}]}]});
      for(let i=0;i<20&&find(f.page,'Collect 10 test sats');i++)await settle();
      assert(!find(f.page,'Collect 10 test sats'),text.slice(0,20));assert.match(f.page.querySelector('.order-next h3').textContent,/^Waiting for .* to pay$/);
      assert(f.page.querySelector('.order-funds-details'),'what was sent can still be looked at');
    }
  }finally{f.cleanup();}
});

test('the delivery address is asked once, kept private to the seller and reused for the courier',async()=>{
  const requests=[],offer={id:courier+':delivery',author:courier,title:'Parcel service',side:'offer',category:'transport',tags:['parcel'],price:'3',currency:'EUR'};
  const goods={id:seller+':jam',author:seller,title:'Jam',price:'20',currency:'EUR',side:'offer',category:'food'};
  const f=fixture({buyerView:true,offers:[offer],requestOrder:async(l,draft)=>{requests.push(draft);return f.job;}}),address=()=>f.page.querySelector('[aria-label="Delivery address or meeting point"]');
  try{
    f.ui.buy(goods);const form=()=>f.page.querySelector('form.order-review'),missing=/Add your delivery address/;
    submit(form());await settle();assert.equal(requests.length,0,'the seller cannot deliver without an address');assert.match(form().textContent,missing);
    // Other ways to get the order need none, and the hidden field never blocks them.
    assert(!address().required);pick(form().querySelector('select'),'pickup');
    submit(form());await settle();assert.equal(requests[0].fulfillment,'pickup');assert(!('deliverTo' in requests[0]));
    f.ui.buy(goods);enter(address(),home.address);submit(form());await settle();assert.deepEqual(requests[1].deliverTo,home);
    f.job.fulfillment='merchant-delivery';f.job.deliverTo={label:'Delivery',address:'Home street 1'};f.job.shipment.stops=[];f.setState({});
    f.ui.buy(goods);assert.equal(address().value,'Home street 1','remembered from the last order');
    f.setState({ownerPubkey:seller});f.ui.open('job');assert(find(f.page,'Home street 1'));find(f.page,'Book a courier').click();
    assert.equal(f.page.querySelector('[aria-label="Destination address or meeting point"]').value,'Home street 1');
  }finally{f.cleanup();}
});

test('a seller adds just a pickup address when the buyer collects or sends a courier',async()=>{
  const f=fixture({buyerView:true});try{
    f.job.fulfillment='buyer-courier';f.job.shipment.stops=[];f.setState({});f.ui.open('job');assert.match(f.page.querySelector('.order-next h3').textContent,/pickup address$/);assert(!find(f.page,'Add pickup address'));
    f.setState({ownerPubkey:seller});f.ui.open('job');find(f.page,'Add pickup address').click();
    enter(f.page.querySelector('[aria-label="Pickup address or meeting point"]'),'Shop door');submit(f.page.querySelector('.order-route-form'));await settle();
    const [stop]=f.updates.at(-1).patch.shipment.stops;assert.equal(stop.label,'Pickup');assert.equal(stop.address,'Shop door');assert.equal(stop.status,'pending');
  }finally{f.cleanup();}
});

test('Orders opens where something is waiting, and stays on a tab the person picked',()=>{
  let jobs=0;const escrow={showJobs:()=>jobs>0,attention:()=>jobs,jobs(){}};
  const f=fixture({buyerView:true,escrow}),selected=()=>f.page.querySelector('.orders-tabs [aria-pressed=true],.orders-tabs [aria-current=page],.orders-tabs [aria-current=true]').textContent;try{
    f.setState({ownerPubkey:seller});f.ui.open(undefined,'purchases');assert.match(selected(),/^Sales/);
    find(f.page,'Purchases').click();f.setState({});assert.match(selected(),/^Purchases/);
    // A courier they booked is a purchase too. The sale that waits for their answer comes first.
    const sale={...f.job,id:'sale',status:'requested',deliveryRequest:undefined},booking={...f.job,id:'booking',buyer:seller,seller:courier,status:'in-transit',fulfillment:undefined,deliveryRequest:{pickup:{label:'Pickup',address:'Kaivokatu 1'},destination:{label:'Destination',address:'Mannerheimintie 1'}}};
    f.setState({orders:[sale,booking]});f.ui.open(undefined,'purchases');assert.match(selected(),/^Purchases/);f.ui.open();assert.match(selected(),/^Sales/);
    f.setState({orders:[]});f.ui.open(undefined,'purchases');assert.match(selected(),/^Purchases/);
    jobs=1;f.setState({orders:[]});assert.match(selected(),/^Escrow jobs/);
  }finally{f.cleanup();}
});

test('an ordinary order says whose turn it is and what to do',()=>{
  const f=fixture({buyerView:true});try{
    f.job.status='requested';f.ui.open('job');assert(f.page.querySelector('.order-next h3').textContent.startsWith('Waiting for '));assert(!f.page.querySelector('.order-next').classList.contains('yours'));
    f.setState({ownerPubkey:seller});f.ui.open('job');assert(f.page.querySelector('.order-next h3').textContent.endsWith(' wants to order this'));assert(f.page.querySelector('.order-next').classList.contains('yours'));
  }finally{f.cleanup();}
});

test('provider jobs are reachable from Orders, including after the ordinary orders list is empty',()=>{
  let enabled=true;
  const escrow={showJobs:()=>enabled,jobs:host=>{const message=document.createElement('p');message.textContent='Private invitation';host.append(message);}};
  const f=fixture({escrow});try{
    f.setState({orders:[]});f.ui.open();find(f.page,'Escrow jobs').click();assert(find(f.page,'Private invitation'));
    enabled=false;window.dispatchEvent(new window.Event('market-tools-change'));assert(!find(f.page,'Escrow jobs'));assert(!find(f.page,'Private invitation'));
  }finally{f.cleanup();}
});


test('guests can review and check out their basket after signing in without touching a profile basket', async () => {
  let owner = '';
  const basket = createBasket(window.localStorage, () => owner);
  const pie = {id: seller + ':pie', author: seller, title: 'Pie', price: '10', currency: 'EUR', side: 'offer'};
  const jam = {...pie, id: seller + ':jam', title: 'Jam'};
  const requests = [];
  const f = fixture({signedOut: true, basket, requestOrder: async (listing, draft) => { requests.push([listing.id, draft.quantity]); return f.job; }});
  try {
    basket.add(pie, 2);
    f.ui.open(undefined, 'purchases');
    assert(find(f.page, 'Pie')); assert.equal(f.signIns, 0);
    find(f.page, 'Check out').click(); await settle();
    assert.equal(f.signIns, 1);
    owner = buyer; basket.add(jam);
    f.setState({status: 'ready', ownerPubkey: buyer});
    const form = f.page.querySelector('form.order-review');
    assert.equal(form.querySelector('input[type=number]').value, '2');
    assert.equal(form.querySelector('.order-review-price').textContent, '20 EUR');
    enter(addressField(form), home.address);
    submit(form); await settle();
    assert.deepEqual(requests, [[pie.id, 2]]);
    assert.deepEqual(basket.items().map(i => i.listing.id), [jam.id]);
    owner = ''; assert.equal(basket.count(), 0);
  } finally { f.cleanup(); window.localStorage.clear(); }
});

test('direct Buy leaves the basket intact and group checkout consumes only reviewed quantities', async () => {
  const basket = createBasket(window.localStorage, () => buyer);
  const pie = {id: seller + ':pie', author: seller, title: 'Pie', price: '10', currency: 'EUR', side: 'offer'};
  const jam = {...pie, id: seller + ':jam', title: 'Jam'};
  const tea = {...pie, id: seller + ':tea', title: 'Tea'};
  let finish;
  const f = fixture({buyerView: true, basket, requestOrder: () => new Promise(resolve => { finish = () => resolve(f.job); })});
  try {
    basket.add(pie, 2); basket.add(jam);
    f.ui.buy(pie);
    enter(addressField(f.page), home.address); submit(f.page.querySelector('form.order-review')); finish(); await settle();
    assert.equal(basket.count(), 3, 'direct purchase keeps both basket listings');
    f.ui.open(undefined, 'purchases');
    find(f.page, 'Check out').click();
    enter(addressField(f.page), home.address); submit(f.page.querySelector('form.order-review'));
    basket.add(pie); basket.add(tea); finish(); await settle();
    assert.deepEqual(basket.items().map(i => [i.listing.id, i.quantity]), [[pie.id, 1], [tea.id, 1]]);
  } finally { f.cleanup(); window.localStorage.clear(); }
});

test('one item of a larger basket can be bought with a protected payment; the rest stays',async()=>{
  const basket=createBasket(window.localStorage,()=>buyer), item=camera(), jam={...item,id:seller+':jam',title:'Jam',escrow:undefined};
  let enabled=false, chosen, direct=0;
  const escrow={showJobs:()=>enabled,canCheckout:()=>enabled,enableCheckout:()=>{enabled=true},newId:()=>'t',total:()=>40,suggestedProvider:()=>null,checkout:async(listing,draft,saved)=>{chosen={listing,draft,saved}}};
  const f=fixture({basket,buyerView:true,escrow,requestOrder:()=>{direct++}});
  try {
    basket.add(item,2);f.ui.open(undefined,'purchases');assert(!find(f.page,'Buy Camera with protected payment'),'checkout offers it');
    basket.add(jam);f.ui.open(undefined,'purchases');
    find(f.page,'Buy Camera with protected payment').click();assert(find(f.page,'Choose escrow provider'));assert.equal(enabled,false);enter(addressField(f.page),home.address);
    submit(f.page.querySelector('form.order-review'));await settle();
    assert.equal(enabled,true);assert.equal(chosen.listing.id,item.id);assert.equal(chosen.draft.quantity,2);assert.equal(chosen.draft.basket,undefined);
    assert.equal(basket.count(),3);assert.equal(direct,0);
    basket.add(item);chosen.saved(f.job);await settle();
    assert.deepEqual(basket.items().map(i=>[i.listing.id,i.quantity]),[[item.id,1],[jam.id,1]]);
  } finally {f.cleanup();window.localStorage.clear();}
});

test('merchant booking starts without a route, asks for both places and filters out product participants',async()=>{
  const offer={id:courier+':delivery',author:courier,title:'Parcel service',side:'offer',category:'transport',tags:['parcel'],price:'3',currency:'EUR'};
  const f=fixture({buyerView:true,offers:[offer,{...offer,id:buyer+':delivery',author:buyer,title:'Buyer service'}]});
  try {
    f.job.fulfillment='merchant-delivery';f.job.shipment.stops=[];f.setState({ownerPubkey:buyer});f.ui.open('job');
    assert(!find(f.page,'Book a courier'));f.setState({ownerPubkey:seller});f.ui.open('job');
    find(f.page,'Book a courier').click();assert(!find(f.page,'Buyer service'));assert.equal(f.deliveries.length,0);
    const input=label=>f.page.querySelector('[aria-label="'+label+' address or meeting point"]');
    input('Pickup').value='Shop door';input('Destination').value='Agreed meeting point';f.ui.refreshCourier();
    f.page.querySelector('.order-service-option').click();assert(find(f.page,'This courier will receive the pickup and destination. Your buyer receives the courier’s identity and pickup code.'));
    submit(f.page.querySelector('.order-delivery-form'));await settle();
    assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].pickup.address,'Shop door');assert.equal(f.deliveries[0].destination.address,'Agreed meeting point');
    assert.equal(geo.calls.length,0);
  } finally {f.cleanup();}
});

test('empty courier discovery reports its real state and merchants can save just their own tracking link',async()=>{
  let moreDone, loading=false;
  const f=fixture({buyerView:true,pagination:()=>({loading}),loadMore:()=>new Promise(done=>{moreDone=done})});
  try {
    f.job.fulfillment='merchant-delivery';f.job.shipment.stops=[];f.setState({ownerPubkey:seller});f.ui.open('job');
    find(f.page,'Book a courier').click();assert(find(f.page,'No couriers found yet.'));
    find(f.page,'Show more couriers').click();await settle();assert(find(f.page,'Looking for couriers…'));
    moreDone();await settle();assert(find(f.page,'No couriers found yet.'));
    loading=true;f.ui.refreshCourier();assert(find(f.page,'Looking for couriers…'));loading=false;f.ui.refreshCourier();
    find(f.page,'Use my own carrier').click();
    const form=f.page.querySelector('.order-route-form');assert(form);assert.equal(f.updates.length,0);assert.equal(f.deliveries.length,0);
    form.querySelector('input[type=url]').value='https://carrier.example/track/123';submit(form);await settle();
    assert.deepEqual(f.updates,[{id:'job',patch:{shipment:{stops:[],trackingUrl:'https://carrier.example/track/123'}}}]);
    f.job.shipment=f.updates[0].patch.shipment;f.setState({});f.ui.open('job');
    assert(find(f.page,'Track with carrier'));assert(!find(f.page,'Book a courier'));assert(!find(f.page,'Delivery or collection details are not set yet.'));
    find(f.page,'Edit delivery').click();assert.equal(f.page.querySelectorAll('.order-route-stop').length,0);
  } finally {f.cleanup();}
  const b=fixture({buyerView:true});try {
    b.ui.open('job');find(b.page,'Book a courier').click();assert(find(b.page,'No couriers found yet.'));assert(!find(b.page,'Use my own carrier'));
  }finally{b.cleanup();}
});

test('delivery choices and private collection show the matching manual pickup code',async()=>{
  let draft;
  const f=fixture({buyerView:true,requestOrder:async(_listing,options)=>{draft=options;return f.job}});
  try {
    f.ui.buy({id:seller+':mug',author:seller,title:'Mug',price:'8',currency:'EUR',side:'offer',category:'home'});
    const form=f.page.querySelector('.order-review'),choice=form.querySelector('select');
    const privacy='Share the destination only with your delivery provider.';
    assert.deepEqual(Array.from(choice.options,option=>option.textContent),['Seller arranges delivery','I’ll pick it up','I’ll arrange my own delivery','Agree in chat']);
    assert.equal(choice.value,'merchant-delivery');assert(!find(form,privacy));
    assert(!form.querySelector('.delivery-place-input input').required);
    enter(addressField(form),home.address);submit(form);await settle();assert.equal(draft.fulfillment,'merchant-delivery');assert.equal(draft.deliveryRequest,undefined);

    const reference='abcd1234-0056';
    f.job.status='accepted';f.job.fulfillment='buyer-courier';f.job.pickupAuthorization={courierPubkey:courier,reference};
    f.setState({ownerPubkey:seller});f.ui.open('job');
    assert(find(f.page,'ABCD1234'));assert([...f.page.querySelectorAll('.order-participants')].some(node=>node.textContent.includes('Courier')));
    assert(!find(f.page,'Book a courier'));
    f.job.seller=courier;delete f.job.fulfillment;delete f.job.pickupAuthorization;
    f.job.deliveryRequest={pickup:{label:'Shop',address:'Shop counter'},destination:{label:'Destination',address:'Agreed place'},collection:{merchant:seller,reference}};
    f.setState({ownerPubkey:courier});f.ui.open('job');
    assert(find(f.page,'ABCD1234'));
  } finally {f.cleanup();}
});

test('a courier has one place to go and one thing to tap at each stage',async()=>{
  const f=fixture({buyerView:true}),primary=()=>[...f.page.querySelectorAll('.order-next .button.primary')].map(node=>node.textContent.trim());
  try{
    Object.assign(f.job,{buyer:seller,seller:courier,status:'accepted',pickupReceiptRole:'collector',fulfillment:undefined,handoffs:[],
      deliveryRequest:{pickup:{label:'Pickup',address:'Shop counter'},destination:{label:'Destination',address:'Home street 1'},collection:{merchant:seller,reference:'abcd1234-0056'}},
      shipment:{stops:[{id:'pickup',label:'Pickup',address:'Shop counter',status:'pending'},{id:'destination',label:'Destination',address:'Home street 1',status:'pending'}]}});
    f.setState({ownerPubkey:courier});f.ui.open('job');
    assert.deepEqual(primary(),['I’ve picked it up']);assert(find(f.page.querySelector('.order-leg'),'Shop counter'));assert(!f.page.querySelector('.transport-next-stop'));
    for(const gone of ['Mark on the way','Mark delivered','Complete stop','Edit delivery'])assert(!find(f.page,gone),gone);
    // The shop scanned the courier's code, which says it for them. Signing for it as well stays possible, folded away.
    f.job.status='in-transit';f.job.shipment.stops[0].status='completed';f.setState({});
    assert(!all(f.page.querySelector('.order-next')).some(node=>/I’ve picked it up/.test(node.textContent)));assert(find(f.page.querySelector('.pickup-receipt-fold'),'I’ve picked it up'));
    f.job.pickupReceipt={state:'confirmed',collectedAt:5,confirmedAt:20};f.setState({});
    assert.deepEqual(primary(),['Mark delivered']);assert(find(f.page.querySelector('.order-leg'),'Home street 1'));assert(!find(f.page,'Cancel order'));
    find(f.page,'Mark delivered').click();await settle();assert.deepEqual(f.updates.at(-1).patch,{status:'delivered'});
    // Neither a parcel booked directly nor a ride has anything to sign for.
    delete f.job.pickupReceiptRole;delete f.job.pickupReceipt;delete f.job.deliveryRequest.collection;f.job.status='accepted';f.job.shipment.stops[0].status='pending';f.setState({});
    assert.deepEqual(primary(),['I’ve picked it up'],'nobody hears that a parcel is moving while the courier is on the way to it');
    f.job.deliveryRequest.passengers=2;f.setState({});assert.deepEqual(primary(),['Start the trip']);
  }finally{f.cleanup();}
});

test('whoever stops a delivery on the way is warned first, and both people read who has the parcel',async()=>{
  const f=fixture({buyerView:true}),step=()=>f.page.querySelector('.order-next');try{
    const stops=[{id:'pickup',label:'Pickup',address:'A',status:'completed'},{id:'destination',label:'Destination',address:'B',status:'pending'}];
    Object.assign(f.job,{status:'in-transit',deliveryRequest:{pickup:stops[0],destination:stops[1]},shipment:{stops}});
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    find(f.page,'I can’t deliver this').click();await settle();
    assert.match(f.page.textContent,/Give up this delivery\?\s*You have the parcel\. Agree in messages first how it goes back\./);
    find(f.page,'Cancel anyway').click();await settle();assert.deepEqual(f.updates.at(-1).patch,{status:'cancelled'});
    Object.assign(f.job,{status:'cancelled',left:true,cancelledBy:seller});f.setState({});await settle();
    assert.match(step().textContent,/You have the parcel, so agree in messages how it goes back/);assert(all(step()).some(e=>/^Message /.test(e.textContent)&&e.tagName==='BUTTON'));
    f.setState({ownerPubkey:buyer});f.ui.open('job');await settle();
    assert.match(step().textContent,/has the parcel, so agree in messages how it comes back/);assert.doesNotMatch(step().textContent,/Nothing more happens/);
  }finally{f.cleanup();}
});

test('after a courier drops out on the way, the shop reaches them and books another with one press',async()=>{
  const f=fixture({buyerView:true}),opened=[];f.account.openChat=(...args)=>{opened.push(args);};
  try{
    Object.assign(f.job,{status:'accepted',stranded:true,fulfillment:'merchant-delivery',payment:{mint:'https://testnut.cashu.space',amount:'5',unit:'sat',status:'received'},shipment:{stops:[]}});
    const request={pickup:{label:'Pickup',address:'Shop counter'},destination:{label:'Destination',address:'Home street 1'},collection:{merchant:seller,reference:'abcd1234-0056'}};
    const stops=[{id:'pickup',...request.pickup,status:'pending'},{id:'destination',...request.destination,status:'pending'}];
    const former=(id,person,createdAt)=>({...f.job,id,stranded:undefined,fulfillment:undefined,payment:undefined,buyer:seller,seller:person,createdAt,status:'cancelled',cancelledBy:person,sourceOrderId:'job',deliveryRequest:request,shipment:{stops}});
    const orders=[former('first','d'.repeat(64),200),former('second',courier,300),f.job];
    f.setState({ownerPubkey:seller,orders});f.ui.open('job');await settle();
    assert.match(f.page.textContent,/If the courier has the parcel, agree in messages how it comes back/);
    assert.deepEqual([...f.page.querySelectorAll('.order-next .button.primary')].map(node=>node.textContent.trim()),['Book a courier']);assert(find(f.page,'Mark on the way'));
    find(f.page,'Message courier').click();await settle();assert.equal(opened.at(-1)[0],courier);assert.match(JSON.stringify(opened.at(-1)[1]),/second/);
    // A courier who was paid before dropping out still has that money, and the order says so.
    assert.doesNotMatch(f.page.textContent,/the money isn’t back yet/);
    orders[1].payment={mint:'https://testnut.cashu.space',amount:'3',unit:'sat',status:'received'};f.setState({});f.ui.open('job');await settle();
    assert.match(f.page.textContent,/You paid the courier who cancelled, and the money isn’t back yet\./);
    find(f.page,'Get your money from the courier').click();await settle();assert.match(f.page.textContent,/has your money/);
    // One who waits for money is paid right from here.
    Object.assign(orders[1],{status:'accepted',cancelledBy:undefined,payment:{mint:'https://testnut.cashu.space',amount:'3',unit:'sat',status:'requested'}});f.setState({});f.ui.open('job');await settle();
    find(f.page,'Pay the courier').click();await settle();assert.equal(f.payments.at(-1).id,'second');
    Object.assign(orders[1],{status:'cancelled',cancelledBy:courier});
    delete orders[1].payment;
    // After the sale is over, the shop is still led to whoever has the parcel.
    const before={...f.job};opened.length=0;
    Object.assign(f.job,{status:'cancelled',left:true,cancelledBy:buyer});f.setState({});f.ui.open('job');await settle();
    assert.match(f.page.textContent,/The courier who cancelled may still have it\. Agree in messages how it comes back\./);
    find(f.page,'Message courier').click();await settle();assert.equal(opened.at(-1)[0],courier);
    delete f.job.left;delete f.job.cancelledBy;Object.assign(f.job,before);
    f.setState({ownerPubkey:buyer});f.ui.open('job');await settle();
    assert.match(f.page.textContent,/finds another way to bring your order/);assert.doesNotMatch(f.page.textContent,/order is on the way|Confirm arrival/);assert(!find(f.page,'Message courier'));
    // The courier is asked about the parcel before and after.
    const job={...former('own',courier,300),sourceOrderId:undefined,status:'accepted',cancelledBy:undefined};f.setState({ownerPubkey:courier,orders:[job]});f.ui.open('own');await settle();
    find(f.page,'Cancel order').click();await settle();assert.match(f.page.textContent,/Cancel this job\?\s*If you have the parcel already, agree in messages how it goes back\./);
    find(f.page,'Cancel anyway').click();await settle();assert.deepEqual(f.updates.at(-1).patch,{status:'cancelled'});
    Object.assign(job,{status:'cancelled',cancelledBy:courier});f.setState({});f.ui.open('own');await settle();assert.match(f.page.textContent,/If you have the parcel, agree in messages how it goes back/);
  }finally{f.cleanup();}
});

test('a price that was open is shown as the amount they agreed on',async()=>{
  let agreed='';const escrow={showJobs:()=>false,attach(){},amount:()=>agreed};
  const f=fixture({buyerView:true,escrow}),price=()=>f.page.querySelector('.order-item-price').textContent.trim();try{
    Object.assign(f.job.items[0],{price:''});f.setState({});f.ui.open('job');await settle();assert.doesNotMatch(price(),/test sats/);
    f.job.payment={mint:'https://testnut.cashu.space',amount:'1500',unit:'sat',status:'requested'};f.setState({});await settle();assert.equal(price(),'1,500 test sats');
    f.job.payment=undefined;f.job.escrowTradeId='t';f.setState({});await settle();assert.equal(price(),'');
    agreed='20 test sats';f.setState({});await settle();assert.equal(price(),'20 test sats');
  }finally{f.cleanup();}
});

test('nobody sets off before there is a price, and a sale is not over before it is paid',async()=>{
  const f=fixture({buyerView:true}),section=()=>f.page.querySelector('.order-next'),primary=()=>[...section().querySelectorAll('.button.primary')].map(b=>b.textContent.trim());try{
    const stops=[{id:'pickup',label:'Pickup',address:'A',status:'pending'},{id:'destination',label:'Destination',address:'B',status:'pending'}];
    Object.assign(f.job.items[0],{price:''});Object.assign(f.job,{deliveryRequest:{pickup:stops[0],destination:stops[1],passengers:1},shipment:{stops}});
    f.setState({});f.ui.open('job');await settle();
    assert.match(section().textContent,/There is no price yet/);assert(all(section()).some(e=>/^Message /.test(e.textContent)&&e.tagName==='BUTTON'));
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    assert.match(section().textContent,/Agree on the price first/);assert.deepEqual(primary(),['Request payment']);assert(section().contains(find(f.page,'Start the trip')));
    f.job.items[0].price='5';f.setState({});await settle();assert.deepEqual(primary(),['Start the trip']);
    // Handed over, but nobody asked for the money.
    Object.assign(f.job,{deliveryRequest:undefined,status:'delivered',fulfillment:'merchant-delivery'});f.setState({});await settle();
    assert.match(section().textContent,/Done\. Now get paid/);assert(find(f.page,'Already paid'));
    f.job.items[0].price='0';f.setState({});await settle();assert.doesNotMatch(f.page.textContent,/get paid/);assert(!find(f.page,'Already paid'));
  }finally{f.cleanup();}
});

test('a customer whose driver or courier cancelled finds another with one press',async()=>{
  const words=[];let tags=['courier','passenger'];const f=fixture({buyerView:true,onFindOther:value=>words.push(value),current:()=>tags&&{tags}});try{
    const request={pickup:{label:'Pickup',address:'A'},destination:{label:'Destination',address:'B'}};
    Object.assign(f.job,{status:'cancelled',cancelledBy:seller,deliveryRequest:request});f.setState({});f.ui.open('job');await settle();
    find(f.page,'Find someone else').click();assert.deepEqual(words,['ride']);
    // What was booked counts, not everything that driver offers.
    const again=async()=>{f.setState({});await settle();find(f.page,'Find someone else').click();return words.at(-1);};
    tags=['courier','parcel','passenger'];assert.equal(await again(),'courier');f.job.deliveryRequest={...request,passengers:2};assert.equal(await again(),'ride');
    f.job.deliveryRequest=request;tags=['courier','parcel'];assert.equal(await again(),'courier');tags=undefined;assert.equal(await again(),'courier');
    f.job.sourceOrderId='other';f.setState({});await settle();assert(!find(f.page,'Find someone else'),'a courier for an order is booked again on that order');
    // The driver still has the money. Nobody has to wait for that before going on.
    f.job.sourceOrderId=undefined;f.job.payment={mint:'https://testnut.cashu.space',amount:'5',unit:'sat',status:'received'};f.setState({});await settle();
    assert.match(f.page.textContent,/has your money/);const other=find(f.page,'Find someone else');assert(!other.classList.contains('primary'));
    f.job.cancelledBy=buyer;f.setState({});await settle();assert(!find(f.page,'Find someone else'),'whoever cancelled the trip themself');
    const paid=f.job.payment;f.job.payment=undefined;f.setState({});await settle();const book=find(f.page,'Book again');assert(!book.classList.contains('primary'));book.click();assert.equal(words.at(-1),'courier');f.job.payment=paid;
    f.job.cancelledBy=seller;f.setState({ownerPubkey:seller});f.ui.open('job');await settle();assert(!find(f.page,'Find someone else'));
  }finally{f.cleanup();}
});

test('cancelling a paid order first says that the money does not come back by itself',async()=>{
  const f=fixture({buyerView:true});try{
    f.job.status='accepted';f.job.payment={mint:'https://testnut.cashu.space',amount:'5',unit:'sat',status:'received'};f.setState({});f.ui.open('job');
    const before=f.updates.length;find(f.page,'Cancel order').click();await settle();assert.equal(f.updates.length,before);assert.match(f.page.textContent,/has your money, and cancelling doesn’t bring it back/);
    find(f.page,'Keep order').click();await settle();assert.doesNotMatch(f.page.textContent,/doesn’t bring it back/);
    find(f.page,'Cancel order').click();await settle();find(f.page,'Cancel anyway').click();await settle();assert.deepEqual(f.updates.at(-1).patch,{status:'cancelled'});
  }finally{f.cleanup();}
});

test('cancelling always asks first, and says who hears about it',async()=>{
  const f=fixture({buyerView:true});try{
    f.job.status='accepted';f.job.payment=undefined;f.setState({});f.ui.open('job');
    const before=f.updates.length;find(f.page,'Cancel order').click();await settle();
    assert.equal(f.updates.length,before,'one click never cancels');assert.match(f.page.textContent,/Cancel this order\?/);assert.match(f.page.textContent,/hears that you cancelled it\./);
    find(f.page,'Keep order').click();await settle();assert.equal(f.updates.length,before);
    find(f.page,'Cancel order').click();await settle();[...f.page.querySelectorAll('button')].filter(b=>/^Cancel (order|anyway)$/.test(b.textContent.trim())).at(-1).click();await settle();
    assert.deepEqual(f.updates.at(-1).patch,{status:'cancelled'});
  }finally{f.cleanup();}
});
test('both people read why the amount is not what the order comes to',async()=>{
  const text=token(45),f=fixture({buyerView:true,payment:{amount:'20',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>'45'}),says=()=>f.page.querySelector('.order-payment').textContent;
  try{
    f.job.items[0]={...f.job.items[0],price:'45',currency:'TESTSAT'};f.setState({});f.ui.open('job');await settle();
    assert.match(says(),/The order comes to 45 test sats\. You are asked for less, and won’t owe the rest\./);
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();assert.match(says(),/You asked for less, so they won’t owe you the rest\./);
    // The buyer sent the whole price just before the seller asked for less.
    f.setState({conversations:[{pubkey:buyer,messages:[{mine:false,text,context:{order_id:'job'}}]}]});await settle();
    assert.match(says(),/You now ask for 20 test sats\. .* had already sent this\./);assert(find(f.page,'Collect 45 test sats'));assert.doesNotMatch(says(),/asked for less/);
    f.setState({ownerPubkey:buyer,conversations:[{pubkey:seller,messages:[{mine:true,text,context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    assert.match(says(),/ now asks for 20 test sats\. You had already sent this\./);
  }finally{f.cleanup();}
});
test('somebody who decides on a job reads the way and the note before the button that accepts it',async()=>{
  const f=fixture({buyerView:true}),before=(a,b)=>!!(a.compareDocumentPosition(b)&4);try{
    Object.assign(f.job,{status:'requested',note:'Two flights of stairs',deliveryRequest:{pickup:{address:'Harbour 1'},destination:{address:'Hill 2'}},shipment:{stops:[]}});
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    const step=f.page.querySelector('.order-next'),notes=all(f.page).filter(e=>e.classList?.contains('order-note'));
    assert.deepEqual(notes.map(e=>e.textContent),['Harbour 1 → Hill 2','Two flights of stairs']);assert(notes.every(note=>before(note,step)));
    f.setState({ownerPubkey:buyer});f.ui.open('job');await settle();
    assert.deepEqual(all(f.page).filter(e=>e.classList?.contains('order-note')).map(e=>e.textContent),['Two flights of stairs']);
  }finally{f.cleanup();}
});
test('whoever booked a courier or a driver is asked before a press ends the job for everyone',async()=>{
  const stops=[{id:'pickup',label:'Pickup',address:'Shop',status:'pending'},{id:'destination',label:'Destination',address:'Home',status:'pending'}];
  const f=fixture({buyerView:true}),request={pickup:stops[0],destination:stops[1]},shop={...request,collection:{merchant:buyer,reference:'ab12cd34-0056'}};
  const press=async label=>{const button=find(f.page,label);assert(button,label);button.click();await settle();},open=async patch=>{Object.assign(f.job,{shipment:{stops},...patch});f.setState({});f.ui.open('job');await settle();};
  const first=()=>[...f.page.querySelectorAll('.order-next .order-actions button')].map(b=>b.textContent.trim());
  try{
    // The courier is at the shop's door. Both can compare the pickup code there.
    await open({status:'accepted',deliveryRequest:shop});
    assert.match(f.page.textContent,/Check then that they show the same pickup code/);assert.equal(f.page.querySelector('.order-pickup-code strong').textContent,'AB12CD34');
    assert.deepEqual(first(),[]);await press('Mark delivered');assert.deepEqual(f.updates,[]);
    assert(find(f.page,'Has it been delivered already?'));await press('Not yet');assert.deepEqual(f.updates,[]);assert(!find(f.page,'Has it been delivered already?'));
    // Somebody else receives it, so the shop is asked also while it is on the way.
    await open({status:'in-transit'});assert.deepEqual(first(),[]);
    await press('Mark delivered');assert(find(f.page,'Has it been delivered?'));await press('Yes, it was delivered');
    assert.deepEqual(f.updates.map(({patch})=>patch),[{status:'delivered'}]);
    // Whoever ordered it receives it and says so with one press, but not before it was collected.
    await open({status:'in-transit',deliveryRequest:{...request,collection:{merchant:seller,reference:'ab12cd34-0056'}}});assert.deepEqual(first(),['Mark delivered']);
    // Who is at the other end of a parcel booked directly is not known.
    await open({deliveryRequest:request});assert.deepEqual(first(),[]);await press('Mark delivered');assert(find(f.page,'Has it been delivered?'));await press('Not yet');
    await open({status:'accepted'});await press('Mark delivered');assert.equal(f.updates.length,1);await press('Not yet');
    // A driver who has arrived is not a trip that is over.
    await open({deliveryRequest:{...request,passengers:2}});await press('Finish the trip');assert(find(f.page,'Is the trip over already?'));assert.equal(f.updates.length,1);
    await press('Not yet');await open({status:'in-transit'});assert.deepEqual(first(),[]);await press('Finish the trip');assert(find(f.page,'Is the trip over?'));
    await press('Yes, it’s over');assert.equal(f.updates.length,2);
    // While the courier's payment waits, the step is about money, so the code says itself what it is for.
    await open({status:'accepted',deliveryRequest:shop,payment:{amount:'12',mint:'https://testnut.cashu.space',unit:'sat',status:'requested'}});assert.match(f.page.textContent,/AB12CD34/);
    assert.equal(f.page.textContent.match(/show the same pickup code/g)?.length,1);
  }finally{f.cleanup();}
});
test('a courier sees what waits for them first, by customer and not by their own service',async()=>{
  const f=fixture();try{
    const stops=[{id:'pickup',label:'Pickup',address:'Shop',status:'pending'},{id:'destination',label:'Destination',address:'Home',status:'pending'}];
    const job=(id,status,updatedAt)=>({...f.job,id,status,updatedAt,buyer,seller:courier,items:[{id:'s',title:'Cora delivers',price:'4',currency:'EUR',quantity:1}],payment:{mint:'https://testnut.cashu.space',amount:'4',unit:'sat',status:'received'},deliveryRequest:{pickup:stops[0],destination:stops[1]},shipment:{stops}});
    f.setState({orders:[job('done','delivered',900),job('new','requested',100)]});f.ui.open(undefined,'deliveries');await settle();
    const cards=[...f.page.querySelectorAll('.order-card')];assert.equal(cards.length,2);
    assert.match(cards[0].textContent,/Requested|request/i);
    for(const card of cards){assert.doesNotMatch(card.querySelector('.order-card-title').textContent,/Cora delivers/);assert.match(card.textContent,/Cora delivers · /);}
  }finally{f.cleanup();}
});
test('a pickup code on screen renews itself before it runs out, and a forgotten one stops',async t=>{
  const f=fixture({buyerView:true});let made=0;
  f.account.messaging.showOrderHandoff=async()=>{made++;return `iris-handoff:2:pickup:x:${Math.floor(Date.now()/1000)}:sig`;};
  try{
    Object.assign(f.job,{status:'accepted',fulfillment:'pickup',handoffs:[{kind:'pickup',action:'show',id:'x',key:'k'}]});f.setState({});f.ui.open('job');await settle();
    // Only the page's own clock is moved, so what it waits for in between still settles.
    const real=globalThis.setTimeout,waits=[];t.mock.method(globalThis,'setTimeout',(run,ms,...rest)=>ms>1000?(waits.push({run,ms}),0):real(run,ms,...rest));
    const turn=async()=>{for(let i=0;i<5;i++)await settle();};
    find(f.page,'Show pickup code').click();await turn();
    assert.equal(made,1);assert.match(f.page.textContent,/It renews by itself/);
    assert(waits.at(-1).ms>108_000&&waits.at(-1).ms<=110_000,String(waits.at(-1).ms));
    for(let i=1;i<=10;i++){waits.at(-1).run();await turn();assert.equal(made,i+1);assert(f.page.querySelector('.handoff img'));assert(!find(f.page,'Show fresh code'));}
    waits.at(-1).run();await turn();assert.equal(made,11);assert.match(f.page.textContent,/This code expired/);
    find(f.page,'Show fresh code').click();await turn();assert.equal(made,12);assert(f.page.querySelector('.handoff img'));
  }finally{f.cleanup();}
});
test('scanning a pickup code for an unpaid order says so first',async()=>{
  const f=fixture({buyerView:false,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'}}),said=()=>/Not paid yet\. Scan only if you agreed on another way to pay, such as cash\./.test(f.page.textContent);
  try{
    Object.assign(f.job,{status:'accepted',fulfillment:'pickup',pickupReceiptRole:'merchant',shipment:{stops:[{id:'pickup',label:'Pickup',address:'Harbour 1',status:'pending'}]}});
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    assert(find(f.page,'Scan pickup code'));assert(said());
    f.job.payment.status='received';f.setState({});await settle();assert(find(f.page,'Scan pickup code'));assert(!said());
    f.job.handoffs=[{kind:'pickup',action:'checked',id:'x',key:'k'}];f.setState({});await settle();assert(!find(f.page,'Scan pickup code'),'once is enough');
    delete f.job.handoffs;delete f.job.payment;f.setState({});await settle();assert(find(f.page,'Scan pickup code'));assert(said(),'nobody has asked for money yet');
  }finally{f.cleanup();}
});
test('a pickup that was only accepted asks for the address first, and tells the buyer that it is missing',async()=>{
  const f=fixture({buyerView:false});try{
    Object.assign(f.job,{status:'accepted',fulfillment:'pickup',shipment:{stops:[]},items:[{...f.job.items[0],price:'45',currency:'TESTSAT'}]});delete f.job.payment;
    f.setState({ownerPubkey:seller});f.ui.open('job');await settle();const buttons=()=>[...f.page.querySelectorAll('.order-next .button')].map(node=>[node.textContent.trim(),node.classList.contains('primary')]);
    assert.match(f.page.textContent,/Say where to pick it up/);assert.deepEqual(buttons().filter(b=>b[1]).map(b=>b[0]),['Add pickup address']);
    assert(buttons().some(b=>b[0]==='Ask for 45 test sats'));assert(buttons().some(b=>b[0]==='Ask for another amount'));
    f.setState({ownerPubkey:buyer});f.ui.open('job');await settle();assert.match(f.page.textContent,/They still have to say where to pick it up/);assert(buttons().some(b=>b[0]==='Message seller'));
  }finally{f.cleanup();}
});
test('after the money went back the seller reaches the courier who still has the order',async()=>{
  const f=fixture({buyerView:true,escrow:{showJobs:()=>false,locked:()=>true,released:()=>false,trouble:()=>'refunded',givenBack:()=>true,attach:()=>()=>{}}}),opened=[];f.account.openChat=(...args)=>{opened.push(args);};try{
    Object.assign(f.job,{status:'in-transit',fulfillment:'merchant-delivery',escrowTradeId:'t',deliveryOrderId:'drive',shipment:{stops:[]}});
    const drive={...f.job,id:'drive',buyer:seller,seller:courier,fulfillment:undefined,escrowTradeId:undefined,deliveryOrderId:undefined,sourceOrderId:'job',status:'in-transit',deliveryRequest:{pickup:{address:'Shop'},destination:{address:'Home'}}};
    f.setState({ownerPubkey:seller,orders:[f.job,drive]});f.ui.open('job');await settle();
    const step=()=>f.page.querySelector('.order-next').textContent;
    assert.match(step(),/The money went back after the order had left.*Your courier still has it\. Tell them whether to bring it back\./s);
    assert.deepEqual([...f.page.querySelectorAll('.order-next .button.primary')].map(node=>node.textContent.trim()),['Message courier']);
    find(f.page,'Message courier').click();await settle();assert.equal(opened.at(-1)[0],courier);assert.match(JSON.stringify(opened.at(-1)[1]),/drive/);
    // The delivery page says it too, before it asks for the courier’s pay.
    f.ui.open('drive');await settle();assert.match(step(),/The sale this is for is over\. Tell .+ whether to bring it back\./);
    f.job.status=drive.status='delivered';f.setState({});f.ui.open('job');await settle();assert.match(step(),/Your courier has delivered it\. Agree in messages how it comes back\./);assert(!find(f.page,'Message courier'));
  }finally{f.cleanup();}
});
test('somebody who takes people and parcels hears which of them it is',async()=>{
  const drafts=[],f=fixture({buyerView:true,requestOrder:async(_listing,options)=>{drafts.push(options);return f.job;}});
  const book=tags=>f.ui.buy({id:seller+':van',author:seller,title:'Van',price:'8',currency:'EUR',side:'offer',category:'transport',tags});
  try{
    book(['courier','parcel','passenger']);const form=f.page.querySelector('.order-review'),kinds=[...form.querySelectorAll('input[name="cargo"]')];
    assert.deepEqual(kinds.map(input=>[input.value,input.required,input.checked]),[['People',true,false],['A parcel',true,false]]);
    const more=()=>form.querySelector('[aria-label="One person more"]');assert(!more(),'asked only when people are going');
    kinds[0].click();await settle();more().click();more().click();form.querySelector('[aria-label="One person fewer"]').click();
    for(const field of form.querySelectorAll('[aria-label*="address or meeting point"]'))enter(field,home.address);
    enter(form.querySelector('textarea'),'At nine, two bags');submit(form);await settle();assert.equal(drafts.at(-1).note,'At nine, two bags');
    assert.equal(drafts.at(-1).deliveryRequest.passengers,2);assert.equal(drafts.at(-1).quantity,1);
    book(['courier','parcel','passenger']);[...f.page.querySelectorAll('.order-review input[name="cargo"]')][1].click();await settle();
    for(const field of f.page.querySelectorAll('.order-review [aria-label*="address or meeting point"]'))enter(field,home.address);
    submit(f.page.querySelector('.order-review'));await settle();assert.equal(drafts.at(-1).note,'A parcel');assert.equal(drafts.at(-1).deliveryRequest.passengers,undefined);
    book(['courier','parcel']);assert.equal(f.page.querySelectorAll('.order-review input[name="cargo"]').length,0);assert(!f.page.querySelector('.order-people'));
  }finally{f.cleanup();}
});
test('a seller collects money that waits before handing the order over',async()=>{
  const text=token(10),f=fixture({buyerView:false,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>'10'});
  const handOver=()=>[...f.page.querySelectorAll('button')].map(b=>b.textContent.trim()).filter(label=>/^Mark (picked up|on the way|delivered)$/.test(label));
  try{
    f.job.status='accepted';f.job.fulfillment='pickup';f.setState({ownerPubkey:seller});f.ui.open('job');await settle();
    assert.notDeepEqual(handOver(),[],'paid in cash at the counter');
    f.setState({conversations:[{pubkey:buyer,messages:[{mine:false,text,context:{order_id:'job'}}]}]});await settle();
    assert(find(f.page,'Collect 10 test sats'));assert.deepEqual(handOver(),[],'the buyer could still take it back');
  }finally{f.cleanup();}
});
test('money for a cancelled order stays with, or goes back to, the person who paid',async()=>{
  const text=token(10),refund=token(9),taken=[],collected=[];
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async token=>{collected.push(token);},onTakeBack:async token=>{taken.push(token);}});
  const title=()=>f.page.querySelector('.order-next h3').textContent,context={order_id:'job'};
  const primary=()=>[...f.page.querySelectorAll('.order-next .button.primary')].map(button=>button.textContent);
  /** The same two messages as each side sees them. */
  const chat=(owner,rows)=>{f.setState({ownerPubkey:owner,conversations:[{pubkey:owner===buyer?seller:buyer,messages:rows.map(([from,text,money],i)=>({id:'m'+i,mine:from===owner,text,context,money}))}]});f.ui.open('job');};
  try{
    f.job.shipment.stops=[];chat(buyer,[[buyer,text]]);
    assert.equal(f.page.querySelector('.order-payment h3').textContent,'Sent, not collected yet');
    find(f.page,'Take back 10 test sats').click();await settle();assert.deepEqual(taken,[text],'possible before cancelling too');
    find(f.page,'Cancel order').click();await settle();assert.match(f.page.textContent,/hasn’t collected your money yet\. After you cancel, you can take it back here/);assert(!find(f.page,'Cancel order'),'asked once');
    find(f.page,'Keep order').click();await settle();chat(seller,[[buyer,text]]);find(f.page,'Cancel order').click();await settle();assert.match(f.page.textContent,/You haven’t collected the money yet/);
    find(f.page,'Keep order').click();await settle();
    // Nobody has collected it: it is still the buyer’s.
    f.job.status='cancelled';chat(seller,[[buyer,text]]);
    assert(!all(f.page).some(element=>element.tagName==='BUTTON'&&/^(Collect|Send back|I already)/.test(element.textContent)));assert.match(f.page.textContent,/You didn’t collect the money, so .* can take it back/);
    chat(buyer,[[buyer,text]]);assert.equal(title(),'Take your money back');assert.deepEqual(primary(),['Take back 10 test sats']);assert(!find(f.page,'Archive order'));
    find(f.page,'Take back 10 test sats').click();await settle();assert.equal(taken.length,2);
    chat(buyer,[[buyer,text,'kept']]);assert.equal(title(),'Your money came back');assert(find(f.page,'Archive order'));assert.equal(f.page.querySelector('.order-payment h3').textContent,'Money back');
    // The seller has collected it: they owe it, and both can see that.
    f.job.payment={...f.job.payment,status:'received'};
    chat(buyer,[[buyer,text]]);assert.match(title(),/ has your money$/);assert(find(f.page.querySelector('.order-next'),'Message seller'));assert(!find(f.page,'Take back 10 test sats'));
    chat(seller,[[buyer,text,'kept']]);assert.match(title(),/^Send .* their money back$/);
    // Nobody puts away what they owe without being asked.
    find(f.page,'Archive order').click();await settle();assert.match(f.page.textContent,/You still have .*’s money/);assert(find(f.page,'Archive anyway'));assert(!find(f.page,'Archive order'));find(f.page,'Keep order').click();await settle();assert(find(f.page,'Archive order'));
    find(f.page,'Send back 10 test sats').click();assert.deepEqual(f.payments.at(-1),{id:'job',returning:true,round:0});
    chat(seller,[[buyer,text,'kept'],[seller,refund]]);assert.match(title(),/^You sent .* their money back$/);assert(!find(f.page,'Send back 10 test sats'));
    chat(seller,[[buyer,text,'kept'],[seller,refund,'gone']]);assert.match(title(),/^The money went back to /);
    chat(seller,[[buyer,text,'kept'],[seller,'Cashu payment']]);assert(!find(f.page,'Send back 10 test sats'),'sent back from another device');
    chat(seller,[[buyer,text,'kept'],[seller,refund,'kept']]);assert.match(title(),/^Send .* their money back$/,'took it back, so it is owed again');find(f.page,'Send back 10 test sats').click();assert.equal(f.payments.at(-1).round,1);
    chat(buyer,[[buyer,text],[seller,refund]]);assert.match(title(),/ sent your money back$/);for(let i=0;i<20&&!find(f.page,'Collect 9 test sats');i++)await settle();assert.equal(find(f.page.querySelector('.order-payment'),'9 test sats')?.textContent,'9 test sats','fees took one');find(f.page,'Collect 9 test sats').click();await settle();
    assert.deepEqual(collected,[refund]);assert(!f.updates.some(({patch})=>patch.payment),'only the seller confirms payments');
    chat(buyer,[[buyer,text],[seller,refund,'kept']]);assert.equal(title(),'Your money came back');
    // Collected on another of the buyer's devices, or sent before this one joined.
    for(const copy of [[seller,refund,'gone'],[seller,'Cashu payment']]){chat(buyer,[[buyer,'Cashu payment'],copy]);assert.match(title(),/ sent your money back$/);assert.match(f.page.textContent,/on your other device/);assert(!all(f.page).some(element=>element.tagName==='BUTTON'&&element.textContent.startsWith('Collect')));}
  }finally{f.cleanup();}
});

test('a buyer who is asked for more than the price sees both amounts, and the seller can put a typo right',async()=>{
  const f=fixture({buyerView:true,payment:{amount:'60',mint:'https://testnut.cashu.space',status:'requested'}});
  try{
    f.job.shipment.stops=[];f.job.items=[{...f.job.items[0],price:'6',currency:'TESTSAT',quantity:1}];f.ui.open('job');
    assert.match(f.page.querySelector('.order-next h3').textContent,/asks for more than the agreed price$/);
    assert.match(f.page.querySelector('.order-payment').textContent,/60 test sats\s*The order comes to 6 test sats\./);
    assert.deepEqual([...f.page.querySelectorAll('.order-next .button.primary')].map(button=>button.textContent),['Message seller']);
    find(f.page,'Pay 60 test sats').click();assert.match(f.payments.at(-1).warning,/comes to 6 test sats/);
    f.setState({ownerPubkey:seller});f.ui.open('job');find(f.page,'Change the amount').click();await settle();
    const amount=f.page.querySelector('.order-payment-form input[type=number]');assert.equal(amount.value,'60');
    assert.match(f.page.textContent,/more than the agreed price/);amount.value='6';amount.dispatchEvent(new window.Event('input',{bubbles:true}));await settle();
    assert.doesNotMatch(f.page.textContent,/more than the agreed price/);
    f.page.querySelector('.order-payment-form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));await settle();
    assert.equal(f.updates.at(-1).patch.payment.amount,'6');
  }finally{f.cleanup();}
});

test('money sent before the amount was changed still waits, so nobody pays twice',async()=>{
  const text=token(10),f=fixture({buyerView:true,payment:{amount:'12',mint:'https://testnut.cashu.space',status:'requested'},onTakeBack:async()=>{}});
  try{
    f.job.shipment.stops=[];f.setState({conversations:[{pubkey:seller,messages:[{id:'m',mine:true,text,context:{order_id:'job'}}]}]});f.ui.open('job');
    for(let i=0;i<20&&!find(f.page,'Take back 10 test sats');i++)await settle();
    assert(find(f.page,'Take back 10 test sats'));assert(!find(f.page,'Pay 12 test sats'));
  }finally{f.cleanup();}
});

test('after taking the money back the buyer can pay again, as a new payment, and the seller waits',()=>{
  const text=token(10),f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'}}),context={order_id:'job'};
  try{
    f.job.shipment.stops=[];f.setState({conversations:[{pubkey:seller,messages:[{id:'m',mine:true,text,context,money:'kept'}]}]});f.ui.open('job');
    find(f.page,'Pay 10 test sats').click();assert.deepEqual(f.payments,[{id:'job',round:1}]);
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'m',mine:false,text,context,money:'gone'}]}]});f.ui.open('job');
    assert.equal(f.page.querySelector('.order-next h3').textContent,'The payment is gone');assert(!find(f.page,'Collect 10 test sats'));
    f.setState({ownerPubkey:buyer,conversations:[{pubkey:seller,messages:[{id:'m',mine:true,text:'Cashu payment',context}]}]});f.ui.open('job');
    assert(!find(f.page,'Pay 10 test sats'),'paid from another device');
  }finally{f.cleanup();}
});

test('an order that was opened before it reached this device opens once it is here',()=>{
  const f=fixture({buyerView:true});try{
    f.setState({orders:[]});f.ui.open('job');assert.match(f.page.textContent,/not available on this device yet/);
    f.setState({orders:[f.job]});assert.match(f.page.textContent,/Order details/);assert.doesNotMatch(f.page.textContent,/not available on this device yet/);
    // Whoever went on to something else is left alone.
    f.setState({orders:[]});f.ui.open('job');f.ui.open(undefined,'sales');f.setState({orders:[f.job]});assert.doesNotMatch(f.page.textContent,/Order details/);
  }finally{f.cleanup();}
});

test('somebody who paid from two devices can take one payment back',async()=>{
  const taken=[],text=token(10),other=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:10,secret:'another ten',C:'02'+'11'.repeat(32)}]}),f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onTakeBack:async code=>{taken.push(code);}}),context={order_id:'job'};
  const mine=(id,words,more)=>({id,mine:true,text:words,context,...more}),show=(...messages)=>{f.setState({conversations:[{pubkey:seller,messages}]});f.ui.open('job');},note=/You paid for this order twice/;
  const press=async code=>{taken.length=0;const buttons=[...f.page.querySelectorAll('button')].filter(button=>button.textContent==='Take back 10 test sats');assert.equal(buttons.length,1);buttons[0].click();await settle();assert.deepEqual(taken,[code]);};
  try{
    f.job.shipment.stops=[];show();assert.equal(f.ui.paidAlready(f.job),false);
    show(mine('a',text));assert.doesNotMatch(f.page.textContent,note);assert.equal(f.ui.paidAlready(f.job),true);
    show(mine('a',text),mine('again',text));assert.doesNotMatch(f.page.textContent,note,'the same money');
    // Every device offers the same one, so that they do not take back both.
    show(mine('a',text),mine('b',other));assert.match(f.page.textContent,note);await press(other);
    f.job.payment.status='received';show(mine('a',text),mine('b',other));assert.match(f.page.textContent,note);await press(other);
    show(mine('a',text),mine('b',other,{money:'gone'}));assert.match(f.page.textContent,note);await press(text);
    show(mine('a',text,{money:'gone'}),mine('b',other,{money:'kept'}));assert.doesNotMatch(f.page.textContent,note);assert(!find(f.page,'Take back 10 test sats'));
    // The other payment can come here without its code.
    show(mine('a','Cashu payment'),mine('b',other));assert.match(f.page.textContent,note);await press(other);
    f.job.payment.status='requested';show(mine('b','Cashu payment'));assert.equal(f.ui.paidAlready(f.job),true);
    show(mine('a',text,{money:'kept'}));assert.equal(f.ui.paidAlready(f.job),false,'it came back');
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'a',mine:false,text,context,money:'kept'},{id:'b',mine:false,text:other,context}]}]});f.ui.open('job');assert.match(f.page.textContent,/paid twice by mistake/);
  }finally{f.cleanup();}
});

test('one of two payments that is gone is explained instead of shown as a problem',async()=>{
  const {MONEY_GONE}=await import('../src/wallet/gone.ts');
  const text=token(10),other=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:10,secret:'another ten',C:'02'+'11'.repeat(32)}]}),context={order_id:'job'};let gone=false;
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onTakeBack:async()=>{gone=true;show();throw Error(MONEY_GONE);}});
  const show=()=>f.setState({conversations:[{pubkey:seller,messages:[{id:'a',mine:true,text,context},{id:'b',mine:true,text:other,context,...(gone?{money:'gone'}:{})}]}]});
  try{
    f.job.shipment.stops=[];show();f.ui.open('job');await settle();
    const card=()=>f.page.querySelector('.order-next');
    [...card().querySelectorAll('button')].find(button=>button.textContent==='Take back 10 test sats').click();await settle();show();await settle();
    assert.match(card().textContent,/one payment is gone\. If you took it back on your other device, leave the other one/);assert.equal(find(f.page,MONEY_GONE),undefined);
    assert([...card().querySelectorAll('button')].some(button=>button.textContent==='Take back 10 test sats'),'the other one can still come back');
  }finally{f.cleanup();}
});

test('the order says when its courier was paid twice, and leads to where one payment comes back',async()=>{
  const text=token(8),other=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:8,secret:'another eight',C:'02'+'11'.repeat(32)}]});
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'received'},onTakeBack:async()=>{}});
  try{
    Object.assign(f.job,{fulfillment:'merchant-delivery',deliveryOrderId:'drive',shipment:{stops:[]}});
    const drive={...f.job,id:'drive',buyer:seller,seller:courier,fulfillment:undefined,deliveryOrderId:undefined,sourceOrderId:'job',status:'accepted',payment:{amount:'8',mint:'https://testnut.cashu.space',status:'requested'},deliveryRequest:{pickup:{address:'Shop'},destination:{address:'Home'}}};
    const paid=(id,code)=>({id,mine:true,text:code,context:{order_id:'drive'}}),show=async(...messages)=>{f.setState({ownerPubkey:seller,orders:[f.job,drive],conversations:[{pubkey:courier,messages}]});f.ui.open('job');await settle();return f.page.querySelector('.order-next').textContent;};
    assert.doesNotMatch(await show(paid('a',text)),/twice/);
    assert.match(await show(paid('a',text),paid('b',other)),/You paid the courier twice, from two devices/);
    find(f.page,'Take one payment back').click();await settle();assert(find(f.page,'Take back 8 test sats'));
  }finally{f.cleanup();}
});

test('a seller who sent the money back from two devices can take one payment back, and the buyer collects one',async()=>{
  const taken=[],text=token(9),other=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:10,secret:'another ten',C:'02'+'11'.repeat(32)}]}),f=fixture({payment:{amount:'10',mint:'https://testnut.cashu.space',status:'received'},onTakeBack:async code=>{taken.push(code);},onCollect:async()=>{}});
  const show=async(owner,...messages)=>{f.setState({ownerPubkey:owner,conversations:[{pubkey:owner===seller?buyer:seller,messages:messages.map(([id,words,money])=>({id,mine:owner===seller,text:words,context:{order_id:'job'},createdAt:5,money}))}]});f.ui.open('job');await settle();return f.page.textContent;};
  try{
    f.job.status='cancelled';
    assert.doesNotMatch(await show(seller,['a',text]),/twice/);assert(find(f.page,'Archive order'));
    assert.match(await show(seller,['a',other],['b',text]),/You sent the money back twice/);assert(!find(f.page,'Archive order'),'one payment waits');
    find(f.page,'Take back 9 test sats').click();await settle();assert.deepEqual(taken,[text]);
    assert.doesNotMatch(await show(seller,['a',other],['b',text,'kept']),/twice/);
    assert.match(await show(seller,['a',other,'gone'],['b',text,'gone']),/both payments were collected/);assert(!f.page.textContent.includes('Take back'));
    // Both were taken back at the same moment: the money is still owed, and both people read that.
    const told=async(owner,...rows)=>{f.setState({ownerPubkey:owner,conversations:[{pubkey:owner===seller?buyer:seller,messages:rows.map(([id,words])=>({id,mine:owner===seller,text:words,context:{order_id:'job'},createdAt:5,money:owner===seller?'kept':'gone',tookBack:true}))}]});f.ui.open('job');await settle();return f.page.querySelector('.order-next h3').textContent;};
    assert.match(await told(seller,['a',other],['b',text]),/^Send .* their money back$/);assert(find(f.page,'Send back 10 test sats'));
    assert.match(await told(buyer,['a',other],['b',text]),/ has your money$/);
    assert.match(await show(buyer,['a',other],['b',text]),/sent the money twice by mistake/);assert(find(f.page,'Collect 10 test sats'),'the older one, as the newer may be on its way back');
    assert.match(await show(buyer,['a',other,'kept'],['b',text]),/sent the money twice by mistake/);assert(!f.page.textContent.includes('Collect 9'),'one is enough');
    assert.match(await show(buyer,['a',other,'kept'],['b',text,'kept']),/you have both payments/);
  }finally{f.cleanup();}
});

test('a seller who has paid the courier sees no empty button, and one press asks the buyer who has not paid',async()=>{
  const text=token(8),f=fixture({satsFor:line=>Number(line.price)*line.quantity});
  try{
    Object.assign(f.job,{fulfillment:'merchant-delivery',deliveryOrderId:'drive',payment:undefined,items:[{id:'item',title:'Vase',price:'30',currency:'TESTSAT',quantity:1}],shipment:{stops:[]}});
    const drive={...f.job,id:'drive',buyer:seller,seller:courier,fulfillment:undefined,deliveryOrderId:undefined,sourceOrderId:'job',status:'accepted',payment:{amount:'8',mint:'https://testnut.cashu.space',status:'requested'},deliveryRequest:{pickup:{address:'Shop'},destination:{address:'Home'}}};
    const show=async()=>{f.setState({ownerPubkey:seller,orders:[f.job,drive],conversations:[{pubkey:courier,messages:[{id:'a',mine:true,text,context:{order_id:'drive'}}]}]});f.ui.open('job');await settle();return f.page.querySelector('.order-next');};
    for(const status of ['requested','received']){
      drive.payment.status=status;const card=await show();
      assert.match(card.textContent,status==='received'?/The courier is paid/:/You sent the courier their payment/);
      assert.deepEqual([...f.page.querySelectorAll('button')].filter(button=>!button.textContent.trim()&&!button.getAttribute('aria-label')).map(button=>button.outerHTML),[]);
      assert.match(card.textContent,/hasn’t paid yet, so you can also ask for the money first/);assert(find(card,'Ask for 30 test sats'));
    }
    f.job.payment={amount:'30',mint:'https://testnut.cashu.space',status:'received'};assert.doesNotMatch((await show()).textContent,/hasn’t paid yet/);
  }finally{f.cleanup();}
});

test('a payment that is gone is said once to whoever sent it, while the other one can still come back',async()=>{
  const {MONEY_GONE,SENT_GONE}=await import('../src/wallet/gone.ts');
  const text=token(10),other=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:10,secret:'another ten',C:'02'+'11'.repeat(32)}]}),context={order_id:'job'};let gone=false,back=false;
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'received'},onTakeBack:async()=>{gone=true;show();throw Error(MONEY_GONE);}});
  const show=()=>f.setState({conversations:[{pubkey:seller,messages:[{id:'a',mine:true,text,context},{id:'b',mine:true,text:other,context,...(back?{money:'kept',tookBack:true}:gone?{money:'gone'}:{})}]}]});
  try{
    f.job.shipment.stops=[];show();f.ui.open('job');await settle();
    find(f.page,'Take back 10 test sats').click();await settle();show();await settle();
    assert(find(f.page,SENT_GONE),'the press is answered');assert(find(f.page,'Take back 10 test sats'));
    back=true;show();await settle();assert(!find(f.page,SENT_GONE),'their other device said that it took it back');assert(!find(f.page,'Take back 10 test sats'));
  }finally{f.cleanup();}
});

test('an order notices that the courier’s refund was collected on another device',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const looked=[],paid=token(8),refund=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:8,secret:'back',C:'02'+'11'.repeat(32)}]}),turn=async()=>{for(let i=0;i<6;i++)await new Promise(done=>setImmediate(done));};
  const f=fixture({payment:{amount:'10',mint:'https://testnut.cashu.space',status:'received'},onCollect:async()=>{},onLookFor:async(code,order)=>{looked.push([code,order]);}});
  try{
    Object.assign(f.job,{fulfillment:'merchant-delivery',shipment:{stops:[]}});
    const drive={...f.job,id:'drive',buyer:seller,seller:courier,fulfillment:undefined,sourceOrderId:'job',status:'cancelled',cancelledBy:courier,payment:{amount:'8',mint:'https://testnut.cashu.space',status:'received'},deliveryRequest:{pickup:{address:'Shop'},destination:{address:'Home'}}};
    const show=money=>f.setState({ownerPubkey:seller,orders:[f.job,drive],conversations:[{pubkey:courier,messages:[{id:'a',mine:true,text:paid,money:'gone',context:{order_id:'drive'}},{id:'b',mine:false,text:refund,context:{order_id:'drive'},...(money?{money}:{})}]}]});
    show();f.ui.open('job');await turn();assert(find(f.page,'Collect the courier’s refund'));assert.deepEqual(looked,[[refund,'drive']]);
    t.mock.timers.tick(31_000);await turn();assert.equal(looked.length,2,'again while the page stays open');
    show('gone');await turn();assert(!find(f.page,'Collect the courier’s refund'));
  }finally{f.cleanup();}
});

test('a seller reads that a cancelled order was sent again',async()=>{
  const f=fixture();
  try{
    Object.assign(f.job,{status:'cancelled',cancelledBy:buyer,escrowTradeId:'t1',shipment:{stops:[]}});
    const again={...f.job,id:'again',status:'requested',cancelledBy:undefined,escrowTradeId:'t2',createdAt:101,updatedAt:101},title=()=>f.page.querySelector('.order-next h3')?.textContent;
    f.setState({ownerPubkey:seller,orders:[f.job,again]});f.ui.open('job');await settle();assert.match(title(),/ sent a new request instead$/);
    f.setState({orders:[f.job,{...again,createdAt:5000,updatedAt:5000}]});await settle();assert.doesNotMatch(f.page.textContent,/sent a new request instead/);
  }finally{f.cleanup();}
});

test('a seller whose other device collected the money for another order reads why this one is not paid',()=>{
  const text=token(10),f=fixture({payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'}}),first={...f.job,id:'first',createdAt:1,payment:{...f.job.payment,status:'received'}};
  const got=(id,order,more)=>({id,mine:false,text,context:{order_id:order},...more}),show=orders=>{f.setState({ownerPubkey:seller,orders,conversations:[{pubkey:buyer,messages:[got('a','first'),got('b','job',{money:'gone'})]}]});f.ui.open('job');return f.page.querySelector('.order-next').textContent;};
  try{
    assert.match(show([first,f.job]),/sent the same payment for another order/);
    assert.match(show([{...first,payment:{...first.payment,status:'requested'}},f.job]),/The payment is gone/);
  }finally{f.cleanup();}
});

test('money that another order had already is said to pay nothing here, and paying again is a new payment',()=>{
  const text=token(10),f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'}}),first={...f.job,id:'first',createdAt:1,payment:{...f.job.payment,status:'received'}};
  const sent=(id,order,at)=>({id,mine:true,text,createdAt:at,context:{order_id:order}}),note=/had already gone to another order/;
  try{
    f.job.shipment.stops=[];f.setState({orders:[first,f.job],conversations:[{pubkey:seller,messages:[sent('a','first',1),sent('b','job',2)]}]});f.ui.open('job');
    assert.match(f.page.querySelector('.order-next').textContent,note);find(f.page,'Pay 10 test sats').click();assert.deepEqual(f.payments,[{id:'job',round:1}]);
    f.ui.open('first');assert.doesNotMatch(f.page.textContent,note);
  }finally{f.cleanup();}
});

test('booking a finished trip again opens the same driver with the trip filled in, and a search when they stopped',async()=>{
  const went=[];let onSale=true;const f=fixture({buyerView:true,onFindOther:value=>went.push(value),onListing:id=>went.push(id),onSale:()=>onSale,current:()=>({tags:['passenger']})});
  try{
    Object.assign(f.job,{status:'delivered',reported:true,payment:{mint:'https://testnut.cashu.space',amount:'5',unit:'sat',status:'received'},shipment:{stops:[]},deliveryRequest:{pickup:{label:'Pickup',address:'Kaivokatu 1'},destination:{label:'Destination',address:'Lentäjäntie 3'},passengers:2}});f.setState({});f.ui.open('job');
    find(f.page,'Book again').click();assert.deepEqual(went,[f.job.items[0].id]);
    f.ui.buy({id:f.job.items[0].id,author:seller,title:'Rides',side:'offer',category:'transport',tags:['passenger'],price:'8',currency:'TESTSAT'});await settle();
    assert.deepEqual([...f.page.querySelectorAll('input')].map(input=>input.value).filter(value=>/\d/.test(value)&&/[a-z]/.test(value)),['Kaivokatu 1','Lentäjäntie 3']);
    onSale=false;f.ui.open('job');find(f.page,'Book again').click();assert.equal(went.at(-1),'ride');
  }finally{f.cleanup();}
});

test('pickup receipts distinguish the collector, the merchant, and earlier handovers in the order',()=>{
  const f=fixture({buyerView:true});try{
    f.job.pickupReceiptRole='collector';f.ui.open('job');assert(find(f.page,'I’ve picked it up'));
    f.job.pickupReceiptRole='merchant';f.job.pickupReceipt={state:'awaiting-confirmation',collectedAt:Math.floor(Date.now()/1000)};f.setState({});
    assert(find(f.page,'Confirm handover'));assert.equal(find(f.page,'Pickup confirmed'),undefined);
    f.job.pickupReceiptRole='observer';f.job.pickupReceipt={state:'confirmed',collectedAt:5,confirmedAt:20};f.setState({});
    assert(find(f.page,'Pickup confirmed'));assert(find(f.page,'Show receipt QR'));assert.equal(find(f.page,'Confirm handover'),undefined);
    f.job.previousPickupReceipts=[{reference:'original',collectedAt:5,confirmedAt:20}];delete f.job.pickupReceipt;f.setState({});
    assert.equal(find(f.page,'Pickup confirmed'),undefined);assert(f.page.textContent.includes('Earlier pickup'));assert(find(f.page,'Scan receipt QR'));
  }finally{f.cleanup();}
});

test('after a sale the seller can take the listing down, and nobody else is asked',async()=>{
  const down=[];let active=true;const f=fixture({onSale:()=>active,onTakeDown:async id=>{down.push(id);active=false;}});
  const show=(owner,status)=>{f.job.status=status;f.setState({ownerPubkey:owner});f.ui.open('job');};
  try{
    delete f.job.deliveryRequest;f.job.shipment.stops=[];
    show(buyer,'delivered');assert(!find(f.page,'Take the listing down'));
    show(seller,'requested');assert(!find(f.page,'Take the listing down'));
    // Before it is done the option asks first, and explains what it does.
    show(seller,'accepted');assert(!f.page.querySelector('.order-listed'));find(f.page,'Take the listing down').click();await settle();
    assert.match(f.page.querySelector('.order-listed').textContent,/Is Private parcel still for sale\?.*Orders you already have stay open/);assert.deepEqual(down,[]);
    show(seller,'delivered');find(f.page.querySelector('.order-listed'),'Take the listing down').click();await settle();
    assert.equal(down.length,1);f.setState({});assert(!f.page.querySelector('.order-listed'));
  }finally{f.cleanup();}
});

test('order totals leave out what nobody accepted',async()=>{
  const f=fixture({buyerView:true});try{
    const row=(id,status)=>({...f.job,id,status,shipment:{stops:[]},deliveryRequest:undefined});
    f.setState({orders:['accepted','delivered','delivered','accepted','requested','cancelled'].map((status,i)=>row('o'+i,status))});
    f.ui.open();await settle();
    assert.match(f.page.textContent,/6 orders · €?40/);
  }finally{f.cleanup();}
});

test('a basket shows what sellers ask now, and a price that changes on the open page is shown before the order goes',async()=>{
  const rows=new Map(),basket=createBasket({getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)},()=>buyer);
  const item=(id,price,eventId)=>({id:`${seller}:${id}`,eventId,author:seller,title:id,price,currency:'EUR',side:'offer',status:'active',category:'food',tags:[]});
  const known=new Map([['Pie',item('Pie','20','1'.repeat(64))],['Jam',item('Jam','5','2'.repeat(64))]].map(([,value])=>[value.id,value]));
  basket.add(known.get(`${seller}:Pie`));basket.add(known.get(`${seller}:Jam`));
  known.set(`${seller}:Pie`,item('Pie','25','3'.repeat(64)));
  const ordered=[];const f=fixture({buyerView:true,basket,current:id=>known.get(id),requestOrder:async(...args)=>{ordered.push(args);return f.job;}});
  try{
    f.setState({orders:[]});f.ui.open();await settle();
    assert.match(f.page.querySelector('.order-basket').textContent,/25/,'the saved price is old');
    find(f.page.querySelector('.order-basket'),'Check out').click();await settle();
    const form=f.page.querySelector('form')??document.querySelector('form');
    assert.match(form.textContent,/You pay the seller directly for several items in one order\. Order only if you trust them: nobody can help you get the money back\./);
    enter(addressField(form),'Home street 1');
    known.set(`${seller}:Jam`,item('Jam','9','4'.repeat(64)));
    submit(form);await settle();
    assert.match(form.textContent,/The seller just changed the price of Jam\. It’s now .*9/);assert.equal(ordered.length,0);
    submit(form);await settle();assert.equal(ordered.length,1);
    assert.match(JSON.stringify(ordered[0]),/"price":"25"/);assert.match(JSON.stringify(ordered[0]),/"price":"9"/);
  }finally{f.cleanup();}
});
test('a listing that closes while it is in the basket is named there, not ordered and not dropped in silence',async()=>{
  const rows=new Map(),basket=createBasket({getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)},()=>buyer);
  const item=(id,extra={})=>({id:`${seller}:${id}`,eventId:'1'.repeat(64),author:seller,title:id,price:'5',currency:'EUR',side:'offer',status:'active',category:'food',tags:[],...extra});
  const known=new Map(['Pie','Jam'].map(id=>[`${seller}:${id}`,item(id)]));for(const value of known.values())basket.add(value);
  const f=fixture({buyerView:true,basket,current:id=>known.get(id)});const box=()=>f.page.querySelector('.order-basket');
  try{
    f.setState({orders:[]});f.ui.open();await settle();assert.doesNotMatch(box().textContent,/no longer available/);
    known.set(`${seller}:Pie`,item('Pie',{eventId:'2'.repeat(64),status:'sold'}));f.setState({});await settle();
    assert.match(box().textContent,/Pie is no longer available\./);assert(!box().querySelector('[aria-label="One more Pie"]'));assert(box().querySelector('[aria-label="One more Jam"]'));
    known.set(`${seller}:Jam`,item('Jam',{eventId:'3'.repeat(64),expiration:1}));f.setState({});await settle();
    assert.match(box().textContent,/Jam is no longer available\./);assert(!find(box(),'Check out'));
    find(box(),'Remove').click();await settle();find(box(),'Remove').click();await settle();assert.equal(box(),null);assert.equal(basket.count(),0);
  }finally{f.cleanup();}
});
test('money on its way back to the buyer that was cut off is finished, not sent again',async()=>{
  const {paymentStarted,paymentOver,paymentName}=await import('../src/wallet/unfinished.ts'),payment={amount:'10',mint:'https://testnut.cashu.space',status:'received'},name=paymentName({id:'job',payment},{returning:true});
  const f=fixture({payment,onCollect:async()=>{}});
  try{
    f.job.status='cancelled';f.setState({ownerPubkey:seller});f.ui.open('job');await settle();assert(find(f.page,'Send back 10 test sats'));
    paymentStarted(name);f.setState({});await settle();assert.match(f.page.querySelector('.order-next h3').textContent,/^Finish sending .* their money back$/);
    find(f.page,'Finish sending it back').click();await settle();assert.equal(f.payments.at(-1).returning,true);
    paymentOver(name);f.setState({});await settle();assert(find(f.page,'Send back 10 test sats'));
  }finally{paymentOver(name);f.cleanup();}
});
test('a seller whose wallet has the money confirms it with one press',async()=>{
  const f=fixture({payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{}});
  try{
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'m1',mine:false,text:token(10),money:'kept',context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    assert.equal(f.page.querySelector('.order-next h3').textContent,'The money is in your wallet');
    find(f.page,'Confirm payment received').click();await settle();assert(!find(f.page,'Do you have the money?'));assert.equal(f.updates.length,1);
  }finally{f.cleanup();}
});
test('an order whose payment was cut off says so, on its page and in the list',async()=>{
  const {paymentStarted,paymentOver,paymentName}=await import('../src/wallet/unfinished.ts'),payment={amount:'10',mint:'https://testnut.cashu.space',status:'requested'},name=paymentName({id:'job',payment});
  const f=fixture({buyerView:true,payment,onCollect:async()=>{}});
  try{
    paymentStarted(name);f.ui.open('job');await settle();assert.match(f.page.querySelector('.order-next h3').textContent,/^Finish paying /);assert(!find(f.page,'Pay 10 test sats'));
    find(f.page,'Finish paying').click();await settle();assert.equal(f.payments.at(-1).id,'job');assert.equal(f.payments.at(-1).finish,true);
    // Another amount is another payment.
    f.job.payment={...payment,amount:'12'};f.setState({});await settle();assert(find(f.page,'Pay 12 test sats'));
    f.job.payment=payment;paymentOver(name);f.setState({});await settle();assert(find(f.page,'Pay 10 test sats'));
  }finally{paymentOver(name);f.cleanup();}
});
test('a payment that was cut off is never lost sight of when the order is cancelled or its amount changes',async()=>{
  const {paymentStarted,paymentOver,paymentName,carrying}=await import('../src/wallet/unfinished.ts'),mint='https://testnut.cashu.space',payment={amount:'10',mint,status:'requested'},name=paymentName({id:'job',payment}),brought=[];
  const f=fixture({buyerView:true,payment,onCollect:async()=>{},onBringBack:async id=>{brought.push(id);paymentOver(name);return 'The money is back in your wallet';}}),title=()=>f.page.querySelector('.order-next h3').textContent;
  try{
    paymentStarted(name,{mint,amount:'10'});f.ui.open('job');await settle();
    // On its way right now, there is nothing to press.
    let arrive;const way=carrying(name,()=>new Promise(resolve=>{arrive=resolve;}));await settle();
    assert.match(title(),/^Paying /);assert(!find(f.page,'Finish paying'));assert(!find(f.page,'Pay 10 test sats'));arrive();await way;await settle();assert.match(title(),/^Finish paying /);
    find(f.page,'Cancel order').click();await settle();assert.match(f.page.textContent,/Your payment hasn’t reached .* you can take that money back here\./);
    // Another amount: the first money is still there to take.
    f.job.payment={...payment,amount:'12'};f.setState({});await settle();assert(find(f.page,'Pay 12 test sats'));assert(find(f.page,'Take back 10 test sats'));assert.match(f.page.textContent,/An earlier payment never reached /);
    f.job.payment=payment;f.job.status='cancelled';f.setState({});await settle();
    assert.equal(title(),'Take your money back');assert.equal(f.page.querySelector('.order-payment h3').textContent,'Never arrived');assert(!find(f.page,'Archive order'));
    find(f.page,'Take back 10 test sats').click();await settle();assert.deepEqual(brought,['job']);
    assert.equal(title(),'Order cancelled');assert.equal(f.page.querySelector('.order-payment h3').textContent,'Not paid');assert(!find(f.page,'Take back 10 test sats'));
    // Payments that an older version remembered by name alone.
    window.localStorage?.setItem('iris-market:unfinished-payments:v1',JSON.stringify([name]));if(window.localStorage&&globalThis.localStorage){f.setState({});await settle();assert(find(f.page,'Take your money back'));}
  }finally{paymentOver(name);f.cleanup();}
});
test('an order that stays open looks again whether its money is still there',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const looked=[],text=token(10),turn=async()=>{for(let i=0;i<6;i++)await new Promise(done=>setImmediate(done));};
  const f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{},onLookFor:async code=>{looked.push(code);}});
  try{
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'m1',mine:false,text,context:{order_id:'job'}}]}]});f.ui.open('job');await turn();assert.equal(looked.length,1);
    t.mock.timers.tick(20_000);f.setState({});await turn();assert.equal(looked.length,1,'not more often than every half minute');
    t.mock.timers.tick(31_000);await turn();assert.equal(looked.length,2);t.mock.timers.tick(31_000);await turn();assert.equal(looked.length,3);
    f.job.payment.status='received';f.setState({});await turn();t.mock.timers.tick(90_000);await turn();assert.equal(looked.length,3,'nothing is left to look for');
  }finally{f.cleanup();}
});
test('a seller sees that a refund was collected while the page stays open, and a buyer gets the other one of two refunds at once',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const looked=[],got=[],first=token(10),second=getEncodedToken({mint:'https://testnut.cashu.space',unit:'sat',proofs:[{id:'00ad268c4d1f5826',amount:10,secret:'another',C:'02'+'11'.repeat(32)}]}),turn=async()=>{for(let i=0;i<6;i++)await new Promise(done=>setImmediate(done));};let f;
  const at=Math.floor(Date.now()/1000),thread=(pubkey,mine,rows)=>[{pubkey,messages:rows.map(([id,text,money])=>({id,mine,text,at,context:{order_id:'job'},...(money?{money}:{})}))}];
  f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'received'},onLookFor:async code=>{looked.push(code);},onCollect:async code=>{
    if(code===second){f.account.state().conversations=thread(seller,false,[['r1',first],['r2',second,'gone']]);throw new Error('This money is gone: it was already collected, or the sender took it back. Check your wallet.');}
    got.push(code);return '10';
  }});
  try{
    f.job.status='cancelled';f.setState({ownerPubkey:seller,conversations:thread(buyer,true,[['r1',first]])});f.ui.open('job');await turn();
    assert.match(f.page.textContent,/They collect it here/);assert.deepEqual(looked,[first]);
    t.mock.timers.tick(31_000);await turn();assert.equal(looked.length,2);
    f.setState({conversations:thread(buyer,true,[['r1',first,'gone']])});await turn();assert.match(f.page.textContent,/The money went back to/);
    f.setState({ownerPubkey:buyer,conversations:thread(seller,false,[['r1',first],['r2',second]])});f.ui.open('job');await turn();
    find(f.page,'Collect 10 test sats').click();await turn();assert.deepEqual(got,[first]);assert(!/money is gone/.test(f.page.textContent));
  }finally{f.cleanup();}
});
test('both hear that a payment was used as soon as the order is opened, once for each payment, and the buyer can pay again when asked',async()=>{
  const looked=[],text=token(10);let f;
  const thread=money=>[{pubkey:buyer,messages:[{id:'m1',mine:false,text,context:{order_id:'job'},...(money?{money}:{})}]}];
  f=fixture({buyerView:true,payment:{amount:'10',mint:'https://testnut.cashu.space',status:'requested'},onCollect:async()=>{},onLookFor:async code=>{looked.push(code);}});
  try{
    f.setState({conversations:[{pubkey:seller,messages:[{id:'m1',mine:true,text,context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    assert.deepEqual(looked.splice(0),[text]);
    // Somebody has it, which need not be the seller.
    const mine={id:'m1',mine:true,text,money:'gone',context:{order_id:'job'}},title=()=>f.page.querySelector('.order-next h3').textContent;
    f.setState({conversations:[{pubkey:seller,messages:[mine]}]});await settle();
    assert.equal(title(),'The money was collected');assert.equal(f.page.querySelector('.order-payment h3').textContent,'Collected, not confirmed');
    assert(!find(f.page,'Pay 10 test sats'));assert(find(f.page,'Message seller'));
    f.job.payment={...f.job.payment,missing:['m1']};f.setState({});await settle();
    assert.match(title(),/ asks you to pay again$/);
    find(f.page,'Pay 10 test sats').click();await settle();
    assert.deepEqual(f.payments.at(-1),{id:'job',round:1},'a new payment, not another try at the lost one');
    f.job.payment={amount:'10',mint:'https://testnut.cashu.space',status:'requested'};
    f.setState({ownerPubkey:seller,conversations:[{pubkey:buyer,messages:[{id:'m0',mine:false,text:token(10,'https://nosy.example'),context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    assert.deepEqual(looked,[],'a server the seller did not choose learns nothing');
    f.setState({conversations:thread()});await settle();f.setState({});await settle();assert.deepEqual(looked,[text]);
    f.setState({conversations:thread('gone')});await settle();
    assert.equal(f.page.querySelector('.order-next h3').textContent,'The payment is gone');
    // It may have come in here after all, so opening the order looks once more, and only once.
    f.ui.open('job');await settle();f.setState({});await settle();assert.deepEqual(looked.splice(0),[text,text]);assert.match(f.page.querySelector('.order-next').textContent,/took it back, or it was collected in another wallet/);
    assert(!find(f.page,'Collect 10 test sats'));assert(find(f.page,'Confirm payment received'));
    assert.deepEqual([...f.page.querySelectorAll('.order-next .button')].map(node=>node.textContent.trim()).slice(0,2),['Ask to pay again','Message buyer']);
    find(f.page,'Ask to pay again').click();await settle();
    assert.deepEqual(f.updates.at(-1).patch,{payment:{amount:'10',mint:'https://testnut.cashu.space',unit:'sat',status:'requested',missing:['m1']}});
    // A cancelled order says it too when the buyer took the money back.
    Object.assign(f.job,{status:'cancelled',cancelledBy:seller});const other=token(12);
    f.setState({conversations:[{pubkey:buyer,messages:[{id:'m2',mine:false,text:other,context:{order_id:'job'}}]}]});f.ui.open('job');await settle();
    assert.match(f.page.textContent,/You didn’t collect the money/);assert.equal(looked.at(-1),other);
  }finally{f.cleanup();}
});
