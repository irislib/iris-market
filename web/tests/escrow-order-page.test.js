import test from 'node:test';
import assert from 'node:assert/strict';
import './support/dom.mjs';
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
  await receive(book,step('dispute',terms));assert.deepEqual(facts(),['decided',true]);
  await send(step('settled',{...terms,direction:'release'}));assert.deepEqual(facts(),['decided',true],'still said after the money was collected');
});
