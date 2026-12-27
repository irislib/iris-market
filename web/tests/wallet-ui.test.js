import test from 'node:test';
import assert from 'node:assert/strict';
import {getEncodedToken} from '@cashu/cashu-ts';
import {window,settle} from './support/dom.mjs';
// The surface dispatches a global Event at its happy-dom node on hide.
globalThis.Event=window.Event;
const {setupWallet}=await import('../src/wallet-ui.ts');
const {TEST_MINT}=await import('../src/wallet/mints.ts');
const {MOVED,HELD}=await import('../src/wallet/gone.ts');
// Nobody asks a real mint here; `closing` holds the notices of those that shut their doors.
const closing=new Map();globalThis.fetch=async url=>({ok:true,json:async()=>closing.has(new URL(url).origin)?{motd:closing.get(new URL(url).origin),nuts:{4:{disabled:true},5:{disabled:true}}}:{}});
const tab=document.createElement('button');tab.id='wallet-tab';document.body.append(tab);
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
function fixture(t,{status='ready',mint=TEST_MINT,balance='128',overrides={},orders,options={}}={}){
 const page=document.createElement('main');document.body.append(page);
 let state={status,selectedMint:mint,balance,mints:status==='ready'?[{url:mint,supported:true,balance}]:[],history:[],invoices:[],pending:[]},onChange;
 const calls={send:[],add:[],receive:[],enable:[],estimates:[],preview:[]},tokens=new Map();
 const client={state:()=>state,restore:async()=>state,checkInvoice:async()=>{},checkSent:async()=>state,getToken:async()=>'cashuBsaved',destroy(){},enable:async({mintUrl})=>{calls.enable.push(mintUrl);state={...state,status:'ready',selectedMint:mintUrl,mints:[{url:mintUrl}]};onChange(state);},addMint:async url=>{calls.add.push(url);state.mints.push({url});onChange(state);},selectMint:async url=>{state.selectedMint=url;onChange(state);},previewSend:async amount=>{calls.preview.push(amount);return{amount,fee:'2'};},send:async options=>{calls.send.push(options);if(!tokens.has(options.idempotencyKey))tokens.set(options.idempotencyKey,'cashuBtest');return{token:tokens.get(options.idempotencyKey)};},previewReceive:async()=>({mint:TEST_MINT,amount:'128',received:'127',fee:'1',unknownMint:false}),receive:async token=>{calls.receive.push(token);return{amount:'127'};},...overrides};
 const ui=setupWallet({...options,page,...(orders?{order:id=>orders.get(id)}:{}),isPreview:()=>false,formatEstimate:amount=>{calls.estimates.push(amount);return '€0.01';},loadClient:async()=>({DEFAULT_MINT:'https://mint.coinos.io',createCashuWallet:options=>{onChange=options.onChange;return client;}})});
 t.after(()=>{window.dispatchEvent(new window.Event('pagehide'));page.remove();});return{ui,calls,client,field:id=>page.querySelector('#'+id),state};
}
const order=(id='one',mint=TEST_MINT)=>({id,items:[{title:'Coffee'}],payment:{status:'requested',mint,amount:'16'}});
const token=mint=>getEncodedToken({mint,unit:'sat',proofs:[{amount:128,id:'009a1f293253e41e',secret:'fixture',C:'02'+'11'.repeat(32)}]});
// Real DOM events; settle lets the wallet's async work and Svelte's updates finish.
const send=field=>field.dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));
const submit=async field=>{send(field);await settle();};
const click=async field=>{field.click();await settle();};
const type=(field,value)=>{field.value=value;field.dispatchEvent(new window.Event('input',{bubbles:true}));};
const buttons=node=>[...node.querySelectorAll('button')];
test('order payment reviews fees, labels test sats, retries identical payment after delivery failure',async t=>{
 const {ui,calls,field}=fixture(t);let sent=0,done=0;
 await ui.payOrder(order(),async()=>{if(++sent===1)throw Error('Delivery unavailable');},()=>done++);
 assert.match(field('wallet-balance').textContent,/128 test sats/);assert.equal(field('wallet-estimate').textContent,'');assert.equal(calls.estimates.length,0);
 await click(field('wallet-order-pay'));assert.equal(calls.send.length,0);assert.match(field('wallet-order-fee').textContent,/2 test sats/);
 await click(field('wallet-order-pay'));assert.equal(done,0);assert.match(field('wallet-error').textContent,/Delivery unavailable/);
 await click(field('wallet-order-pay'));assert.equal(done,1);assert.equal(sent,2);assert.deepEqual(calls.send[0],calls.send[1]);assert.equal(calls.send[0].maxFee,'2');assert.equal(calls.send[0].idempotencyKey,'order-payment:one:'+TEST_MINT+':16');
});
test('a payment without enough money asks for exactly the missing amount and then goes on',async t=>{
 let rich=false,made;const {ui,field,client,calls}=fixture(t,{balance:'4',overrides:{previewSend:async amount=>{if(!rich)throw Error('Not enough money in this wallet. Add 14 sats');return{amount,fee:'2',maxTotal:'18'};},createInvoice:async amount=>{made=amount;return{id:'top-up'};}}});
 await ui.payOrder(order(),async()=>{},()=>{});await settle();
 assert.match(field('wallet-order-short').textContent,/14 test sats/);assert.equal(field('wallet-order-pay'),null);assert.equal(field('wallet-error').textContent,'');
 await click(field('wallet-order-add'));assert.equal(field('wallet-order-payment'),null);assert.equal(field('wallet-invoice-form').elements.amount.value,'14');
 await submit(field('wallet-invoice-form'));assert.equal(made,'14');
 rich=true;buttons(field('wallet-adding')).find(button=>button.textContent==='Back').click();await settle();
 assert(field('wallet-order-payment'));assert.equal(field('wallet-order-short'),null);assert(field('wallet-order-pay'));assert.match(field('wallet-order-fee').textContent,/2 test sats/);assert.equal(calls.send.length,0);
});
test('a first payment opens the wallet by itself and shows the code for what is missing',async t=>{
 const made=[];const {ui,field,client,calls}=fixture(t,{status:'disabled',balance:'0',overrides:{previewSend:async()=>{throw Error('Not enough money in this wallet. Add 18 sats');},
  createInvoice:async amount=>{const invoice={id:'top-up',mint:TEST_MINT,amount,state:'UNPAID',request:'lnbcfixture',expiresAt:Date.now()/1000+600};made.push(amount);client.state().invoices.push(invoice);return invoice;}}});
 await ui.payOrder(order(),async()=>{},()=>{});await settle();
 assert.deepEqual(calls.enable,[TEST_MINT]);assert(field('wallet-disabled').hidden,'nobody is asked which mint');
 assert.match(field('wallet-order-title').textContent,/Coffee/);assert.match(field('wallet-order-short').textContent,/18 test sats/);assert(field('wallet-order-back'));
 await click(field('wallet-order-add'));assert.deepEqual(made,['18'],'the amount is known, so nobody types or confirms it');
 assert(!field('wallet-invoice').hidden);assert(field('wallet-invoice-form').hidden);
 // Once the code has run out, another one can be made.
 client.state().invoices[0].expiresAt=1;ui.accountChanged();buttons(field('wallet-adding'))[0].click();await settle();assert(field('wallet-order-short'));
});
test('a wallet the first payment cannot open says so and stays closed',async t=>{
 const {ui,field,calls}=fixture(t,{status:'disabled'});
 await ui.payOrder(order('one','https://strange.example'),async()=>{},()=>{});await settle();
 assert.deepEqual(calls.enable,[]);assert.match(field('wallet-error').textContent,/can’t (use|pay)/);assert.equal(calls.send.length,0);
});
test('money sent from another device can be taken back here, where no wallet was opened yet',async t=>{
 const value=token(TEST_MINT);let own=0;const {ui,calls}=fixture(t,{status:'disabled',overrides:{takeBack:async()=>{own++;return false;}}});
 await ui.takeBack(value,{...order(),status:'cancelled',payment:{...order().payment,amount:'128'}});
 assert.equal(own,0);assert.deepEqual(calls.enable,[TEST_MINT]);assert.deepEqual(calls.receive,[value]);
});
test('a code that somebody used is no longer offered for copying',async t=>{
 const {ui,field,client}=fixture(t,{overrides:{previewReclaimToken:async()=>{throw Error('Somebody has already collected this money, so you can’t take it back.');}}});
 client.state().history.push({id:'sent',type:'send',state:'complete',mint:TEST_MINT,amount:'16',fee:'0',createdAt:1,canReclaim:true});
 await ui.open();await settle();
 const press=name=>click(buttons(field('wallet-history')).find(button=>button.textContent===name));
 await press('Show code');assert(!field('wallet-token').hidden);
 await press('Take back');assert(field('wallet-token').hidden);assert.match(field('wallet-error').textContent,/already collected/);
});
test('adding money for a protected payment returns to its order',async t=>{
 const {ui,field}=fixture(t,{balance:'4'});let returned=0;
 await ui.open({sats:36,mint:TEST_MINT,then:()=>returned++});await settle();
 assert.equal(field('wallet-invoice-form').elements.amount.value,'36');assert.match(field('wallet-adding').textContent,/36 test sats/);
 buttons(field('wallet-adding'))[0].click();await settle();assert.equal(returned,1);
 await ui.open();await settle();assert.equal(field('wallet-adding'),null);
});
test('duplicate pay clicks serialize; closing during mint selection prevents burn and callback',async t=>{
 const wait=defer();const {ui,field,calls}=fixture(t,{overrides:{selectMint:()=>wait.promise}});let sent=0;
 await ui.payOrder(order(),async()=>sent++,()=>{});field('wallet-order-pay').click();await click(field('wallet-order-pay'));ui.hide();wait.resolve();await settle();
 assert.equal(calls.send.length,0);assert.equal(calls.preview.length,0);assert.equal(sent,0);
});
test('the payment page follows an amount that the seller corrects, and never pays the old one',async t=>{
 const orders=new Map(),asks=(amount,more={})=>({...order(),...more,payment:{...order().payment,amount}}),{ui,field,calls}=fixture(t,{orders,options:{paidAlready:()=>elsewhere}});let done=0,elsewhere=false;
 orders.set('one',asks('60'));await ui.payOrder(asks('60'),async()=>{},()=>done++,{warning:order=>Number(order.payment.amount)>24?'More than agreed.':''});await settle();
 assert.match(field('wallet-order-pay').textContent,/Pay 60 test sats/);assert(field('wallet-order-warning'));
 // The news arrives at the same moment as the tap.
 orders.set('one',asks('24'));await click(field('wallet-order-pay'));
 assert.equal(calls.send.length,0);assert.match(field('wallet-order-changed').textContent,/from 60 test sats to 24 test sats/);assert(!field('wallet-order-warning'),'the warning was about the old amount');
 assert.match(field('wallet-order-pay').textContent,/Pay 24 test sats/);
 orders.set('one',asks('20'));ui.accountChanged();await settle();assert.match(field('wallet-order-pay').textContent,/Pay 20 test sats/);
 await click(field('wallet-order-pay'));assert.deepEqual(calls.send.map(call=>call.amount),['20']);assert.equal(done,1);
 // Nobody pays for an order that ended meanwhile.
 orders.set('one',asks('21'));await ui.payOrder(asks('21'),async()=>{},()=>done++);await settle();orders.set('one',asks('21',{status:'cancelled'}));ui.accountChanged();await settle();
 assert.equal(done,2,'back on the order');assert.equal(calls.send.length,1);
 // Another device of theirs paid while this page was open. The news can arrive at the same moment as the tap.
 orders.set('one',asks('22'));await ui.payOrder(asks('22'),async()=>{},()=>done++);await settle();elsewhere=true;await click(field('wallet-order-pay'));
 assert.equal(done,3);assert.equal(calls.send.length,1);
});
test('sending back a little less than was paid says why',async t=>{
 const {ui,field}=fixture(t,{overrides:{previewRefund:async()=>({amount:'14',fee:'1',maxTotal:'15'})}});
 await ui.payOrder({...order(),status:'cancelled',payment:{...order().payment,status:'received'}},async()=>{},()=>{},{returning:true});await settle();
 if(!field('wallet-order-less'))await click(field('wallet-order-pay'));
 assert.equal(field('wallet-order-less').textContent,'They paid 16 test sats. Payment fees take the rest.');assert.equal(field('wallet-order-pay').textContent,'Send back 14 test sats');
});
test('a payment goes on after its page was left, and never reaches somebody else',async t=>{
 const wait=defer();const {ui,field}=fixture(t,{overrides:{send:()=>wait.promise}});let first=0,second=0;
 await ui.payOrder(order(),async()=>first++,()=>{});await click(field('wallet-order-pay'));field('wallet-order-pay').click();await settle();
 ui.hide();const next=ui.payOrder(order('two'),async()=>second++,()=>{});await settle();assert.equal(first,0);
 wait.resolve({token:'cashuBfixture'});await next;await settle();assert.equal(first,1);assert.equal(second,0);assert.match(field('wallet-order-fee').textContent,/2 test sats/,'the other order is about to be paid');
});
test('a payment code comes with a picture the other person can scan, unless it is too long for one',async()=>{
 const {paymentCodeImage,SCANNABLE}=await import('../src/wallet/lightning-presentation.ts');
 assert.match(decodeURIComponent(paymentCodeImage('cashuB'+'x'.repeat(SCANNABLE-6))),/^data:image\/svg\+xml;charset=utf-8,<svg/);
 assert.equal(paymentCodeImage('cashuB'+'x'.repeat(SCANNABLE)),undefined);assert.equal(paymentCodeImage(''),undefined);
});
test('unsupported order and token mints cannot be enabled or redeemed',async t=>{
 const {ui,calls,field}=fixture(t,{overrides:{previewReceive:async()=>({mint:'https://untrusted.example',unknownMint:true,amount:'128'})}});
 await ui.payOrder(order('bad','https://untrusted.example'),async()=>{},()=>{});await click(field('wallet-order-pay'));assert.equal(calls.add.length,0);assert.equal(calls.send.length,0);
 let shown=0;field('wallet-error').scrollIntoView=()=>{shown++};
 await ui.openToken(token('https://untrusted.example'));await settle();assert.match(field('wallet-error').textContent,/untrusted\.example keeps this money, and this wallet can’t use it/);assert.equal(shown,1,'the message stands above the camera, so it comes into view');assert.equal(field('wallet-receive-confirm'),null);assert.equal(calls.add.length,0);assert.equal(calls.receive.length,0);
});
test('money from a message goes into a new wallet by itself and then back to the order',async t=>{
 const {ui,field,calls}=fixture(t,{status:'disabled'});let returned=0;const value=token(TEST_MINT);
 await ui.openToken(value,()=>returned++);await settle();
 assert.deepEqual(calls.enable,[TEST_MINT]);assert.deepEqual(calls.receive,[value]);assert.equal(returned,1);
});
test('a pasted payment code goes into the wallet by itself, and its text leaves the page',async t=>{
 const wait=defer();const {ui,field,calls}=fixture(t,{overrides:{receive:async value=>{calls.receive.push(value);await wait.promise;return{amount:'127',fee:'1'};}}});
 await ui.open();await click(field('wallet-receive-tab'));buttons(field('wallet-receive')).find(button=>button.dataset.receive==='cashu').click();await settle();
 const paste=async text=>{type(field('wallet-receive-form').elements.token,text);await settle();},value=token(TEST_MINT);
 await paste(value.slice(0,-9));assert.match(field('wallet-receive-hint').textContent,/not a whole payment code/);assert.equal(calls.receive.length,0);
 await paste('Here you go: '+value+' Thanks!');
 assert.deepEqual(calls.receive,[value]);assert.equal(field('wallet-receive-form').querySelector('textarea'),null);assert.doesNotMatch(document.body.innerHTML,/cashu[AB]/);
 wait.resolve();await settle();
 assert.equal(field('wallet-status').textContent,'You got 127 test sats. Fee 1 test sat');assert.equal(field('wallet-receive').hidden,true);
});
test('a payment code can be scanned from a picture, and something else says so',async t=>{
 const {default:qrcode}=await import('qrcode-generator'),{ui,field,calls}=fixture(t);let shown='';
 const before=HTMLCanvasElement.prototype.getContext;
 HTMLCanvasElement.prototype.getContext=function(){return{drawImage(){},getImageData:()=>{
  const qr=qrcode(0,'M');qr.addData(shown,'Byte');qr.make();const count=qr.getModuleCount(),scale=4,size=(count+8)*scale,data=new Uint8ClampedArray(size*size*4).fill(255);
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){const row=Math.floor(y/scale)-4,column=Math.floor(x/scale)-4;if(row>=0&&column>=0&&row<count&&column<count&&qr.isDark(row,column))data.fill(0,(y*size+x)*4,(y*size+x)*4+3);}
  return{data,width:size,height:size};}};};
 globalThis.createImageBitmap=async()=>({width:100,height:100,close(){}});
 t.after(()=>{HTMLCanvasElement.prototype.getContext=before;delete globalThis.createImageBitmap;});
 await ui.open();await click(field('wallet-receive-tab'));buttons(field('wallet-receive')).find(button=>button.dataset.receive==='cashu').click();await settle();
 const scan=async text=>{shown=text;const input=document.querySelector('.handoff input[type=file]');Object.defineProperty(input,'files',{configurable:true,value:[{size:9}]});input.dispatchEvent(new Event('change',{bubbles:true}));for(let i=0;i<20;i++)await settle();};
 buttons(field('wallet-receive')).find(button=>button.textContent==='Scan a payment code').click();await settle();
 await scan('https://market.iris.to');assert.match(document.querySelector('.handoff .error').textContent,/not a payment code/);assert.equal(calls.receive.length,0);
 await scan(token(TEST_MINT));assert.deepEqual(calls.receive,[token(TEST_MINT)]);assert.equal(document.querySelector('.handoff'),null);assert.doesNotMatch(document.body.innerHTML,/cashu[AB]/);
});
test('a code that could not be collected can be tried again without pasting it, unless its money is gone',async t=>{
 let failure='Could not reach the payment service.';const {ui,field,calls}=fixture(t,{overrides:{receive:async value=>{calls.receive.push(value);if(failure)throw Error(failure);return{amount:'127',fee:'0'};}}});
 await ui.open();type(field('wallet-receive-form').elements.token,token(TEST_MINT));await settle();
 assert.match(field('wallet-error').textContent,/Could not reach/);assert.doesNotMatch(document.body.innerHTML,/cashu[AB]/);
 failure='Token already spent';await click(field('wallet-receive-confirm'));
 assert.match(field('wallet-error').textContent,/This money is gone/);assert(field('wallet-receive-form').elements.token);
 failure='';type(field('wallet-receive-form').elements.token,token(TEST_MINT));await settle();assert.equal(field('wallet-status').textContent,'You got 127 test sats');
});
test('a code whose money is here already is not announced as new money',async t=>{
 const {ui,field}=fixture(t,{overrides:{receive:async()=>({amount:'127',fee:'1',already:true})}});let returned=0;
 await ui.open();type(field('wallet-receive-form').elements.token,token(TEST_MINT));await settle();
 assert.equal(field('wallet-error').textContent,'You already have this money. Nothing new came in.');assert.doesNotMatch(field('wallet-status').textContent,/You got/);
 assert(field('wallet-receive-form').elements.token,'another one can be pasted');
 await ui.openToken(token(TEST_MINT),()=>returned++);await settle();assert.equal(returned,0,'an order is not told that money came');
});
test('closing while money comes in keeps it without invoking a newer order return callback',async t=>{
 const wait=defer(),later=defer(),waits=[wait,later];const {ui}=fixture(t,{overrides:{receive:()=>waits.shift().promise}});let previous=0,next=0;
 await ui.openToken(token(TEST_MINT),()=>previous++);await settle();ui.hide();
 await ui.openToken(token(TEST_MINT),()=>next++);wait.resolve({amount:'127'});await settle();assert.equal(previous,0);assert.equal(next,0);
 later.resolve({amount:'127'});for(let i=0;i<10&&next===0;i++)await settle();assert.equal(previous,0);assert.equal(next,1,'the second one returns to its own order');
});
test('real sats retain exchange estimate and are never labeled test money',async t=>{
 const {ui,field,calls}=fixture(t,{mint:'https://mint.coinos.io'});await ui.open();assert.equal(field('wallet-balance').textContent,'€0.01');assert.equal(field('wallet-test-money').hidden,true);assert.equal(field('wallet-estimate').textContent,'128 sats');assert.ok(calls.estimates.length>0);
});
test('late ordinary send quote after closing cannot reappear on reopening',async t=>{
 const wait=defer();const {ui,field}=fixture(t,{overrides:{previewSend:()=>wait.promise}});await ui.open();type(field('wallet-send-form').elements.amount,'16');send(field('wallet-send-form'));await settle();ui.hide();await ui.open();wait.resolve({amount:'16',fee:'2'});await settle();assert.equal(field('wallet-send-preview').hidden,true);
});
test('money kept by another service we know adds that service without asking',async t=>{
 const {ui,calls}=fixture(t,{mint:'https://mint.coinos.io'});
 await ui.openToken(token(TEST_MINT));await settle();assert.deepEqual(calls.add,[TEST_MINT]);assert.equal(calls.receive.length,1);
});
test('a pasted invoice shows what it costs at once, and only the tap on Pay pays it',async t=>{
 const {bech32}=await import('@scure/base'),invoice=bech32.encode('lnbc20u',Array.from({length:180},(_,index)=>index%32),false);
 const paid=[];const {ui,field}=fixture(t,{overrides:{previewLightning:async value=>{assert.equal(value,invoice);return{quoteId:'q',amount:'2000',fee:'3'};},payLightning:async value=>paid.push(value)}});
 await ui.open();await click(field('wallet-send-tab'));buttons(field('wallet-send')).find(button=>button.dataset.send==='lightning').click();await settle();
 const paste=async text=>{type(field('wallet-pay-form').elements.invoice,text);await settle();};
 await paste(invoice.slice(0,-1));assert.match(field('wallet-pay-hint').textContent,/not a whole Lightning invoice/);
 await paste(' LIGHTNING:'+invoice.toUpperCase());assert.match(field('wallet-send-summary').textContent,/2,000 test sats · Fee up to 3 test sats/);assert.equal(field('wallet-pay-form').querySelector('textarea'),null);assert.deepEqual(paid,[]);
 await click(field('wallet-send-confirm'));assert.deepEqual(paid,[{quoteId:'q',maxFee:'3'}]);assert(field('wallet-pay-form').elements.invoice);
});
test('a code without a fee is made at once; a fee is shown first',async t=>{
 let fee='0';const {ui,field,calls}=fixture(t,{overrides:{previewSend:async amount=>({amount,fee})}});
 await ui.open();type(field('wallet-send-form').elements.amount,'16');await submit(field('wallet-send-form'));
 assert.equal(calls.send.length,1);assert.equal(field('wallet-token').hidden,false);assert.equal(field('wallet-token-text'),null,'copied, not read');
 fee='2';type(field('wallet-send-form').elements.amount,'17');await submit(field('wallet-send-form'));
 assert.equal(calls.send.length,1);assert.match(field('wallet-send-summary').textContent,/Fee up to 2 test sats/);await click(field('wallet-send-confirm'));assert.equal(calls.send.length,2);
});
test('the fee shows while typing, so a code takes one press, and the page tells when somebody collected it',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval']});const turn=async()=>{for(let i=0;i<6;i++)await new Promise(setImmediate);};
 let used=false,looks=0,checks=0;const {ui,field,calls}=fixture(t,{options:{isCodeUsed:async()=>{looks++;return used;}},overrides:{previewSend:async amount=>({amount,fee:'2'}),checkSent:async()=>{checks++;}}});
 void ui.open();await turn();field('wallet-send-tab').click();await turn();
 type(field('wallet-send-form').elements.amount,'16');await turn();t.mock.timers.tick(400);await turn();
 assert.match(field('wallet-send-summary').textContent,/Fee up to 2 test sats/);assert.equal(field('wallet-send-confirm').textContent,'Create code');assert.equal(calls.send.length,0);
 field('wallet-send-confirm').click();await turn();assert.equal(calls.send.length,1);assert.equal(field('wallet-token').hidden,false);
 checks=0;t.mock.timers.tick(10_000);await turn();assert.equal(looks,1);assert.equal(field('wallet-token').hidden,false);
 used=true;t.mock.timers.tick(10_000);await turn();assert.match(field('wallet-token-collected').textContent,/They have the money now/);assert.equal(field('wallet-token').hidden,true);assert.equal(checks,1);
 t.mock.timers.tick(60_000);await turn();assert.equal(looks,2,'nothing is left to look for');
});
test('reopening an order with zero remaining balance resends the durable token without another quote or spend',async t=>{
 let walletState,spends=0,previews=0,tokenReads=0;const exactToken='cashuBpersistedfixture',id='order-payment:one:'+TEST_MINT+':16';
 const {ui,field,state}=fixture(t,{overrides:{previewSend:async()=>{previews++;if(walletState.balance==='0')throw Error('Insufficient balance');return{amount:'16',fee:'2'};},send:async()=>{spends++;walletState.balance='0';walletState.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'complete',createdAt:1700000000});return{token:exactToken};},getToken:async key=>{tokenReads++;assert.equal(key,id);return exactToken;}}});walletState=state;
 const delivered=[];await ui.payOrder(order(),async token=>{delivered.push(token);throw Error('Chat unavailable');},()=>{});
 await click(field('wallet-order-pay'));await click(field('wallet-order-pay'));assert.equal(state.balance,'0');ui.hide();
 let done=0;await ui.payOrder(order(),async token=>delivered.push(token),()=>done++);assert.equal(field('wallet-order-pay').textContent,'Finish paying');assert.match(field('wallet-order-unfinished').textContent,/you only pay once/);assert.match(field('wallet-order-fee').textContent,/Fee 2 test sats/);
 await click(field('wallet-order-pay'));assert.deepEqual(delivered,[exactToken,exactToken]);assert.equal(done,1);assert.equal(spends,1);assert.equal(previews,1);assert.equal(tokenReads,1);
});
test('pending saved order payment recovers exact token before delivery without a new quote or spend',async t=>{
 const id='order-payment:one:'+TEST_MINT+':16';let recovered=0;const {ui,field,state,calls}=fixture(t,{balance:'0',overrides:{recover:async key=>{assert.equal(key,id);recovered++;return{token:'cashuBrecovered'};}}});state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'pending',createdAt:1700000000});let delivered;
 await ui.payOrder(order(),async token=>delivered=token,()=>{});await click(field('wallet-order-pay'));assert.equal(delivered,'cashuBrecovered');assert.equal(recovered,1);assert.equal(calls.preview.length,0);assert.equal(calls.send.length,0);
});
test('finishing a payment takes the one press on the order, and never pays anew by itself',async t=>{
 const id='order-payment:one:'+TEST_MINT+':16';let delivered,done=0;
 const turn=async()=>{for(let i=0;i<8;i++)await new Promise(done=>setImmediate(done));};
 const {ui,field,state,calls}=fixture(t,{balance:'40',overrides:{recover:async()=>({token:'cashuBrecovered'})}});
 await ui.payOrder(order(),async token=>delivered=token,()=>done++,{finish:true});await turn();
 assert.equal(delivered,undefined,'nothing was started before');assert.equal(calls.send.length,0);assert.equal(field('wallet-order-pay').textContent,'Pay 16 test sats');ui.hide();
 state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'pending',createdAt:1700000000});
 await ui.payOrder(order(),async token=>delivered=token,()=>done++,{finish:true});await turn();
 assert.equal(delivered,'cashuBrecovered');assert.equal(done,1);assert.equal(calls.send.length,0);
});
test('a payment whose money was used on another device starts again with what is left, after its fee was seen',async t=>{
 const id='order-payment:one:'+TEST_MINT+':16';let delivered,moved=0;
 const {ui,field,state,calls}=fixture(t,{balance:'40',overrides:{recover:async()=>{moved++;state.history=[];throw Error(MOVED);}}});state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'pending',createdAt:1700000000});
 await ui.payOrder(order(),async token=>delivered=token,()=>{});await click(field('wallet-order-pay'));
 assert.equal(moved,1);assert.equal(delivered,undefined);assert.equal(calls.preview.length,1);assert.equal(calls.send.length,0);
 assert.match(field('wallet-page')?.textContent??document.body.textContent,/used on another device, so this payment didn’t go out/);assert.match(field('wallet-order-fee').textContent,/2 test sats/);
 await click(field('wallet-order-pay'));assert.equal(calls.send.length,1);assert.equal(calls.send[0].idempotencyKey,id);assert.ok(delivered);
});

test('wallet opening never requests an invoice until explicit submit',async t=>{
 let invoices=0;const {ui,field,state,client}=fixture(t,{mint:'https://mint.coinos.io',overrides:{createInvoice:async amount=>{invoices++;const invoice={id:'invoice',amount,mint:'https://mint.coinos.io',request:'lnbc10n1'+'q'.repeat(110),state:'UNPAID',expiresAt:Math.floor(Date.now()/1000)+600};state.invoices.push(invoice);return invoice;}}});
 await ui.open();await click(field('wallet-receive-tab'));assert.equal(invoices,0);assert.equal(field('wallet-invoice-qr').hidden,true);
 type(field('wallet-invoice-form').elements.amount,'100');await submit(field('wallet-invoice-form'));assert.equal(invoices,1);assert.equal(field('wallet-invoice-qr').hidden,false);assert.match(field('wallet-invoice-qr').src,/^data:image\/svg\+xml/);assert.match(field('wallet-open-invoice').href,/^lightning:lnbc/);
 state.invoices[0].state='ISSUED';await client.selectMint('https://mint.coinos.io');await settle();assert.equal(invoices,1);assert.equal(field('wallet-open-invoice').hidden,true);assert.equal(field('wallet-invoice-qr').hidden,true);
});
test('fake-mint invoices never expose a real-wallet link or payable QR',async t=>{
 const {ui,field,state}=fixture(t);state.invoices.push({id:'fake',mint:TEST_MINT,amount:'100',request:'lnbc10n1'+'q'.repeat(110),state:'UNPAID'});await ui.open();assert.equal(field('wallet-open-invoice').hidden,true);assert.equal(field('wallet-invoice-qr').hidden,true);
});

test('reclaim reviews fee and invalidation before spending and ignores a closed review',async t=>{
 let reclaimed=0;const {ui,field,state}=fixture(t,{overrides:{previewReclaimToken:async()=>({mint:TEST_MINT,amount:'16',fee:'1',received:'15'}),reclaimToken:async(id,options)=>{reclaimed++;assert.equal(id,'sent');assert.equal(options.maxFee,'1');return{amount:'15'};}}});state.history.push({id:'sent',mint:TEST_MINT,type:'send',amount:'16',fee:'1',state:'complete',createdAt:1700000000,canReclaim:true});await ui.open();
 const reclaim=buttons(field('wallet-history')).find(el=>el.textContent==='Take back');await click(reclaim);assert.equal(reclaimed,0);assert.equal(field('wallet-reclaim').hidden,false);assert.match(field('wallet-reclaim-summary').textContent,/15 test sats.*1 test sat$/);await click(field('wallet-reclaim-confirm'));assert.equal(reclaimed,1);
 await click(reclaim);ui.hide();await click(field('wallet-reclaim-confirm'));assert.equal(reclaimed,1);
});

test('Activity identifies escrow deposits, payouts and refunds and keeps bearer-token actions on ordinary payments',async t=>{
 const {ui,field,state}=fixture(t,{overrides:{getToken:async()=>{throw Error('not called');},previewReclaimToken:async()=>{}}});
 for(const [id,type,escrow] of [['one','send','funding'],['two','receive','payout'],['three','receive','refund'],['four','send']]){
   state.history.push({id,type,escrow,mint:TEST_MINT,amount:'16',fee:'1',state:'complete',createdAt:1,canReclaim:true});
 }
 await ui.open();
 const rows=[...field('wallet-history').children];
 assert.deepEqual(rows.map(row=>row.querySelector('strong').textContent),['Locked for an order','Order money received','Order money came back','Sent']);
 for(const row of rows.slice(0,3))assert.deepEqual(buttons(row).map(el=>el.textContent),[]);
 assert.deepEqual(buttons(rows[3]).map(el=>el.textContent),['Show code','Take back']);
});

test('a top-up paid in another app is collected on return and before saying there is not enough money',async t=>{
 let paid=false;const checks=[],asked=[];
 const {ui,state}=fixture(t,{balance:'0',overrides:{checkInvoice:async id=>{checks.push(id);if(paid){state.mints[0].balance='50';state.invoices[0].state='ISSUED';}},escrow:async()=>{asked.push(state.mints[0].balance);if(state.mints[0].balance==='0')throw Error('You need 24 more sats');return{fee:1};}}});
 state.invoices.push({id:'old',mint:TEST_MINT,amount:'50',request:'x',state:'UNPAID',expiresAt:Date.now()/1000+600},{id:'done',mint:TEST_MINT,amount:'1',request:'x',state:'ISSUED'});
 const preview={op:'preview_fund',trade_id:'t',terms:{mint:TEST_MINT,sats:24}};
 await assert.rejects(ui.escrow(preview),/24 more/);paid=true;
 assert.deepEqual(await ui.escrow(preview),{fee:1});assert.deepEqual([...new Set(checks)],['old']);assert.deepEqual(asked,['0','50']);
});

test('a person who signed in with their words is asked once whether the other device is lost, also when the page knows them only later',async t=>{
 let here;const {ui,field}=fixture(t,{status:'disabled',options:{recovery:()=>here}}),lost=()=>field('wallet-lost-device');
 await ui.open();await settle();assert.equal(lost(),null);
 here={words:'one two',madeHere:false,owner:'c'.repeat(64),device:'d'.repeat(64)};ui.accountChanged();await settle();
 assert.match(lost().textContent,/Did you lose your other device\?/);
 buttons(lost()).at(-1).click();await settle();assert.equal(lost().tagName,'DETAILS','it stays in the settings');
 here=undefined;ui.accountChanged();await settle();assert.equal(lost(),null);
});
test('money that the words bring back asks for them to be written down, until that is done',async t=>{
 const owner='c'.repeat(64),here={words:'abandon '.repeat(11)+'about',madeHere:true,owner,device:owner},kept=new Map();let shown=0;
 const before=Object.getOwnPropertyDescriptor(globalThis,'localStorage');t.after(()=>Object.defineProperty(globalThis,'localStorage',before??{value:undefined,configurable:true}));
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:key=>kept.get(key)??null,setItem:(key,value)=>kept.set(key,value)}});

 const {ui}=fixture(t,{overrides:{isFrom:()=>true},options:{recovery:()=>here,profile:()=>({owner,backup:{words:async()=>{shown++;return true;}},copied:false})}}),card=()=>document.querySelector('.backup-reminder');
 await ui.open();for(let tries=0;!card()&&tries<200;tries++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.match(card().textContent,/Don’t lose your profile and money/);assert.match(card().textContent,/name, listings, reviews and money\./);
 buttons(card())[0].click();await settle();assert.equal(shown,1);assert(!card());
});
test('a wallet that could not be fetched yet is not called locked',async()=>{
 const page=document.createElement('div');document.body.append(page);
 const ui=setupWallet({page,isPreview:()=>false,loadClient:async()=>{throw new TypeError('Importing a module script failed.');}});
 await assert.rejects(ui.escrow({op:'key',trade_id:'t'}),/could not load: network error/);
 page.remove();
});

test('an amount the wallet can’t cover says so while typing',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval']});const turn=async()=>{for(let i=0;i<6;i++)await new Promise(setImmediate);};
 const {ui,field,calls}=fixture(t,{overrides:{previewSend:async amount=>{if(Number(amount)>128)throw Error('Not enough money in this wallet. Add '+(amount-128)+' sats');return{amount,fee:'0'};}}});
 void ui.open();await turn();field('wallet-send-tab').click();await turn();const amount=field('wallet-send-form').elements.amount,create=()=>buttons(field('wallet-send-form'))[0];
 type(amount,'500');await turn();assert.equal(field('wallet-send-problem'),null);t.mock.timers.tick(400);await turn();assert.match(field('wallet-send-problem').textContent,/Add 372 sats/);assert.equal(create().disabled,true);
 type(amount,'50');await turn();assert.equal(field('wallet-send-problem'),null);assert.equal(create().disabled,false);t.mock.timers.tick(400);await turn();assert.equal(field('wallet-send-problem'),null);assert.equal(calls.send.length,0);
});
test('the wallet says when a larger coin is in use for a smaller payment',async t=>{
 const {ui,field,state}=fixture(t,{balance:'40'});state.mints=[{url:TEST_MINT,supported:true,balance:'40',reserved:'64'}];state.selectedMint=TEST_MINT;state.pending=[{id:'x',type:'send',mint:TEST_MINT,amount:'24',state:'pending'}];
 await ui.open();await settle();assert.match(field('wallet-aside').textContent,/^40 test sats more is set aside until that is settled\.$/);
 ui.hide();state.mints[0].reserved='24';await ui.open();await settle();assert(!field('wallet-aside'));
});
test('a payment that was cut off is remembered until the other person has it',async t=>{
 const {paymentUnfinished}=await import('../src/wallet/unfinished.ts'),id='order-payment:cut:'+TEST_MINT+':16';let fail='nothing went out',history=[];
 const {ui,field,state}=fixture(t,{balance:'40',overrides:{send:async()=>{if(fail){state.history=history;throw Error(fail);}return{token:'cashuBtest'};}}}),cut=order('cut');
 const pay=async(deliver=async()=>{throw Error('no chat yet');})=>{await ui.payOrder(cut,deliver,()=>{});await settle();await click(field('wallet-order-pay'));};
 await pay();assert.equal(paymentUnfinished(id),false);
 fail='answer lost';history=[{id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'pending',createdAt:1700000000}];await pay();assert.equal(paymentUnfinished(id),true);
 state.history=[];fail='';await pay();assert.equal(paymentUnfinished(id),true,'made, but not handed over');
 await pay(async()=>{});assert.equal(paymentUnfinished(id),false);
});
test('money taken back in the wallet before its code went out can pay the order again, as a payment of its own',async t=>{
 const {paymentUnfinished,paymentStarted}=await import('../src/wallet/unfinished.ts'),id='order-payment:back:'+TEST_MINT+':16',delivered=[];
 const {ui,field,state,calls}=fixture(t,{balance:'40',overrides:{previewReclaimToken:async()=>({mint:TEST_MINT,amount:'16',fee:'1',received:'15'}),reclaimToken:async()=>{Object.assign(state.history[0],{state:'cancelled',canReclaim:false});return{amount:'15'};}}});
 paymentStarted(id);state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'complete',canReclaim:true,createdAt:1700000000});
 await ui.open();await click(buttons(field('wallet-history')).find(el=>el.textContent==='Take back'));await click(field('wallet-reclaim-confirm'));
 assert.equal(paymentUnfinished(id),false,'nothing is on its way any more');ui.hide();
 await ui.payOrder(order('back'),async code=>delivered.push(code),()=>{});await settle();assert.match(field('wallet-order-pay').textContent,/^Pay /);
 await click(field('wallet-order-pay'));if(!calls.send.length)await click(field('wallet-order-pay'));
 assert.deepEqual(calls.send.map(call=>call.idempotencyKey),[id+':again1']);assert.equal(delivered.length,1);assert.equal(paymentUnfinished(id),false);
});
/** Order numbers start with the buyer's key. */
const GONE='ab12:5f-gone';
/** A wallet that keeps what it sent, and can take it back. */
const remembering=calls=>{const sent=[];return{sent,overrides:{
 send:async({amount,idempotencyKey})=>{sent.push(idempotencyKey);calls.state.history.push({id:idempotencyKey,type:'send',mint:TEST_MINT,amount,fee:'2',state:'complete',canReclaim:true,createdAt:1700000000});await calls.wait;return{token:'code:'+idempotencyKey};},
 getToken:async id=>'code:'+id,previewReclaimToken:async()=>({mint:TEST_MINT,amount:'16',fee:'1',received:'15'}),
 reclaimToken:async(id,options)=>{assert.equal(options.maxFee,'1');calls.back.push(id);Object.assign(calls.state.history.find(item=>item.id===id),{state:'cancelled',canReclaim:false,back:'15'});return{amount:'15'};}}};};
test('a payment of an order that was cancelled meanwhile is not handed over, and comes back in one press',async t=>{
 const {unfinishedFor}=await import('../src/wallet/unfinished.ts'),wait=defer(),calls={back:[],wait:wait.promise},open=order(GONE),orders=new Map([[GONE,open]]),delivered=[];let done=0;
 const {ui,field,state}=fixture(t,{orders,...remembering(calls)});calls.state=state;
 await ui.payOrder(open,async code=>delivered.push(code),()=>done++);await settle();field('wallet-order-pay').click();if(!state.history.length){await settle();field('wallet-order-pay').click();}await settle();
 assert.equal(field('wallet-order-unfinished'),null,'nobody has to finish what is still going on');assert.deepEqual(unfinishedFor(GONE),[]);
 orders.set(GONE,{...open,status:'cancelled'});wait.resolve();await settle();
 assert.deepEqual(delivered,[]);assert.equal(done,1,'back on the order');assert.deepEqual(unfinishedFor(GONE).map(entry=>[entry.mint,entry.amount]),[[TEST_MINT,'16']]);
 await ui.open();await settle();const row=field('wallet-history').firstElementChild;assert.equal(row.querySelector('strong').textContent,'Payment that never arrived');assert.match(row.textContent,/Coffee · Still yours/);ui.hide();
 assert.equal(await ui.bringBack(GONE),'The money is back in your wallet');assert.equal(calls.back.length,1);assert.deepEqual(unfinishedFor(GONE),[]);
 await ui.bringBack(GONE);assert.equal(calls.back.length,1);
});
test('a payment that never arrived comes back before another amount is paid',async t=>{
 const {paymentStarted,unfinishedFor}=await import('../src/wallet/unfinished.ts'),calls={back:[]},id='order-payment:ab12:more:'+TEST_MINT+':16',asked={...order('ab12:more'),payment:{...order().payment,amount:'20'}},seen=[];
 const kept=remembering(calls);kept.overrides.previewSend=async amount=>{seen.push([amount,calls.back.length]);return{amount,fee:'2'};};
 const {ui,field,state}=fixture(t,{orders:new Map([['ab12:more',asked]]),...kept});calls.state=state;
 state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'complete',canReclaim:true,createdAt:1700000000});paymentStarted(id,{mint:TEST_MINT,amount:'16'});
 const delivered=[];await ui.payOrder(asked,async code=>delivered.push(code),()=>{});await settle();
 assert.deepEqual(seen,[['20',1]],'the money is there again before the fee is asked');assert.deepEqual(unfinishedFor('ab12:more'),[]);
 await click(field('wallet-order-pay'));assert.deepEqual(delivered,['code:order-payment:ab12:more:'+TEST_MINT+':20']);
});
test('bringing back what never left the wallet, or what somebody used, asks nothing more of anybody',async t=>{
 const {paymentStarted,unfinishedFor}=await import('../src/wallet/unfinished.ts'),id='order-payment:odd:'+TEST_MINT+':16';
 const {ui,state}=fixture(t,{overrides:{previewReclaimToken:async()=>{throw Error('This token has already been used.');},received:async()=>false,recover:async()=>({}),setAside:async()=>false}});
 paymentStarted(id);assert.equal(await ui.bringBack('odd'),'The money is in your wallet');assert.deepEqual(unfinishedFor('odd'),[]);
 paymentStarted(id);state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',state:'complete',createdAt:1700000000});
 await assert.rejects(ui.bringBack('odd'),/This money is gone/);assert.deepEqual(unfinishedFor('odd'),[]);
 // While its service is busy it stays on the order.
 Object.assign(state.history.at(-1),{state:'pending'});paymentStarted(id);await assert.rejects(ui.bringBack('odd'),/still working on this/);assert.equal(unfinishedFor('odd').length,1);
 window.localStorage?.removeItem('iris-market:unfinished-payments:v1');
});
test('a payment that its service holds on to makes room for another try, and nobody is paid twice',async t=>{
 const id='order-payment:one:'+TEST_MINT+':16';let delivered,long=false;const aside=[];
 const {ui,field,state,calls}=fixture(t,{balance:'40',overrides:{recover:async()=>{throw Error(HELD);},setAside:async key=>{aside.push(key);if(long)state.history=[];return long;}}});state.history.push({id,type:'send',mint:TEST_MINT,amount:'16',fee:'2',state:'pending',createdAt:1700000000});
 await ui.payOrder(order(),async token=>delivered=token,()=>{});await click(field('wallet-order-pay'));
 assert.match(document.body.textContent,/still holds this money\. It isn’t lost/);assert.equal(calls.preview.length,0,'it may still go through');
 long=true;await click(field('wallet-order-pay'));assert.deepEqual(aside,[id,id]);assert.equal(delivered,undefined);assert.equal(calls.preview.length,1);
 assert.match(document.body.textContent,/still holds your first try\. Nobody else gets that money/);assert.match(field('wallet-order-fee').textContent,/2 test sats/);
 await click(field('wallet-order-pay'));assert.equal(calls.send[0].idempotencyKey,id);assert.ok(delivered);
});
test('money that came in here is never called gone, also when the answer got lost',async t=>{
 const told=[];let used=true,came='127';const code=token(TEST_MINT);
 const {ui}=fixture(t,{options:{isCodeUsed:async()=>used,onMoney:(...row)=>told.push(row.slice(1))},overrides:{received:async()=>{if(came==='offline')throw Error('offline');return came;}}});
 await ui.lookFor(code,'one');assert.deepEqual(told.splice(0),[['kept','127','one']]);
 // It is still on its way, or nobody can tell.
 came=undefined;await ui.lookFor(code,'one');came='offline';await ui.lookFor(code,'one');assert.deepEqual(told,[]);
 came=false;await ui.lookFor(code,'one');assert.deepEqual(told.splice(0),[['gone',undefined,'one']]);
 used=false;await ui.lookFor(code,'one');assert.deepEqual(told,[]);
});
test('a locked wallet does not call money gone that may be inside',async t=>{
 const told=[];const {ui}=fixture(t,{status:'locked',options:{isCodeUsed:async()=>true,onMoney:(...row)=>told.push(row)}});
 await ui.lookFor(token(TEST_MINT),'one');assert.deepEqual(told,[]);
});
test('collecting an order payment needs the agreed mint and at least the agreed amount, and can be retried',async t=>{
 const received=[];const {ui,calls}=fixture(t,{status:'disabled',overrides:{receive:async(value,options)=>{received.push(options.operationId);if(received.length===1)throw Error('offline');}}});
 const paid=(amount,mint=TEST_MINT)=>({id:'one',payment:{status:'requested',mint,amount}});
 await assert.rejects(ui.collect(token(TEST_MINT),paid('129')),/different from what you asked for/);
 await assert.rejects(ui.collect(token('https://other.example'),paid('128')),/different from what you asked for/);
 assert.equal(calls.enable.length,0);
 await assert.rejects(ui.collect(token(TEST_MINT),paid('128')),/offline/);await ui.collect(token(TEST_MINT),paid('128'));
 assert.equal(received.length,2);assert.match(received[0],/^order-collect:one:[0-9a-f]{16}$/);assert.equal(received[0],received[1],'trying again finishes the same payment');assert.deepEqual(calls.enable,[TEST_MINT]);
});
test('two different backup passwords are kept to correct, and the reason is next to the button',async t=>{
 const saved=[];const {ui,field}=fixture(t,{overrides:{exportEncryptedBackup:async password=>{saved.push(password);throw Error('stop here');}}});
 await ui.open();await settle();
 const form=field('wallet-backup'),{password,repeat}=form.elements,said=()=>/The two passwords are not the same\./.test(form.textContent);
 type(password,'a long password');type(repeat,'a long passwort');await submit(form);
 assert(said());assert.deepEqual([password.value,repeat.value,saved.length],['a long password','a long passwort',0]);
 type(repeat,'a long password');await settle();assert(!said());await submit(form);
 assert.deepEqual(saved,['a long password']);assert.deepEqual([password.value,repeat.value],['','']);
});
test('a restored wallet checks by itself what was spent since the backup, and keeps the money when that fails',async t=>{
 for(const offline of [false,true]){
  const seen=[];const {ui,field,client}=fixture(t,{status:'absent',overrides:{
   importEncryptedBackup:async(text,password)=>{seen.push(['restore',text,password]);},
   refresh:async()=>{seen.push(['refresh']);if(offline)throw Error('No connection');}}});
  ui.open();await settle();
  const form=field('wallet-import');Object.defineProperty(form.querySelector('[name=backup]'),'files',{value:[{size:10,text:async()=>'saved'}]});
  form.querySelector('[name=password]').value='a long password';await submit(form);
  assert.deepEqual(seen,[['restore','saved','a long password'],['refresh']]);assert.equal(field('wallet-error').textContent,'');assert(client);
 }
});
