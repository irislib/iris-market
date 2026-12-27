import test from 'node:test';
import assert from 'node:assert/strict';
import './support/dom.mjs';
import {readFileSync} from 'node:fs';
import {getEventHash} from 'nostr-tools';
import {createMarketTrades, TRADE_TAG} from '../src/messaging/market-trades.ts';
import {setupPeople} from '../src/people.ts';
import {setupEscrowTrade} from '../src/escrow-trade-ui.ts';
setupPeople({getRelays:()=>[],isPreview:()=>true});

const id=n=>n.toString(16).padStart(64,'0'),buyer=id(1),seller=id(2),provider=id(3),trade=id(9);
const deal={buyer,seller,provider,maker:seller,taker:buyer,funder:buyer,beneficiary:seller,order_id:buyer+':00000000-0000-4000-8000-000000000001',quantity:1,
  revision:id(7),listing_id:seller+':quote',title:'Coffee',mint:'https://mint.example',sats:10};
let operation=1000;
const step=(action,more={})=>({v:1,trade_id:trade,action,...more});
const vault=()=>{const records=new Map();return {get:async key=>structuredClone(records.get(key)),put:async(key,value)=>{records.set(key,structuredClone(value));},putMany:async entries=>{for(const [key,value] of entries)records.set(key,structuredClone(value));}};};
const receive=(book,value,sender=buyer)=>{
  const rumor={kind:14,pubkey:sender,created_at:1700000000,content:'Private escrow update',tags:[['p',seller],[TRADE_TAG,'1',id(operation++),JSON.stringify(value)]]};
  return book.receive({...rumor,id:getEventHash(rumor)},sender,sender);
};

test('backing out ends the job for everyone until the money is locked',async()=>{
  const hash=await globalThis.IrisEscrow.hash(deal),terms={deal_hash:hash,terms_hash:id(12)};
  const book=createMarketTrades(vault(),seller,id(5),()=>{});await book.load();await receive(book,step('invite',{deal}));
  await book.send([buyer,provider],step('join',{deal_hash:hash,key:'02'+id(6)}),id(operation++));
  const status=()=>globalThis.IrisEscrow.list(book.rows(false),seller)[0].status;
  await receive(book,step('approve',terms));assert.equal(status(),'In progress');
  await receive(book,step('decline',{deal_hash:hash}));assert.equal(status(),'Declined');
  await receive(book,step('funded',{...terms,token:'locked'}));assert.equal(status(),'In progress','locked money is never written off');
});

test('the order page sees when the seller has checked the money and when the buyer has released it',async t=>{
  // The panel looks after trades once a minute for as long as the app is open.
  t.mock.timers.enable({apis:['setInterval']});
  const hash=await globalThis.IrisEscrow.hash(deal),terms={deal_hash:hash,terms_hash:id(12)};
  const book=createMarketTrades(vault(),seller,id(5),()=>{});await book.load();await receive(book,step('invite',{deal}));
  const send=s=>book.send([buyer,provider],s,id(operation++));
  await send(step('join',{deal_hash:hash,key:'02'+id(6)}));await send(step('approve',terms));
  const state=()=>({ownerPubkey:seller,status:'ready',canSign:true,mode:'local',conversations:[],orders:[],tradeSteps:book.rows(false)});
  const escrow=setupEscrowTrade({account:()=>({state,messaging:{},onChange:()=>()=>{}}),wallet:()=>undefined,lookup:async()=>undefined,isPreview:()=>false,relays:()=>[],inventory:()=>[],onOffer:()=>{}});
  const order={id:deal.order_id,escrowTradeId:trade,escrowProvider:provider,seller,buyer,items:[{id:deal.listing_id,title:deal.title,currency:'SATS',quantity:1}],status:'accepted'};
  const facts=()=>[escrow.locked(order),escrow.checking(order),escrow.released(order)];
  assert.deepEqual(facts(),[false,false,false]);
  await receive(book,step('funded',{...terms,token:'locked'}));
  assert.deepEqual(facts(),[true,true,false],'the buyer’s word is not enough');
  await send(step('payout',{...terms,direction:'release',swap:{inputs:[]}}));
  assert.deepEqual(facts(),[true,false,false],'the seller may hand over');
  await receive(book,step('cosign',{...terms,direction:'release',swap:{inputs:[]}}));
  assert.deepEqual(facts(),[true,false,true],'the buyer let the money go');
  assert.ok(!JSON.stringify(book.rows(false)).includes('inputs'));
});

test('the order page and list see the money go back or be decided on, and carry the order to its end',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const hash=await globalThis.IrisEscrow.hash(deal),terms={deal_hash:hash,terms_hash:id(12)},swap={inputs:[]};
  const order={id:deal.order_id,escrowTradeId:trade,escrowProvider:provider,seller,buyer,items:[{id:deal.listing_id,title:deal.title,currency:'SATS',quantity:1}],status:'accepted'};
  const setup=async()=>{
    const book=createMarketTrades(vault(),seller,id(5),()=>{});await book.load();await receive(book,step('invite',{deal}));
    const send=s=>book.send([buyer,provider],s,id(operation++));
    await send(step('join',{deal_hash:hash,key:'02'+id(6)}));await send(step('approve',terms));await receive(book,step('funded',{...terms,token:'locked'}));
    await send(step('payout',{...terms,direction:'release',swap}));
    const state=()=>({ownerPubkey:seller,status:'ready',canSign:true,mode:'local',conversations:[],orders:[order],tradeSteps:book.rows(false)});
    const escrow=setupEscrowTrade({account:()=>({state,messaging:{},onChange:()=>()=>{}}),wallet:()=>undefined,lookup:async()=>undefined,isPreview:()=>false,relays:()=>[],inventory:()=>[],onOffer:()=>{}});
    return {book,send,cancelled:()=>escrow.givenBack(order),facts:()=>[escrow.trouble(order),escrow.stopped(order)]};
  };
  let {book,send,facts,cancelled}=await setup();
  assert.deepEqual(facts(),[undefined,false]);
  await send(step('cosign',{...terms,direction:'refund',swap}));assert.deepEqual(facts(),[undefined,false],'the buyer has not asked for it');
  await receive(book,step('payout',{...terms,direction:'refund',swap}));assert.deepEqual(facts(),['returning',true],'nothing is handed over any more');
  await receive(book,step('settled',{...terms,direction:'refund'}));assert.deepEqual(facts(),['refunded',true]);assert(cancelled(),'nobody had asked the seller for it');
  ({book,send,facts,cancelled}=await setup());
  await receive(book,step('return',{...terms,text:'Not needed any more',message_id:id(77)}));
  assert.deepEqual(facts(),['return',true],'nothing is handed over while they ask for the money back');
  order.status='in-transit';assert.deepEqual(facts(),['return',false],'what left can still arrive');order.fulfillment='pickup';assert.deepEqual(facts(),['return',true]);delete order.fulfillment;order.status='accepted';
  await send(step('cosign',{...terms,direction:'refund',swap}));
  await receive(book,step('payout',{...terms,direction:'refund',swap}));await receive(book,step('settled',{...terms,direction:'refund'}));
  assert.deepEqual(facts(),['refunded',true]);assert(!cancelled(),'the buyer asked for it');
  ({book,send,facts}=await setup());
  await receive(book,step('cosign',{...terms,direction:'release',swap}),provider);assert.deepEqual(facts(),[undefined,false],'nobody asked for a decision');
  await receive(book,step('dispute',terms));assert.deepEqual(facts(),['decided',false],'whoever got the money still owes the order');
  await send(step('settled',{...terms,direction:'release'}));assert.deepEqual(facts(),['decided',false],'still said after the money was collected');
});

const {cases}=JSON.parse(readFileSync(new URL('../../shared/escrow/needs.json',import.meta.url),'utf8'));
test('a trade says what it waits for this person to do',()=>{
  const people=[buyer,seller,provider],made={...deal,maker:buyer,taker:seller};delete made.order_id;delete made.quantity;
  for(const {steps,needs,awaits} of cases)people.forEach((owner,place)=>{
    const row=(actor,s,elsewhere)=>({mine:actor===owner,peer:actor===owner?id(8):actor,step:s,...(elsewhere?{elsewhere:true}:{})});
    const rows=elsewhere=>[row(seller,step('invite',{deal:made}),elsewhere&&owner===seller),
      // Later steps leave out that everybody accepted.
      ...(steps.some(([,action])=>action!=='join')?[row(owner,step('join'),elsewhere)]:[]),
      ...steps.map(([who,action,direction])=>row(deal[who],step(action,direction?{direction}:{}),elsewhere&&deal[who]===owner))];
    const listed=elsewhere=>globalThis.IrisEscrow.list(rows(elsewhere),owner)[0].needs??null;
    const trade=globalThis.IrisEscrow.list(rows(false),owner)[0];
    // Somebody who has not answered yet reads that instead.
    if(trade.joined)assert.equal(trade.awaits??null,awaits[place],JSON.stringify([steps,place]));
    assert.equal(listed(false),needs[place],JSON.stringify([steps,place]));if(rows(false).some(r=>r.mine))assert.equal(listed(true),null,'another device does its own');
  });
});

test('a protected payment without an order waits in Messages for as long as it needs this person',async()=>{
  // Whoever asked for something has no order: Messages is the only place that can tell them.
  const wanted={...deal,terms:undefined};for(const key of ['order_id','quantity','terms'])delete wanted[key];const hash=await globalThis.IrisEscrow.hash(wanted),terms={deal_hash:hash,terms_hash:id(12)};
  const book=createMarketTrades(vault(),seller,id(5),()=>{});await book.load();await receive(book,step('invite',{deal:wanted}));
  let orders=[],told=0;const saved=new Map(),before=globalThis.localStorage;globalThis.localStorage={getItem:key=>key.startsWith('market-tools')?'1':saved.get(key)??null,setItem:(key,value)=>saved.set(key,value)};
  try{
    const state=()=>({ownerPubkey:seller,status:'ready',canSign:true,mode:'local',conversations:[],orders,tradeSteps:book.rows(false)});
    const escrow=setupEscrowTrade({onSeen:()=>told++,account:()=>({state,restored:Promise.resolve(),messaging:{},onChange:()=>()=>{},onState:()=>()=>{}}),wallet:()=>undefined,lookup:async()=>undefined,isPreview:()=>false,relays:()=>[],inventory:()=>[],onOffer:()=>{}});
    const host=()=>{const el=document.createElement('div');escrow.inbox(el);return el;};
    assert.deepEqual([escrow.waiting(),host().textContent],[1,'Protected payment · Coffee · 10 sats · Accept or decline']);
    orders=[{escrowTradeId:trade}];assert.deepEqual([escrow.waiting(),host().textContent],[0,''],'Orders shows its own');orders=[];
    const send=s=>book.send([buyer,provider],s,id(operation++));
    await send(step('join',{deal_hash:hash,key:'02'+id(6)}));assert.equal(escrow.waiting(),0);assert.match(host().textContent,/Waiting for (?!\s*$).+$/);
    await send(step('approve',terms));await receive(book,step('funded',{...terms,token:'locked'}));assert.equal(escrow.waiting(),0,'this device checks the money first');
    await send(step('payout',{...terms,direction:'release',swap:{inputs:[]}}));
    assert.equal(escrow.waiting(),1);assert.match(host().textContent,/Money locked, your turn$/);
    // Nothing here says that it was handed over, so opening it is enough.
    host().querySelector('button').click();await new Promise(r=>setTimeout(r,20));assert.deepEqual([escrow.waiting(),told],[0,1]);assert.match(host().textContent,/your turn$/);
    // The listing leads back to it instead of to a new form.
    const listing={id:wanted.listing_id,author:buyer,side:'request',status:'active',category:'Other',escrow:{type:'escrow'}};
    assert.equal(escrow.entry(listing)?.textContent,'See your protected payment');assert.equal(escrow.entry({...listing,id:buyer+':other'})?.textContent,'Arrange protected payment');
    await receive(book,step('return',{...terms}));assert.equal(escrow.waiting(),1);assert.match(host().textContent,/They want their money back$/);
    document.querySelector('.escrow-dialog')?.close();
  }finally{globalThis.localStorage=before;}
});

test('adding money for a payment without an order leads back to that payment, over the chat it belongs to',async()=>{
  const wanted={...deal,terms:undefined};for(const key of ['order_id','quantity','terms'])delete wanted[key];
  const book=createMarketTrades(vault(),buyer,id(5),()=>{});await book.load();await book.send([seller,provider],step('invite',{deal:wanted}),id(operation++));
  const before=globalThis.localStorage;globalThis.localStorage={getItem:key=>key.startsWith('market-tools')?'1':null,setItem:()=>{}};
  const mount=globalThis.IrisEscrow.mount,shown=[],chats=[],orders=[];let call,add,reachable=true,inboxes=0;
  globalThis.IrisEscrow.mount=(body,own,selection,options)=>{call=own;shown.push(selection);return mount(body,own,selection,options);};
  try{
    const state=()=>({ownerPubkey:buyer,status:'ready',canSign:true,canSend:true,mode:'local',conversations:[],orders:[],tradeSteps:book.rows(false)});
    const escrow=setupEscrowTrade({onSeen:()=>{},openOrder:order=>orders.push(order),account:()=>({state,restored:Promise.resolve(),messaging:{},showInbox:()=>inboxes++,openChat:async peer=>{if(!reachable)throw Error('Away');chats.push(peer);},onChange:()=>()=>{},onState:()=>()=>{}}),wallet:()=>({open:wanted=>{add=wanted;}}),lookup:async()=>undefined,isPreview:()=>false,relays:()=>[],inventory:()=>[],onOffer:()=>{}});
    const host=document.createElement('div');escrow.inbox(host);host.querySelector('button').click();await new Promise(r=>setTimeout(r,20));
    const more=async()=>{await call('openWallet',{sats:7,mint:'https://mint.example'});assert.equal(document.querySelector('.escrow-dialog'),null);assert.equal(add.sats,7);add.then();await new Promise(r=>setTimeout(r,20));assert(document.querySelector('.escrow-dialog'));};
    await more();assert.deepEqual([shown.map(s=>s.trade_id),chats,orders,inboxes],[[trade,trade],[seller],[],0]);
    reachable=false;await more();assert.deepEqual([shown.length,inboxes],[3,1]);
    document.querySelector('.escrow-dialog')?.close();
  }finally{globalThis.localStorage=before;globalThis.IrisEscrow.mount=mount;}
});
