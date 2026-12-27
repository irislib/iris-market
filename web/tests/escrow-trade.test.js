import test from 'node:test';
import assert from 'node:assert/strict';
import '../../shared/escrow/trade.js';

const E=globalThis.IrisEscrow;
const buyer='1'.repeat(64),seller='2'.repeat(64),provider='3'.repeat(64),id='a'.repeat(64),revision='b'.repeat(64);
const listing={title:'Camera',id:seller+':camera',author:seller,event_id:revision,status:'active',side:'offer',escrow:{trade:'goods'}};
const mint='https://mint.example',key=(n)=>'02'+String(n).repeat(64);
const row=(p,action,params={})=>({peer:p===buyer?seller:p,mine:p===buyer,step:{v:1,trade_id:id,action,...params}});
const d=E.dealFromListing(listing,buyer,provider,mint,50),deal_hash=await E.hash(d);
const terms={mint,sats:50,buyer_key:key(4),seller_key:key(5),provider:{profile:provider,key:key(6),signature:'0'.repeat(128)}};
const terms_hash=await E.hash(terms);
const phases=[row(buyer,'invite',{deal:d}),row(buyer,'join',{deal_hash,key:terms.buyer_key}),row(seller,'join',{deal_hash,key:terms.seller_key}),row(provider,'join',{deal_hash,key:terms.provider.key,provider:terms.provider}),...[buyer,seller,provider].map(p=>row(p,'approve',{deal_hash,terms_hash}))];
const verified=await E.project(phases,id,buyer);
test('the policy pins all three participants and key bindings',()=>{
  assert.deepEqual(verified.terms,terms);
  assert.equal(verified.approved.size,3);
  assert.equal(verified.token,undefined);
});
test('test-money goods can only propose and approve test-mint terms', async()=>{
  for(const currency of ['TESTSAT','TESTSATS']){
    const item={...listing,price:'16',currency};
    for(const url of ['https://testnut.cashu.space','http://127.0.0.1:3338']){
      assert.equal(E.dealFromListing(item,buyer,provider,url,32).mint,url);
    }
    for(const url of [mint,'https://testnut.example','https://testnut.cashu.space.example']){
      assert.throws(()=>E.dealFromListing(item,buyer,provider,url,32),/Choose a test mint/);
      await assert.rejects(E.exactListing(async()=>item,{...d,mint:url}),/Choose a test mint/);
    }
  }
});
test('bitcoin trades reverse who pays and bind the signed fiat quote and sats',async()=>{
  const bitcoin={...listing,price:'10.00',currency:'EUR',escrow:{trade:'bitcoin_fiat',sats:1000,method:'bank_transfer'}};
  const offer=E.dealFromListing(bitcoin,buyer,provider,mint,1000);
  assert.equal(offer.funder,seller);
  assert.deepEqual(offer.fiat,{price:'10.00',currency:'EUR',method:'bank_transfer'});
  await E.exactListing(async()=>bitcoin,offer);
  await assert.rejects(E.exactListing(async()=>bitcoin,{...offer,fiat:{...offer.fiat,currency:'USD'}}),/listing changed/);
  const {fiat,...legacy}=offer;
  await E.exactListing(async()=>bitcoin,legacy);
  assert.throws(()=>E.dealFromListing(bitcoin,buyer,provider,mint,100));
  assert.throws(()=>E.dealFromListing({...bitcoin,status:'closed'},buyer,provider,mint,1000));
});
test('borrowed trade IDs and counterparty assertions cannot fund another proposal',async()=>{
  const foreign='d'.repeat(64),injected=[row(foreign,'funded',{deal_hash,terms_hash,token:'stolen'}),row(seller,'funded',{deal_hash,terms_hash,token:'stolen'}),row(buyer,'funded',{deal_hash,terms_hash:'e'.repeat(64),token:'stolen'})];
  assert.equal((await E.project([...phases,...injected],id,buyer)).token,undefined);
  assert.equal((await E.project([...phases.slice(0,-1),row(buyer,'funded',{deal_hash,terms_hash,token:'locked'})],id,buyer)).token,undefined);
  await assert.rejects(E.project([...phases,row(seller,'join',{deal_hash,key:key(7)})],id,buyer),/Conflicting/);
});
test('release requires beneficiary package; provider needs a dispute; receipt must come from the recipient',async()=>{
  const base=[...phases,row(buyer,'funded',{deal_hash,terms_hash,token:'locked'})];
  const args={deal_hash,terms_hash,direction:'release',swap:{inputs:[{}],outputs:[{}]}};
  const forged=await E.project([...base,row(buyer,'payout',args)],id,buyer);assert.equal(forged.payouts.release,undefined);
  const offers=[...base,row(seller,'payout',args),row(provider,'cosign',args)];
  assert.equal((await E.project(offers,id,buyer)).cosigns.release.length,0);
  const disputed=[...offers,row(buyer,'dispute',{deal_hash,terms_hash})];
  assert.equal((await E.project(disputed,id,buyer)).cosigns.release.length,1);
  assert.equal((await E.project([...disputed,row(provider,'settled',args)],id,buyer)).settled.release,false);
  assert.equal((await E.project([...disputed,row(seller,'settled',args)],id,buyer)).settled.release,true);
});
test('starting or funding uses the verified current revision',async()=>{
  await assert.rejects(E.exactListing(async()=>({...listing,event_id:'e'.repeat(64)}),d),/listing changed/);
  await E.exactListing(async()=>listing,d);
});

test('provider search separates advertised services, mutual follows and ordinary contacts',()=>{
  const known=[{id:buyer,name:'Robin'},{id:seller,name:'Robin'}, {id:'c'.repeat(64),name:'Robin A',contact:true},
    {id:provider,name:'Robin B',advertised:true}, {id:'d'.repeat(64),name:'Robin C',mutual:true}];
  assert.deepEqual(E.candidates(known,buyer,seller,'  ROBIN ').map(p=>p.name),['Robin B','Robin C','Robin A']);
  assert.deepEqual(E.candidates(known,buyer,seller,'d'.repeat(12)).map(p=>p.name),['Robin C']);
  assert.deepEqual(E.candidates(known,buyer,seller,'unknown'),[]);
  // Nobody is suggested who never offered to do this.
  assert.deepEqual(E.candidates(known,buyer,seller,'').map(p=>p.name),['Robin B']);
});

test('traders check the exact private order before joining, approving or funding',async()=>{
  const order_id=buyer+':00000000-0000-4000-8000-000000000001',linked={...d,order_id,quantity:2};
  const order={id:order_id,buyer,seller,listing_id:listing.id,title:listing.title,currency:'SATS',provider,trade_id:id,quantity:2,status:'requested'};
  E.validateDeal(linked);
  await E.exactListing(async()=>listing,linked);
  await E.exactOrder(async()=>order,buyer,id,linked);
  for(const wrong of [{provider:seller},{seller:provider},{quantity:1},{trade_id:revision},{listing_id:'other'},{status:'cancelled'},{title:'Gold bar'},{currency:'TESTSAT'}])
    await assert.rejects(E.exactOrder(async()=>({...order,...wrong}),seller,id,linked));
  await E.exactOrder(()=>assert.fail('Provider must never fetch private order details'),provider,id,linked);
  // Play money never pays for something real, whoever offers it.
  await assert.rejects(E.exactOrder(async()=>order,seller,id,{...linked,mint:'https://testnut.cashu.space'}),/Test money/);
  // The seller may have changed or closed the listing since, but it must be theirs.
  await E.exactListing(()=>assert.fail('An order keeps what was agreed'),linked);
  await assert.rejects(E.exactListing(async()=>listing,{...linked,listing_id:provider+':camera'}),/somebody else/);
  await E.exactOrder(()=>assert.fail('Legacy agreements do not require an order'),seller,id,d);
});

test('only a participant can decline, and a late decline never strands an approved payment',async()=>{
  const rogue=row('c'.repeat(64),'decline',{deal_hash});
  const decline=row(provider,'decline',{deal_hash});
  const pending=phases.slice(0,3);
  assert.equal((await E.project([...pending,rogue],id,buyer)).declined,undefined);
  assert.equal((await E.project([...pending,decline],id,buyer)).declined,provider);
  const t=await E.project([...phases,decline,row(buyer,'funded',{deal_hash,terms_hash,token:'locked'})],id,buyer);
  assert.equal(t.declined,undefined);assert.equal(t.token,'locked');
});

test('the trade discussion deduplicates both local recipients and filters unrelated senders and deals',async()=>{
  const message={deal_hash,message_id:'9'.repeat(64),text:'Friday pickup?'};
  const own=row(buyer,'comment',message), outsider=row('8'.repeat(64),'comment',message);
  const other=row(provider,'comment',{...message,deal_hash:id,text:'Other trade'});
  const records=[...phases,own,own,outsider,other];
  assert.deepEqual((await E.project(records,id,buyer)).messages.map(m=>[m.author,m.text]),[[buyer,'Friday pickup?']]);
});

test('merchant consents to both the named provider and order before announcing a join',async()=>{
  const order_id=buyer+':10000000-0000-4000-8000-000000000001',linked={...d,order_id,quantity:1};
  const order={id:order_id,buyer,seller,listing_id:listing.id,title:listing.title,currency:'SATS',provider,trade_id:id,quantity:1,status:'requested'};
  const actions=[];
  const api=async(method,args)=>{
    actions.push(method);
    if(method==='listing')return listing;
    if(method==='order')return order;
    if(method==='wallet')return {key:key(5)};
    if(method==='acceptOrder'){assert.deepEqual(args,{id:order_id,trade_id:id,provider});order.status='accepted';}
  };
  await assert.rejects(E.exactOrder(api,buyer,id,linked,true),/merchant/);
  await E.join(api,seller,{id,d:linked,dealHash:await E.hash(linked)});
  assert.equal(order.status,'accepted');
  assert.deepEqual(actions.slice(-2),['acceptOrder','send']);
  await E.exactOrder(api,buyer,id,linked,true);
  await E.join(api,seller,{id,d:linked,dealHash:await E.hash(linked)});
  assert.equal(actions.filter(a=>a==='acceptOrder').length,1);
  // Provider join must request a trade_id-bound certificate.
  let certArgs;
  const providerApi=async(method,args)=>{
    if(method==='listing')return listing;
    if(method==='wallet')return {key:key(6)};
    if(method==='certificate'){certArgs=args;return terms.provider;}
  };
  await E.join(providerApi,provider,{id,d:linked,dealHash:await E.hash(linked)});
  assert.deepEqual(certArgs,{key:key(6),trade_id:id});
});

test('post-funding conflicting steps and spoofed cosigns cannot brick a funded trade or lock out provider resolution',async()=>{
  const as=(viewer,rows)=>rows.map(r=>{const who=r.mine?buyer:r.peer;return {...r,mine:who===viewer,peer:who===viewer?(viewer===buyer?seller:buyer):who};});
  const funded=[...phases,row(buyer,'funded',{deal_hash,terms_hash,token:'valid-locked-token'})];
  // Post-funding conflicting join from a dishonest trader must not throw or strand funds.
  const afterJoinSabotage=await E.project(as(provider,[...funded,row(seller,'join',{deal_hash,key:key(7)})]),id,provider);
  assert.deepEqual(afterJoinSabotage.terms,terms);
  assert.equal(afterJoinSabotage.token,'valid-locked-token');
  // Conflicting second funded record from funder preserves both candidates for verification instead of bricking.
  const afterFundedSabotage=await E.project(as(seller,[...funded,row(buyer,'funded',{deal_hash,terms_hash,token:'bogus-token'})]),id,seller);
  assert.deepEqual(afterFundedSabotage.tokens,['valid-locked-token','bogus-token']);
  // Conflicting refund payouts from buyer isolate conflict to refund without blocking seller release.
  const releaseArgs={deal_hash,terms_hash,direction:'release',swap:{inputs:[{id:'a'}],outputs:[{id:'b'}]}};
  const refund1={deal_hash,terms_hash,direction:'refund',swap:{inputs:[{id:'r1'}],outputs:[{id:'o1'}]}};
  const refund2={deal_hash,terms_hash,direction:'refund',swap:{inputs:[{id:'r2'}],outputs:[{id:'o2'}]}};
  const mixed=await E.project(as(provider,[...funded,row(seller,'payout',releaseArgs),row(buyer,'payout',refund1),row(buyer,'payout',refund2)]),id,provider);
  assert.equal(mixed.payoutConflicts.refund,true);
  assert.equal(mixed.payouts.refund,undefined);
  assert.deepEqual(mixed.payouts.release,releaseArgs.swap);
  // Spoofed cosign by buyer during dispute leaves provider able to cosign (tracked per actor in cosigners).
  const disputed=[...funded,row(seller,'payout',releaseArgs),row(seller,'dispute',{deal_hash,terms_hash}),row(buyer,'cosign',{...releaseArgs,swap:{inputs:[{bad:true}],outputs:[{bad:true}]}})];
  const beforeProvider=await E.project(as(provider,disputed),id,provider);
  assert.deepEqual(beforeProvider.cosigners.release,[buyer]);
  assert.equal(beforeProvider.cosigners.release.includes(provider),false);
  const afterProvider=await E.project(as(seller,[...disputed,row(provider,'cosign',releaseArgs)]),id,seller);
  assert.deepEqual(afterProvider.cosigners.release,[buyer,provider]);
  assert.equal(afterProvider.cosigns.release.length,2);
});

// Three people, each with their own device, exchanging real steps through a shared log.
function threePeople({refund_at}={}){
  const order_id=buyer+':20000000-0000-4000-8000-000000000001';
  const deal={...E.dealFromListing(listing,buyer,provider,mint,50,{refund_at}),order_id,quantity:1};
  const order={id:order_id,buyer,seller,listing_id:listing.id,title:listing.title,currency:'SATS',provider,trade_id:id,quantity:1,status:'requested'};
  const keys={[buyer]:key(4),[seller]:key(5),[provider]:key(6)}, log=[], spent=[], clock={at:1000};
  const signed={}, calls=[], ended=[];
  const api=who=>async(method,args)=>{
    calls.push([who,method,args.op]);
    if(method==='listing')return listing;
    if(method==='order')return order;
    if(method==='certificate')return {profile:provider,key:args.key,signature:'0'.repeat(128)};
    if(method==='acceptOrder'){order.status='accepted';return true;}
    if(method==='returned'||method==='received'){assert.notEqual(who,provider);assert.equal(args.id,order_id);ended.push([who,method]);if(!['delivered','cancelled'].includes(order.status))order.status=method==='returned'?'cancelled':'delivered';return true;}
    if(method==='send'){for(const peer of args.peers)log.push({from:who,to:peer,step:args.step,created_at:clock.at});return true;}
    if(method==='wallet'){
      if(args.op==='key')return {key:keys[who]};
      if(args.op==='recover_funding')return {token:signed.paid??null};
      if(args.op==='check'){assert.equal(args.token,'locked');return {amount:50,fee:0};}
      if(args.op==='prepare')return {swap:{inputs:[{who}],outputs:[{to:who}]}};
      if(args.op==='cosign')return {swap:{...args.swap,by:who}};
      if(args.op==='complete'){spent.push([who,args.direction]);return {received:50};}
    }
    throw Error('Unexpected '+method+' '+args.op);
  };
  const view=who=>E.project(log.filter(r=>r.from===who||r.to===who).map(r=>({mine:r.from===who,peer:r.from===who?r.to:r.from,created_at:r.created_at,step:r.step})),id,who);
  const seen={[buyer]:{},[seller]:{},[provider]:{}};
  const settle=async(online=[buyer,seller,provider])=>{for(let i=0;i<12;i++){let moved=false;for(const who of online)if(await E.advance(api(who),who,await view(who),seen[who]))moved=true;if(!moved)return;}assert.fail('The trade never settled down');};
  const cosign=async(who,direction)=>{const t=await view(who);await E.say(api(who),who,t,'cosign',{direction,swap:t.payouts[direction]});};
  const agree=async()=>{
    await E.send(api(buyer),buyer,id,deal,{action:'invite',deal});
    for(const who of [buyer,seller,provider])await E.join(api(who),who,await view(who));
    await settle();
  };
  const pay=async()=>{signed.paid='locked';await E.say(api(buyer),buyer,await view(buyer),'funded',{token:'locked'});await settle();};
  const paid=token=>{signed.paid=token;};
  return {api,view,settle,cosign,agree,pay,paid,order,log,spent,calls,clock,deal,ended};
}
const soon=()=>Math.floor(Date.now()/1000)+30*86400;

test('people only accept, pay and release; every other step happens by itself',async()=>{
  const p=threePeople({refund_at:soon()});
  await p.agree();
  let t=await p.view(buyer);
  assert.equal(t.approved.size,3);assert.equal(t.token,undefined);
  assert.equal(t.terms.refund_key,key(4));assert.equal(t.terms.refund_at,p.deal.refund_at);
  await p.pay();
  t=await p.view(seller);
  assert.ok(t.payouts.release && t.payouts.refund);
  assert.deepEqual(p.spent,[],'nothing moves without a decision');
  await p.cosign(buyer,'release');await p.settle();
  assert.deepEqual(p.spent,[[seller,'release']]);
  for(const who of [buyer,seller,provider])assert.equal((await p.view(who)).settled.release,true);
  assert.ok(!p.calls.some(([,,op])=>op==='fund'||op==='cosign'),'automatic steps never pay or give money away');
});
test('a seller can give the money back at any time, and the buyer collects it by itself',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await E.say(p.api(buyer),buyer,await p.view(buyer),'return');
  assert.equal((await p.view(seller)).returnAsked,true);
  await p.cosign(seller,'refund');await p.settle();
  assert.deepEqual(p.spent,[[buyer,'refund']]);
  assert.equal((await p.view(seller)).settled.refund,true);
  const back=await screenOf(p,buyer);await back.until(/Money returned/);assert.doesNotMatch(back.host.textContent,/ cancelled/,'the buyer asked for it');
  assert.equal(p.order.status,'cancelled','a refunded order is over');
});
test('an order is over as soon as the seller gives the money back, also while the buyer is away',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await p.cosign(seller,'refund');await p.settle([seller,provider]);
  assert.deepEqual(p.ended,[[seller,'returned']]);assert.equal(p.order.status,'cancelled');assert.deepEqual(p.spent,[]);
  // The buyer still gets the money once they are back.
  await p.settle();assert.deepEqual(p.spent,[[buyer,'refund']]);
});
test('money that goes back ends the order for both, and money for the seller leaves it open until it is handed over',async()=>{
  for(const [direction,winner,status] of [['refund',buyer,'cancelled'],['release',seller,'accepted']]){
    const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
    await E.say(p.api(buyer),buyer,await p.view(buyer),'dispute');
    await p.cosign(provider,direction);await p.settle([seller]);
    assert.equal(p.order.status,status,direction);
    await p.settle();assert.deepEqual(p.spent,[[winner,direction]]);
    assert.equal(p.order.status,status);assert.equal(p.ended.some(([who])=>who===buyer),direction==='refund');assert.ok(!p.ended.some(([who])=>who===provider));
  }
  // A buyer who releases the money says so themself, and nothing else ends the order.
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();await p.cosign(buyer,'release');await p.settle();
  assert.deepEqual(p.spent,[[seller,'release']]);assert.deepEqual(p.ended,[]);
});
test('a refund the payment service refuses still leaves the buyer somebody to ask, and the refund date',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const own=await p.view(seller);await E.say(p.api(seller),seller,own,'cosign',{direction:'refund',swap:{...own.payouts.refund,by:seller}});
  const buys=await screenOf(p,buyer,{answers:{complete:()=>{throw Error('The second signature is not valid.');}}});
  await buys.until(/Ask Iris Escrow for help/);assert.ok(!buys.buttons().some(b=>/money back/.test(b)));buys.page.close();
  const tries=[],late={...await p.view(buyer)};late.d={...late.d,refund_at:1};
  await E.collect(async(method,args)=>{if(args.op==='complete'){tries.push(args.swap.by??'alone');if(args.swap.by)throw Error('not valid');}return true;},buyer,late,'refund','locked');
  assert.deepEqual(tries,[seller,'alone']);
});
test('the payer can take the money back alone only after the agreed date',async()=>{
  const past=Math.floor(Date.now()/1000)-60, p=threePeople({refund_at:soon()});
  await p.agree();await p.pay();
  let t=await p.view(buyer);
  assert.equal(E.refundDue(t,buyer),false);
  await assert.rejects(E.collect(p.api(buyer),buyer,t,'refund','locked'),/second signature/);
  assert.equal(E.refundDue({d:{...t.d,refund_at:past}},buyer),true);
  assert.equal(E.refundDue({d:{...t.d,refund_at:past}},seller),false);
  // A receipt dated before the refund date does not prove anything.
  await E.say(p.api(buyer),buyer,t,'settled',{direction:'refund'});
  assert.equal((await p.view(seller)).settled.refund,false);
  p.clock.at=p.deal.refund_at+1;
  p.log.pop();p.log.pop();
  await E.say(p.api(buyer),buyer,t,'settled',{direction:'refund'});
  assert.equal((await p.view(seller)).settled.refund,true);
});
test('trades nobody is looking at carry on, and one that cannot move does not hold up the rest',async()=>{
  const p=threePeople({refund_at:soon()});
  await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});
  for(const who of [buyer,seller,provider])await E.join(p.api(who),who,await p.view(who));
  const other='f'.repeat(64);let asked=0;
  const records=who=>async(method,args)=>{
    if(method!=='records')return p.api(who)(method,args);
    if(args.trade_id===other){asked++;throw Error('Open Wallet to continue.');}
    return p.log.filter(r=>r.from===who||r.to===who).map(r=>({mine:r.from===who,peer:r.from===who?r.to:r.from,created_at:r.created_at,step:r.step}));
  };
  const carry=Object.fromEntries([buyer,seller,provider].map(who=>[who,E.tender(records(who))]));
  for(const who of [buyer,seller,provider])assert.ok(await carry[who](who,[other,id])>0);
  assert.equal((await p.view(buyer)).approved.size,3);
  // Paying is a decision: it never happens in the background.
  await carry[buyer](buyer,[other,id]);
  assert.equal((await p.view(buyer)).token,undefined);
  assert.ok(!p.calls.some(([,method,op])=>method==='wallet'&&['fund','cosign'].includes(op)));
  assert.equal(asked,3,'a trade that failed rests before the next try');
});
test('an order cut off right after its invitation goes on by itself, and never asks its buyer to accept it',async()=>{
  const p=threePeople({refund_at:soon()});
  await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});
  const steps=who=>p.log.filter(r=>r.from===who||r.to===who).map(r=>({mine:r.from===who,peer:r.from===who?r.to:r.from,created_at:r.created_at,step:r.step}));
  assert.equal(E.list(steps(buyer),buyer)[0].joined,true);assert.equal(E.list(steps(seller),seller)[0].joined,false);
  await p.settle();
  assert.ok((await p.view(seller)).joins[buyer]);
  for(const who of [seller,provider])assert.equal((await p.view(who)).joins[who],undefined,'the others still decide themselves');
  const accept=async who=>E.join(p.api(who),who,await p.view(who));
  await accept(seller);await accept(provider);await p.settle();assert.equal((await p.view(buyer)).approved.size,3);
  const gone=threePeople({refund_at:soon()});gone.order.status='cancelled';
  await E.send(gone.api(buyer),buyer,id,gone.deal,{action:'invite',deal:gone.deal});await gone.settle();
  assert.equal((await gone.view(provider)).declined,buyer,'and a cancelled one is taken back instead');
});
test('cancelling an unpaid order also withdraws from the trade',async()=>{
  const p=threePeople({refund_at:soon()});
  await p.agree();p.order.status='cancelled';await p.settle();
  assert.equal((await p.view(provider)).declined,buyer);assert.deepEqual(p.spent,[]);
});

test('a payment that was cut off is found before anybody calls the trade off, whoever cancelled',async()=>{
  for(const by of ['buyer','seller']){
    const p=threePeople({refund_at:soon()});await p.agree();
    // The mint locked the money, and the buyer’s app closed before it could tell anyone.
    p.paid('locked');p.order.status='cancelled';
    if(by==='seller')await E.advance(p.api(seller),seller,await p.view(seller));
    else assert.equal(await E.advance(p.api(buyer),buyer,await p.view(buyer)),'funded');
    await p.settle();
    for(const who of [buyer,seller,provider]){const t=await p.view(who);assert.equal(t.token,'locked',by);assert.equal(t.declined,undefined,by);}
    // Nobody goes on with a cancelled order, so the buyer’s app asks for the money back once. Giving it back stays the seller’s choice.
    assert.equal(p.log.filter(r=>r.step.action==='return'&&r.to===seller).length,1,by);
    const t=await p.view(seller);assert.equal(t.returnAsked,true);assert.ok(t.payouts.refund);assert.deepEqual(p.spent,[]);
    await p.cosign(seller,'refund');await p.settle();assert.deepEqual(p.spent,[[buyer,'refund']]);
  }
  // Nothing was paid here: the wallet is told that it is over, and asked again while a payment may be on its way.
  const p=threePeople({refund_at:soon()});await p.agree();const asked=[];let waiting=true;
  const api=async(method,args)=>{if(args.op!=='recover_funding')return p.api(buyer)(method,args);asked.push(args.over);return {token:null,...(waiting?{waiting}:{})};};
  const seen={};assert.equal(await E.advance(api,buyer,await p.view(buyer),seen),undefined);
  waiting=false;assert.equal(await E.advance(api,buyer,await p.view(buyer),seen),undefined);assert.equal(await E.advance(api,buyer,await p.view(buyer),seen),undefined);
  p.order.status='cancelled';waiting=true;assert.equal(await E.advance(api,buyer,await p.view(buyer),seen),'decline');
  await E.advance(api,buyer,await p.view(buyer),seen);waiting=false;
  for(let i=0;i<3;i++)await E.advance(api,buyer,await p.view(buyer),seen);
  assert.deepEqual(asked,[undefined,undefined,true,true,true]);
});

test('money that arrives after an order was cancelled only goes back',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();p.paid('locked');p.order.status='cancelled';
  await E.advance(p.api(buyer),buyer,await p.view(buyer));await p.settle();
  for(const [owner,title] of [[buyer,/You asked for your money back/],[seller,/This order was cancelled.*Don’t hand anything over: give the money back/]]){
    const host=document.createElement('div'),api=p.api(owner);
    const page=E.mount(host,async(method,args={})=>method==='context'?{owner,names:{[provider]:'Iris',[buyer]:'Bea',[seller]:'Sam'},contacts:[],enabled:true,mints:[mint],allowFunding:true}
      :method==='records'?p.log.filter(r=>r.from===owner||r.to===owner).map(r=>({mine:r.from===owner,peer:r.from===owner?r.to:r.from,created_at:r.created_at,step:r.step}))
      :api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
    try{
      for(let i=0;i<20 && !title.test(host.textContent);i++)await settle();
      assert.match(host.textContent,title);
      const labels=[...host.querySelectorAll('button')].map(b=>b.textContent);
      assert.ok(!labels.some(label=>/release/i.test(label)),labels.join());assert.equal(labels.includes('Give the money back'),owner===seller);
    }finally{page.close();}
  }
});

test('nobody can be hurried into a trade where the payer could take the money back early',async()=>{
  for(const refund_at of [Math.floor(Date.now()/1000)+3600,Math.floor(Date.now()/1000)+400*86400]){
    const p=threePeople({refund_at});
    await assert.rejects(p.agree(),/too soon|too long/);
  }
  assert.throws(()=>E.validateDeal({...d,refund_at:-1}),/refund date/);
});
test('a provider can move the money only after someone asks for help',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await p.cosign(provider,'refund');await p.settle();
  assert.deepEqual(p.spent,[]);
  await E.say(p.api(seller),seller,await p.view(seller),'dispute');await p.settle();
  assert.deepEqual(p.spent,[[buyer,'refund']]);
});

test('both sides read who the provider decided for and why, and choose a rating themselves',async()=>{
  const {settle,window}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await E.say(p.api(seller),seller,await p.view(seller),'dispute');await p.settle();
  const reason='The photo shows a broken leg.',t=await p.view(provider),message_id=await E.hash([t.id,'refund',reason]);
  await E.say(p.api(provider),provider,t,'comment',{message_id,text:reason});await p.cosign(provider,'refund');await p.settle();
  await E.say(p.api(provider),provider,await p.view(provider),'comment',{message_id:E.uid(),text:'Thanks, both.'});
  for(const [owner,title] of [[buyer,/Iris decided for you/],[seller,/Iris decided for Bea/]]){
    const host=document.createElement('div'),api=p.api(owner);
    const page=E.mount(host,async(method,args={})=>method==='context'?{owner,names:{[provider]:'Iris',[buyer]:'Bea'},contacts:[],enabled:true,mints:[mint],allowFunding:true}
      :method==='records'?p.log.filter(r=>r.from===owner||r.to===owner).map(r=>({mine:r.from===owner,peer:r.from===owner?r.to:r.from,created_at:r.created_at,step:r.step}))
      :api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
    try{
      for(let i=0;i<20 && !title.test(host.textContent);i++)await settle();
      const now=host.querySelector('.esc-now');assert.match(now.textContent,title);assert.match(now.textContent,/broken leg/);assert.doesNotMatch(now.textContent,/Thanks, both/);
      const stars=now.querySelector('select'),publish=[...now.querySelectorAll('button')].find(b=>b.textContent==='Publish rating');
      assert.equal(stars.value,'');assert.equal(publish.disabled,true);
      stars.value='2';stars.dispatchEvent(new window.Event('change'));assert.equal(publish.disabled,false);
    }finally{page.close();}
  }
});

test('whoever answers a buying request reads that the other person pays',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  for(const [side,yes,no] of [['request',[/Bea pays, and the money is locked/,/Bea releases the money to you/,/You get, in sats/,/Their budget is 9 sats/,/provider and buyer working together/],/You pay/],['offer',[/You pay, and the money is locked/,/You release the money to Bea/,/You pay\s*9/,/provider and seller working together/],/You get\s*9/]]){
    const host=document.createElement('div');
    const page=E.mount(host,async(method,args={})=>method==='context'?{owner:seller,names:{[buyer]:'Bea'},contacts:[{id:provider,name:'Iris'}],enabled:true,mints:[mint],allowFunding:true}
      :method==='records'?[]:method==='discoverProviders'?[{id:provider,name:'Iris',advertised:true}]:method==='listing'?{...listing,author:buyer,side,price:'9',currency:'SATS'}:undefined,{listing_id:listing.id},{});
    try{
      for(let i=0;i<20 && !host.querySelector('.esc-person');i++)await settle();
      host.querySelector('.esc-person')?.click();await settle();
      for(const pattern of yes)assert.match(host.textContent,pattern);assert.doesNotMatch(host.textContent,no);
      // The two may have agreed on another price than the budget, so it can be changed.
      if(side==='request')assert.deepEqual([...host.querySelectorAll('input[type=number]')].map(i=>[i.value,i.disabled]),[['9',false]]);
    }finally{page.close();}
  }
});

test('a seller is told the provider matters to them too, before they accept',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});
  const host=document.createElement('div'),api=p.api(seller);
  const page=E.mount(host,async(method,args={})=>method==='context'?{owner:seller,names:{},contacts:[],enabled:true,mints:[mint],allowFunding:true}
    :method==='records'?p.log.filter(r=>r.to===seller).map(r=>({mine:false,peer:r.from,created_at:r.created_at,step:r.step})):api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
  try{
    for(let i=0;i<20 && !/wants to buy this/.test(host.textContent);i++)await settle();
    assert.match(host.textContent,/Accept only if you trust them too\. A provider and buyer working together could take the money\./);
  }finally{page.close();}
});

test('reopening a paid order shows it is paid once the check is done, with nothing left to send',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  assert.ok((await p.view(seller)).payouts.release,'the payout was already prepared');
  const host=document.createElement('div'),api=p.api(seller),before=p.log.length;
  const page=E.mount(host,async(method,args={})=>method==='context'?{owner:seller,names:{},contacts:[],enabled:true,mints:[mint],allowFunding:true}
    :method==='records'?p.log.filter(r=>r.from===seller||r.to===seller).map(r=>({mine:r.from===seller,peer:r.from===seller?r.to:r.from,created_at:r.created_at,step:r.step}))
    :api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
  try{
    for(let i=0;i<20 && !/Paid and locked/.test(host.textContent);i++)await settle();
    assert.match(host.textContent,/Paid and locked/);assert.doesNotMatch(host.textContent,/Checking the payment/);
    assert.equal(p.log.length,before);
    assert.match(host.textContent,/Hand over the order/);
    p.order.status='in-transit';page.refresh();for(let i=0;i<5;i++)await settle();
    assert.doesNotMatch(host.textContent,/Hand over the order/);assert.match(host.textContent,/releases the money after checking the order/);
  }finally{page.close();}
});

test('a payment nobody could check yet is never shown as locked to the seller',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const host=document.createElement('div'),api=p.api(seller);
  // The buyer says it is paid, and the mint cannot be reached.
  const page=E.mount(host,async(method,args={})=>{
    if(method==='context')return {owner:seller,names:{},contacts:[],enabled:true,mints:[mint],allowFunding:true};
    if(method==='records')return p.log.filter(r=>(r.from===seller||r.to===seller)&&r.step.action!=='payout').map(r=>({mine:r.from===seller,peer:r.from===seller?r.to:r.from,created_at:r.created_at,step:r.step}));
    if(method==='wallet'&&args.op==='check')throw Error('Could not reach the payment service. Check your connection and try again.');
    return api(method,args);
  },{trade_id:id,listing_id:listing.id},{inline:true});
  try{
    for(let i=0;i<20 && !/isn’t answering you/.test(host.textContent);i++)await settle();
    assert.match(host.textContent,/isn’t answering you right now\. The money stays locked there/);assert.match(host.textContent,/Checking the payment/);assert.match(host.textContent,/Don’t hand anything over yet/);assert.doesNotMatch(host.textContent,/go ahead|Hand over the order/);
    assert.equal([...host.querySelectorAll('.esc-progress li')].find(li=>li.textContent==='Money locked').className,'');
  }finally{page.close();}
});

test('an order started offline goes on as soon as the connection is back',async()=>{
  const {settle,window}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const host=document.createElement('div'),api=p.api(seller);let offline=true;
  const page=E.mount(host,async(method,args={})=>{
    if(method==='context')return {owner:seller,names:{},contacts:[],enabled:true,mints:[mint],allowFunding:true};
    if(method==='records')return p.log.filter(r=>(r.from===seller||r.to===seller)&&r.step.action!=='payout').map(r=>({mine:r.from===seller,peer:r.from===seller?r.to:r.from,created_at:r.created_at,step:r.step}));
    if(offline&&method==='wallet'&&args.op==='check')throw Error('The wallet could not load: network error.');
    return api(method,args);
  },{trade_id:id,listing_id:listing.id},{inline:true});
  try{
    const problem=()=>host.querySelector('.esc-error')?.textContent??'';
    for(let i=0;i<20 && !problem();i++)await settle();
    assert.match(problem(),/isn’t answering you right now.*tries again by itself/);assert.doesNotMatch(host.textContent,/network error|unlock/);
    offline=false;window.dispatchEvent(new window.Event('online'));
    for(let i=0;i<20 && !/Paid and locked/.test(host.textContent);i++)await settle();
    assert.match(host.textContent,/Paid and locked/);assert.equal(problem(),'');
  }finally{page.close();}
});

test('releasing the money is the main step only once the order has arrived',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const host=document.createElement('div'),api=p.api(buyer);
  const page=E.mount(host,async(method,args={})=>method==='context'?{owner:buyer,names:{[seller]:'Sam Seller'},contacts:[],enabled:true,mints:[mint],allowFunding:true}
    :method==='records'?p.log.filter(r=>r.from===buyer||r.to===buyer).map(r=>({mine:r.from===buyer,peer:r.from===buyer?r.to:r.from,created_at:r.created_at,step:r.step}))
    :api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
  const release=()=>[...host.querySelectorAll('button')].find(b=>/^I got it/.test(b.textContent)), main=()=>!release().className.includes('secondary');
  try{
    for(let i=0;i<20 && !release();i++)await settle();
    assert.match(host.textContent,/Now it’s Sam Seller’s turn/);assert.equal(main(),false,'nothing has arrived yet');
    for(const [status,text] of [['in-transit',/on the way/],['delivered',/Your order is marked delivered/]]){
      p.order.status=status;page.refresh();for(let i=0;i<8;i++)await settle();
      assert.match(host.textContent,text);assert.equal(main(),status==='delivered','the drop-off code comes first on the way');
    }
  }finally{page.close();}
});

test('asking for help or the money back always says what is wrong',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  for(const [label,action] of [[/^Ask .* for help/,'dispute'],[/for my money back$/,'return']]){
    const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
    const host=document.createElement('div'),api=p.api(buyer),sent=()=>p.log.filter(r=>r.from===buyer&&['dispute','return','comment'].includes(r.step.action));
    const page=E.mount(host,async(method,args={})=>method==='context'?{owner:buyer,names:{},contacts:[],enabled:true,mints:[mint],allowFunding:true}
      :method==='records'?p.log.filter(r=>r.from===buyer||r.to===buyer).map(r=>({mine:r.from===buyer,peer:r.from===buyer?r.to:r.from,created_at:r.created_at,step:r.step}))
      :api(method,args),{trade_id:id,listing_id:listing.id},{inline:true});
    const press=async()=>{[...host.querySelectorAll('button')].find(b=>label.test(b.textContent)).click();for(let i=0;i<20;i++)await settle();};
    try{
      for(let i=0;i<20 && !/Something wrong/.test(host.textContent);i++)await settle();
      const ask=()=>[...host.querySelectorAll('button')].find(b=>label.test(b.textContent));
      assert.equal(ask().disabled,true,'there is nothing to send yet');
      const what=[...host.querySelectorAll('label')].find(l=>/What’s wrong/.test(l.textContent)).querySelector('textarea');
      what.value='One leg is broken.';what.oninput();assert.equal(ask().disabled,false);await press();
      assert.deepEqual([...new Set(sent().map(r=>r.step.action))],[action,'comment']);
      assert.equal(sent().at(-1).step.text,'One leg is broken.');
      assert.match(host.textContent,/One leg is broken\./);
      // The reason travels with the request, so nobody can decide before it arrives, and it is read once.
      p.log.splice(0,p.log.length,...p.log.filter(r=>r.step.action!=='comment'));
      assert.deepEqual((await p.view(provider)).messages.map(m=>m.text),['One leg is broken.']);
      await E.say(p.api(buyer),buyer,await p.view(buyer),'comment',{message_id:sent().at(-1).step.message_id,text:'One leg is broken.'});
      assert.equal((await p.view(provider)).messages.length,1);
    }finally{page.close();}
  }
});

test('what somebody began to write is there again when the page opens anew, until it is sent',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  let kept=null;const answers={words:({trade_id})=>{assert.equal(trade_id,id);return kept;},keepWords:({trade_id,...words})=>{assert.equal(trade_id,id);kept=words;return true;}};
  const what=host=>[...host.querySelectorAll('label')].find(l=>/What’s wrong/.test(l.textContent)).querySelector('textarea');
  const first=await screenOf(p,buyer,{answers});await first.until(/Something wrong/);assert.equal(first.host.querySelector('details[open] textarea'),null);
  what(first.host).value='One leg is';what(first.host).oninput();first.page.close();assert.deepEqual(kept,{wrong:'One leg is',comment:''});
  const again=await screenOf(p,buyer,{answers});await again.until(/Something wrong/);
  assert.equal(what(again.host).value,'One leg is');assert.equal(what(again.host).closest('details').open,true,'it is not hidden');
  what(again.host).value='One leg is broken.';what(again.host).oninput();await again.press(/^Ask .* for help/);
  assert.equal(p.log.filter(r=>r.step.action==='comment').at(-1).step.text,'One leg is broken.');assert.deepEqual(kept,{wrong:'',comment:''});
});

test('words written for the shared chat go along to a private message, and are not left for everyone',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const asked=[];let offline=true;
  const seen=await screenOf(p,buyer,{answers:{contact:args=>{if(offline)throw Error('Could not open this conversation.');asked.push(args);return true;}}});await seen.until(/Shared chat/);
  const input=()=>[...seen.host.querySelectorAll('label')].find(l=>/^Message/.test(l.textContent)).querySelector('textarea');
  input().value='Is the seller telling the truth?';input().oninput();
  await seen.press(/^Message only Iris Escrow$/);assert.equal(input().value,'Is the seller telling the truth?','nothing is lost when it could not open');
  offline=false;await seen.press(/^Message only Iris Escrow$/);
  assert.deepEqual(asked,[{peer:provider,trade_id:id,text:'Is the seller telling the truth?'}]);assert.equal(input().value,'');
  await seen.press(/^Message only Iris Escrow$/);assert.deepEqual(asked.at(-1),{peer:provider,trade_id:id});
});

test('a provider sees who has not said anything before deciding',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await E.say(p.api(buyer),buyer,await p.view(buyer),'dispute',{message_id:'c'.repeat(64),text:'It never came.'});await p.settle();
  const judge=await screenOf(p,provider);await judge.until(/Sam Seller hasn’t said anything yet\. Ask before you decide\./);assert.match(judge.host.textContent,/It never came\./);judge.page.close();
  await E.say(p.api(seller),seller,await p.view(seller),'comment',{message_id:'d'.repeat(64),text:'It left on Monday.'});
  const both=await screenOf(p,provider);await both.until(/It left on Monday/);assert.doesNotMatch(both.host.textContent,/said anything yet/);
});

test('nobody is said to look into a problem before they have written something',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await E.say(p.api(buyer),buyer,await p.view(buyer),'dispute',{message_id:'c'.repeat(64),text:'It never came.'});await p.settle();
  const seen=await screenOf(p,buyer);await seen.until(/Iris Escrow has been asked for help/);assert.doesNotMatch(seen.host.textContent,/looking into this/);seen.page.close();
  await E.say(p.api(provider),provider,await p.view(provider),'comment',{message_id:'d'.repeat(64),text:'Can you show me the parcel?'});
  const later=await screenOf(p,buyer);await later.until(/Iris Escrow is looking into this/);
});

test('photos go into the shared chat once each, together with the request for help',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const link=n=>'nhash1'+'q'.repeat(60)+n+'/photo-'+n+'.jpg', uploads=[], opened=[];let offline=true;
  const answers=me=>({sendPhoto:({file,number,trade_id})=>{assert.equal(trade_id,id);if(offline&&number===2)throw Error('refused');uploads.push(file.name);return link(number);},
    openPhoto:({nhash})=>{opened.push([me,nhash]);return 'blob:'+nhash;}});
  const seen=await screenOf(p,buyer,{answers:answers('buyer')});await seen.until(/Something wrong/);
  const host=seen.host, find=(text,all=host)=>[...all.querySelectorAll('button')].find(b=>text.test(b.textContent));
  const what=[...host.querySelectorAll('label')].find(l=>/What’s wrong/.test(l.textContent)).querySelector('textarea');
  what.value='One leg is broken.';what.oninput();
  const input=host.querySelector('.esc-photos input[type=file]');
  Object.defineProperty(input,'files',{value:['a.jpg','b.jpg'].map(name=>new File(['x'],name,{type:'image/jpeg'}))});input.onchange();
  assert.equal(host.querySelectorAll('.esc-photo img').length,2);
  find(/^Ask .* for help/).click();await seen.until(/Could not send photo 2/);
  assert.equal(p.log.some(r=>r.step.action==='dispute'),false,'nobody is called before the photos are there');
  offline=false;find(/^Ask .* for help/).click();
  for(let i=0;i<40&&!p.log.some(r=>r.step.action==='comment');i++)await settle();
  assert.deepEqual(uploads,['a.jpg','b.jpg'],'no photo is uploaded twice');
  assert.equal(p.log.filter(r=>r.step.action==='comment').at(-1).step.text,'One leg is broken.\n'+link(1)+'\n'+link(2));
  const helper=await screenOf(p,provider,{answers:answers('provider')});await helper.until(/One leg is broken\./);
  assert.doesNotMatch(helper.host.textContent,/nhash1/);
  assert.deepEqual(opened.filter(([me])=>me==='provider'),[],'a picture waits for somebody who has not joined the chat');
  find(/Show photo/,helper.host).click();for(let i=0;i<5;i++)await settle();
  assert.equal(helper.host.querySelector('.esc-log .esc-photo img').src,'blob:'+link(1).split('/')[0]);
});

test('a provider’s own price is shown before choosing them, and they are told that it is paid separately',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div'),page=E.mount(host,async method=>{
    if(method==='context')return {owner:buyer,names:{[seller]:'Sam Seller'},contacts:[],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'};
    if(method==='listing')return listing;
    if(method==='discoverProviders')return [{id:provider,name:'Nina',advertised:true,asks:{price:'5',currency:'EUR'}},{id:'8'.repeat(64),name:'Olga',advertised:true,asks:{price:'0',currency:'EUR'}},{id:'7'.repeat(64),name:'Pete',advertised:true,asks:{price:'',currency:'EUR'}}];
  },{listing_id:listing.id,order:{quantity:1,note:'',choose:true}});
  try{
    for(let i=0;i<10;i++)await settle();
    const people=[...host.querySelectorAll('.esc-person')];
    assert.deepEqual(people.map(b=>b.textContent).sort(),['NinaOffers escrow · €5.00','OlgaOffers escrow · Free','PeteOffers escrow']);
    people.find(b=>/Nina/.test(b.textContent)).click();
    assert.match(host.textContent,/Their price€5\.00/);assert.match(host.textContent,/isn’t part of this payment\. Agree in messages who pays it/);
  }finally{page.close();}
  const p=threePeople({refund_at:soon()}),answers={price:()=>({price:'5',currency:'EUR'})};
  await p.agree();await p.pay();
  await (await screenOf(p,provider,{answers})).until(/Your price, €5\.00, isn’t part of this money\. Ask Bea Buyer and Sam Seller for it in the shared chat\./);
  const seen=await screenOf(p,buyer,{answers});await seen.until(/Paid and locked/);assert.doesNotMatch(seen.host.textContent,/isn’t part of this money/);
});

test('choosing another provider opens the list, with the seller named',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div');let looked=0;
  const page=E.mount(host,async method=>{
    if(method==='context')return {owner:buyer,names:{[seller]:'Sam Seller'},contacts:[],enabled:true,mints:[mint],allowFunding:true,defaultProvider:{profile:'9'.repeat(64),name:'Iris Escrow',notice:'Run by AI.'}};
    if(method==='listing')return listing;
    if(method==='discoverProviders'){looked++;return [{id:provider,name:'Nina',advertised:true},{id:'8'.repeat(64),name:'iris escrow ',advertised:true}];}
  },{listing_id:listing.id,order:{quantity:1,note:'',choose:true}});
  try{
    for(let i=0;i<10;i++)await settle();
    assert.equal(looked,1);assert.match(host.textContent,/release the money to Sam Seller/);
    const people=[...host.querySelectorAll('.esc-person')].map(b=>b.textContent);
    assert.equal(people.length,3);
    // Only people who share a name show their key too.
    assert.deepEqual(people.sort(),['Iris EscrowSuggested · 9999999999…999999','NinaOffers escrow','iris escrow Offers escrow · 8888888888…888888']);
    [...host.querySelectorAll('.esc-person')].find(b=>/Nina/.test(b.textContent)).click();
    assert.match(host.querySelector('.esc-chosen').textContent,/Nina/);
  }finally{page.close();}
});

test('a protected payment goes to the best open mint, and practice money never pays for something real',async()=>{
  const {PAYMENT_MINTS,TEST_MINT}=await import('../src/wallet/mints.ts'),mints=[...PAYMENT_MINTS,TEST_MINT],real={...listing,currency:'EUR'},practice={...listing,currency:'TESTSAT'};
  assert.deepEqual(E.mintsFor({mints},real),PAYMENT_MINTS);
  assert.deepEqual(E.mintsFor({mints},practice),[TEST_MINT]);
  assert.deepEqual(E.mintsFor({mints,closed:[PAYMENT_MINTS[0]]},real),PAYMENT_MINTS.slice(1));
  assert.deepEqual(E.mintsFor({mints,closed:PAYMENT_MINTS},real),[],'nothing real is locked with practice money');
  // Every listed mint makes a valid deal, also one that lives under a path.
  for(const url of PAYMENT_MINTS)assert.equal(E.validateDeal(E.dealFromListing({...listing,currency:'SATS'},buyer,provider,url,32)).mint,url);
});

/** The payment screen of one person, with their own steps marked as another device's when `elsewhere`. */
const opened=new Set();
test.afterEach(()=>{for(const page of opened)page.close();opened.clear();});
async function screenOf(p,who,{elsewhere=false,answers={}}={}){
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div'),api=p.api(who),calls=[];
  const page=E.mount(host,async(method,args={})=>{
    calls.push([method,args.op]);
    if(answers[args.op??method])return answers[args.op??method](args);
    if(method==='context')return {owner:who,names:{[buyer]:'Bea Buyer',[seller]:'Sam Seller',[provider]:'Iris Escrow'},contacts:[],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'};
    if(method==='records')return p.log.filter(r=>r.from===who||r.to===who).map(r=>({mine:r.from===who,...(elsewhere&&r.from===who?{elsewhere:true}:{}),peer:r.from===who?r.to:r.from,created_at:r.created_at,step:r.step}));
    return api(method,args);
  },{trade_id:id,listing_id:listing.id},{inline:true});
  opened.add(page);
  const until=async text=>{const end=Date.now()+2000;while(!text.test(host.textContent)&&Date.now()<end)await settle();assert.match(host.textContent,text);};
  const buttons=()=>[...host.querySelectorAll('button')].map(b=>b.textContent);
  const press=async label=>{const find=()=>[...host.querySelectorAll('button')].find(b=>label.test(b.textContent));const end=Date.now()+2000;while(!find()&&Date.now()<end)await settle();const b=find();assert.ok(b,`no button ${label} among ${buttons()}`);b.click();for(let i=0;i<10;i++)await settle();};
  return {host,page,until,buttons,press,calls,settle};
}

test('another device of the same person says where to continue, and never pays, collects or claims that nothing is paid',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();
  const other={key:()=>({key:key(8)})};
  // Ordered and not paid yet, as far as this device can know.
  let view=await screenOf(p,buyer,{elsewhere:true,answers:other});
  await view.until(/You started this on another device/);
  assert.match(view.host.textContent,/on the device you ordered with to pay, or to see where the money is/);
  assert.doesNotMatch(view.host.textContent,/No money has moved/);assert.ok(!view.buttons().some(b=>/Pay|Accept|Cancel/.test(b)));view.page.close();
  await p.pay();const before=p.log.length;
  view=await screenOf(p,buyer,{elsewhere:true,answers:other});await view.until(/Paid and locked/);
  assert.match(view.host.textContent,/on the device you ordered with to release the money/);assert.match(view.host.textContent,/50 sats/);
  assert.ok(!view.buttons().some(b=>/release|I got it/i.test(b)));
  assert.ok(view.buttons().some(b=>/Ask Iris Escrow for help/.test(b)),'help needs no key');view.page.close();
  // The same wallet, for example wallet.iris.to in another browser, can release it here.
  view=await screenOf(p,buyer,{elsewhere:true});await view.until(/I got it, release the money/);view.page.close();
  view=await screenOf(p,seller,{elsewhere:true,answers:other});await view.until(/Paid and locked/);
  assert.match(view.host.textContent,/on the device you accepted with to collect it when Bea Buyer releases it/);view.page.close();
  assert.equal(p.log.length,before,'nothing happens by itself on another device');
  assert.ok(!view.calls.some(([,op])=>['preview_fund','fund','prepare','complete','cosign'].includes(op)));
});

test('everyone reads who really turned an order down, not whose app tidied up after it',async()=>{
  for(const [by,joined,texts] of [
    [seller,false,{[buyer]:/^Sam Seller declined this/,[seller]:/^You declined this/,[provider]:/^Cancelled/}],
    [seller,true,{[buyer]:/^Sam Seller cancelled/,[seller]:/^You cancelled/,[provider]:/^Cancelled/}],
    [buyer,true,{[buyer]:/^You cancelled/,[seller]:/^Bea Buyer cancelled/,[provider]:/^Cancelled/}],
  ]){
    const p=threePeople({refund_at:soon()});
    if(joined)await p.agree();else{await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});await E.join(p.api(buyer),buyer,await p.view(buyer));}
    p.order.status='cancelled';p.order.cancelled_by=by;p.order.declined=by===seller&&!joined;
    // The buyer's app then tells the provider that no payment is coming.
    let view=await screenOf(p,buyer);await view.until(/No money was locked/);
    for(let i=0;i<30 && !(await p.view(provider)).declined;i++)await view.settle();
    view.page.close();
    assert.equal((await p.view(provider)).declined,buyer);
    for(const [who,text] of Object.entries(texts)){
      // Before everybody has agreed nobody can have paid; after that only the buyer's app knows.
      view=await screenOf(p,who);await view.until(joined?/No (?:locked money has arrived|money was locked)/:/No money was locked/);
      assert.match(view.host.querySelector('.esc-now, .esc-panel, section')?.textContent??view.host.textContent,text,who.slice(0,4)+' after '+by.slice(0,4));
      assert.ok(!view.buttons().some(b=>/Accept|Pay/.test(b)));view.page.close();
    }
    // Another device of the buyer does not know whether they had paid.
    view=await screenOf(p,buyer,{elsewhere:true,answers:{key:()=>({key:key(8)})}});await view.until(/device you used for this order shows whether/);
    assert.doesNotMatch(view.host.textContent,/No money was locked/);view.page.close();
  }
});

test('an order accepted on another device cannot be accepted again with a second key',async()=>{
  const p=threePeople({refund_at:soon()});await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});
  p.order.status='accepted';p.order.elsewhere=true;
  const view=await screenOf(p,seller);await view.until(/You started this on another device/);
  assert.match(view.host.textContent,/Don’t hand anything over before that/);assert.ok(!view.buttons().some(b=>/Accept/.test(b)));view.page.close();
  await assert.rejects(E.join(p.api(seller),seller,await p.view(seller)),/another device/);
});

test('whoever asked for something agrees twice before paying more than their budget',async()=>{
  const wanted={...listing,id:buyer+':camera',author:buyer,side:'request',price:'40',currency:'SATS'};
  for(const [price,warned] of [['40',true],['60',false]]){
    const asked={...wanted,price},p=threePeople(),deal=E.dealFromListing(asked,seller,provider,mint,50,{refund_at:soon()});
    await E.send(p.api(seller),seller,id,deal,{action:'invite',deal});
    const view=await screenOf(p,buyer,{answers:{listing:()=>asked}});await view.until(/Sam Seller wants to trade/);
    assert.equal(/That’s more than your budget of 40 sats/.test(view.host.textContent),warned);
    await view.press(/^Accept trade$/);assert.equal(/Pay 50 sats though your budget is 40 sats\?/.test(view.host.textContent),warned);
    const joined=()=>p.log.some(r=>r.from===buyer&&r.step.action==='join');assert.equal(joined(),!warned);
    if(warned){await view.press(/^Accept anyway$/);assert.ok(joined());}
    view.page.close();
  }
  // Nobody who set a budget in euros knows what 50 sats are.
  const asked={...wanted,price:'5',currency:'EUR',sats_estimate:25},p=threePeople(),deal=E.dealFromListing(asked,seller,provider,mint,50,{refund_at:soon()});
  await E.send(p.api(seller),seller,id,deal,{action:'invite',deal});
  const view=await screenOf(p,buyer,{answers:{listing:()=>asked}});await view.until(/That’s about €10\.00, more than your budget of €5\.00/);
  await view.press(/^Accept trade$/);assert.match(view.host.textContent,/Pay 50 sats, about €10\.00, though your budget is €5\.00\?/);view.page.close();
  // Without a rate today nobody can compare them, which is no reason to lock money without a word.
  const blind={...asked,sats_estimate:undefined},q=threePeople(),same=E.dealFromListing(blind,seller,provider,mint,50,{refund_at:soon()});let rate=blind;
  await E.send(q.api(seller),seller,id,same,{action:'invite',deal:same});
  const unsure=await screenOf(q,buyer,{answers:{listing:()=>rate}});await unsure.until(/Your budget is €5\.00\. Today’s exchange rate isn’t available, so check what 50 sats is worth before you accept\./);
  await unsure.press(/^Accept trade$/);assert.match(unsure.host.textContent,/Pay 50 sats with a budget of €5\.00\?/);assert(!q.log.some(r=>r.from===buyer&&r.step.action==='join'));
  await unsure.press(/^Accept anyway$/);assert(q.log.some(r=>r.from===buyer&&r.step.action==='join'));unsure.page.close();
});
test('whoever offers something for a budget in euros sees what their sats are worth',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');const host=document.createElement('div');
  const page=E.mount(host,async(method)=>method==='context'?{owner:seller,names:{[buyer]:'Bea'},contacts:[{id:provider,name:'Iris'}],enabled:true,mints:[mint],allowFunding:true}
    :method==='records'?[]:method==='discoverProviders'?[{id:provider,name:'Iris',advertised:true}]:method==='listing'?{...listing,author:buyer,side:'request',price:'5',currency:'EUR',sats_estimate:25}:undefined,{listing_id:listing.id},{});
  try{
    for(let i=0;i<20 && !host.querySelector('.esc-person');i++)await settle();
    host.querySelector('.esc-person')?.click();await settle();
    assert.match(host.textContent,/About €5\.00 at today’s rate/);
    const sats=host.querySelector('input[type=number]');sats.value='35';sats.dispatchEvent(new window.Event('input'));assert.match(host.textContent,/About €7\.00 at today’s rate/);
  }finally{page.close();}
});

test('a buyer who asked for the money back can get help without writing the reason again',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const view=await screenOf(p,buyer);await view.until(/Something wrong/);
  const write=text=>{const what=view.host.querySelector('.esc-panel textarea, details textarea');what.value=text;what.oninput();};
  write('One leg is broken.');await view.press(/for my money back$/);await view.until(/You asked for your money back/);
  await view.until(/You wrote: “One leg is broken\.”/);
  const help=[...view.host.querySelectorAll('button')].find(b=>/^Ask Iris Escrow for help/.test(b.textContent));assert.equal(help.disabled,false);
  await view.press(/^Ask Iris Escrow for help/);
  const read=await p.view(provider);assert.equal(read.disputed,true);assert.deepEqual(read.messages.map(m=>m.text),['One leg is broken.'],'read once');
  view.page.close();
});

test('a seller sees what the money is worth against their price before accepting, and while it is locked',async()=>{
  const priced=(price,currency,sats_estimate)=>({listing:()=>({...listing,price,currency,...(sats_estimate?{sats_estimate}:{})})});
  const offered=async answers=>{const p=threePeople({refund_at:soon()});await E.send(p.api(buyer),buyer,id,p.deal,{action:'invite',deal:p.deal});const view=await screenOf(p,seller,{answers});await view.until(/wants to buy this/);return {p,...view};};
  // 50 sats for something that costs 20 000 today.
  let v=await offered(priced('20','EUR',20000));
  assert.match(v.host.textContent,/They lock 50 sats \(about €0\.05\)/);assert.match(v.host.textContent,/That’s less than your price: €0\.05 instead of €20\.00/);
  await v.press(/^Accept order$/);assert.equal(v.p.order.status,'requested','one tap is not enough');
  assert.match(v.host.textContent,/Accept 50 sats, about €0\.05, for something you priced at €20\.00\?/);
  await v.press(/^Accept anyway$/);assert.equal(v.p.order.status,'accepted');v.page.close();
  v=await offered(priced('20','EUR'));assert.match(v.host.textContent,/Today’s exchange rate isn’t available/);await v.press(/^Accept order$/);assert.equal(v.p.order.status,'requested');v.page.close();
  // The listing changed after the order, so the seller holds the money against today's price.
  const later=extra=>({listing:()=>({...listing,event_id:'e'.repeat(64),...extra})});
  v=await offered(later({price:'60',currency:'SATS',status:'sold'}));assert.match(v.host.textContent,/That’s less than your price now: 50 sats instead of 60 sats/);
  await v.press(/^Accept order$/);await v.press(/^Accept anyway$/);assert.equal(v.p.order.status,'accepted');v.page.close();
  v=await offered(later({price:'40',currency:'SATS'}));assert.doesNotMatch(v.host.textContent,/your price/);await v.press(/^Accept order$/);assert.equal(v.p.order.status,'accepted');v.page.close();
  for(const answers of [later({}),{listing:()=>{throw Error('Open the listing while connected.');}}]){
    v=await offered(answers);assert.match(v.host.textContent,/Accept only if 50 sats is what you agreed/);
    await v.press(/^Accept order$/);assert.equal(v.p.order.status,'requested','one tap is not enough');await v.press(/^Accept anyway$/);assert.equal(v.p.order.status,'accepted');v.page.close();
  }
  v=await offered(priced('60','SATS'));assert.match(v.host.textContent,/That’s less than your price: 50 sats instead of 60 sats/);v.page.close();
  // A fair amount, also after the rate moved a little, is accepted with one tap.
  v=await offered(priced('20','EUR',53));assert.doesNotMatch(v.host.textContent,/less than/);await v.press(/^Accept order$/);assert.equal(v.p.order.status,'accepted');v.page.close();
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  v=await screenOf(p,seller,{answers:priced('20','EUR',20000)});await v.until(/go ahead/);assert.match(v.host.textContent,/Locked for you50 sats \(about €0\.05\)/);v.page.close();
});

test('the seller reads why the buyer wants the money back next to the question',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  await E.say(p.api(buyer),buyer,await p.view(buyer),'return');
  await E.say(p.api(buyer),buyer,await p.view(buyer),'comment',{message_id:'c'.repeat(64),text:'It arrived broken.'});
  let v=await screenOf(p,seller);await v.until(/asks for the money back/);
  assert.match(v.host.querySelector('.esc-now').textContent,/“It arrived broken\.”/);v.page.close();
  await E.say(p.api(buyer),buyer,await p.view(buyer),'comment',{message_id:'d'.repeat(64),text:'See the crack.\nnhash1'+'q'.repeat(60)+'/photo.jpg'});
  v=await screenOf(p,seller);await v.until(/See the crack/);
  assert.match(v.host.querySelector('.esc-now').textContent,/“See the crack\.” · 1 photo in the shared chat/);assert.doesNotMatch(v.host.querySelector('.esc-now').textContent,/nhash1/);v.page.close();
  p.order.status='delivered';
  v=await screenOf(p,buyer);await v.until(/You asked for your money back/);assert.doesNotMatch(v.host.querySelector('.esc-now').textContent,/marked delivered/);v.page.close();
});

test('a price that changed while choosing a provider is named before anything is sent',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div'),provider='e'.repeat(64),sent=[];let now={...listing,event_id:'1'.repeat(64),price:'50',currency:'SATS'};
  const page=E.mount(host,async(method,args)=>{
    if(method==='context')return {owner:buyer,names:{[seller]:'Sam Seller',[provider]:'Erin'},contacts:[{id:provider,name:'Erin'}],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'};
    if(method==='listing')return now;
    if(method==='createOrder'||method==='send'){sent.push([method,args]);return {};}
    return [];
  },{listing_id:listing.id,order:{quantity:1,note:'',provider}});
  for(let i=0;i<10;i++)await settle();
  now={...now,event_id:'2'.repeat(64),price:'75'};
  host.querySelector('form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));for(let i=0;i<20;i++)await settle();
  assert.match(host.querySelector('.esc-changed').textContent,/Sam Seller changed the price from 50 sats to 75 sats\. Check it before you send\./);assert.equal(host.querySelector('.esc-error'),null);
  assert.match(host.textContent,/You pay75 sats/);assert.deepEqual(sent,[]);page.close();
});

test('a profile address typed with a capital letter still finds the provider',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div'),provider='e'.repeat(64),asked=[];
  const page=E.mount(host,async(method,args)=>{
    if(method==='context')return {owner:buyer,names:{[seller]:'Sam Seller',[provider]:'Erin'},contacts:[],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'};
    if(method==='listing')return listing;
    if(method==='profileKey'){asked.push(args.value);if(args.value!=='npub1example')throw Error('Enter a profile address.');return provider;}
    return [];
  },{listing_id:listing.id,order:{quantity:1,note:'',choose:true}});
  for(let i=0;i<10;i++)await settle();
  const search=host.querySelector('input[type=search]');assert.equal(search.autocapitalize,'none');
  search.value='Npub1example';search.oninput();
  [...host.querySelectorAll('button')].find(b=>b.textContent==='Use this profile address').click();for(let i=0;i<20;i++)await settle();
  assert.deepEqual(asked,['npub1example']);assert.match(host.querySelector('.esc-chosen').textContent,/Erin/);page.close();
});

test('a price in another currency is not for the buyer to change',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  for(const sats_estimate of [23400,undefined]){
    const host=document.createElement('div');
    const page=E.mount(host,async method=>method==='context'?{owner:buyer,names:{[seller]:'Sam Seller'},contacts:[],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'}
      :method==='listing'?{...listing,price:'20',currency:'EUR',sats_estimate}:[],{listing_id:listing.id,order:{quantity:2,note:''}});
    for(let i=0;i<10;i++)await settle();
    if(sats_estimate){assert.match(host.textContent,/You pay46,800 sats/);assert.match(host.textContent,/€40\.00 at today’s rate/);assert.equal(host.querySelectorAll('input[type=number]').length,0);}
    else{assert.match(host.textContent,/Agree with Sam Seller how many sats €40\.00 is/);assert.equal(host.querySelectorAll('input[type=number]').length,1);}
    page.close();
  }
});

test('a protected order locks the delivery too, once, and only when the seller brings it',()=>{
  const goods={price:'20',currency:'EUR',sats_estimate:23400,delivery:{price:'5',sats_estimate:5850}},brought={quantity:2,fulfillment:'merchant-delivery'};
  assert.deepEqual(E.orderCost(goods,brought),{inSats:false,delivery:'5',price:45,sats:52650});
  assert.equal(E.orderCost(goods,{quantity:2,fulfillment:'pickup'}).sats,46800);assert.equal(E.orderCost(goods).sats,23400);
  assert.equal(E.orderCost({...goods,delivery:{price:'0',sats_estimate:null}},brought).sats,46800,'free delivery adds nothing');
  assert.equal(E.orderCost({...goods,delivery:{price:'5',sats_estimate:null}},brought).sats,null,'half a price is no price');
  assert.equal(E.orderCost({price:'9',currency:'TESTSAT',delivery:{price:'5'}},brought).sats,23);
  assert.deepEqual([E.orderCost({price:'',currency:'EUR',delivery:{price:'5',sats_estimate:5850}},brought)].map(({price,sats})=>[price,sats]),[[0,null]]);
});

test('a payment is locked where the buyer already has the money, else at the best service that answers',()=>{
  const context={mints:['https://one.example','https://two.example','https://three.example','https://testnut.cashu.space']},sats={currency:'SATS'};
  assert.equal(E.mintFor(context,sats,100),'https://one.example');
  assert.equal(E.mintFor({...context,closed:['https://one.example']},sats,100),'https://two.example');
  assert.equal(E.mintFor({...context,held:{'https://three.example':103}},sats,100),'https://three.example');
  assert.equal(E.mintFor({...context,held:{'https://three.example':101}},sats,100),'https://one.example','the fee needs room too');
  assert.equal(E.mintFor({...context,closed:['https://three.example'],held:{'https://three.example':999}},sats,100),'https://one.example');
  assert.equal(E.mintFor({...context,held:{'https://testnut.cashu.space':999}},sats,100),'https://one.example','test money pays for nothing real');
  assert.equal(E.mintFor({mints:context.mints,closed:context.mints.slice(0,3)},sats,100),undefined);
  const small='https://mint.macadamia.cash',few={mints:[small,'https://last.example']};
  assert.equal(E.mintFor(few,sats,100000),small);assert.equal(E.mintFor(few,sats),small);
  assert.equal(E.mintFor(few,sats,200000),'https://last.example','too much to add there at once');
  assert.equal(E.mintFor({...few,held:{[small]:300000}},sats,200000),small,'money already there has no limit');
  assert.equal(E.mintFor({mints:[small]},sats,200000),undefined);
});

test('a payment service that refuses is asked less and less, and people read what that means for them',async t=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  let asked=0;const refuse=()=>{asked++;throw Error('HTTP request failed: 429');};
  t.mock.timers.enable({apis:['setInterval','Date'],now:Date.now()});
  const v=await screenOf(p,seller,{answers:{check:refuse}});await v.until(/isn’t answering you right now/);
  assert.match(v.host.textContent,/The money stays locked there, and this tries again by itself/);assert.doesNotMatch(v.host.textContent,/429/);
  const first=asked;for(let i=0;i<40;i++){t.mock.timers.tick(15000);for(let j=0;j<4;j++)await v.settle();}
  assert.ok(asked-first>=3&&asked-first<=7,`${asked-first} more tries in ten minutes`);
  asked=0;await v.press(/^Try again$/);assert.ok(asked>=1,'a person can always ask at once');v.page.close();
});

test('a press that failed says to try again, and the message goes away once the connection is back',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();
  let down=true;const v=await screenOf(p,buyer,{answers:{preview_fund:()=>({fee:0,max_total:50}),fund:()=>{if(down)throw Error('Failed to fetch');return {token:'locked'};}}});
  await v.until(/The money is locked, not sent/);
  const problem=()=>v.host.querySelector('.esc-error')?.textContent??'';
  await v.until(/You release this money/);await v.press(/^Pay 50/);
  assert.match(problem(),/isn’t answering you right now\. Try again in a moment\. You only pay once\./);assert.doesNotMatch(problem(),/by itself|fetch/);
  down=false;window.dispatchEvent(new window.Event('online'));for(let i=0;i<20 && problem();i++)await v.settle();
  assert.equal(problem(),'');v.page.close();
});

test('ordering something without a price, and with nobody else to turn to, says what to do instead',async()=>{
  const {settle}=await import('./support/dom.mjs');await import('../../shared/escrow/screen.js');
  const host=document.createElement('div'),order={quantity:1,listing:{...listing,price:'',currency:'EUR'},provider:'',choose:true};
  const page=E.mount(host,async method=>method==='context'?{owner:buyer,names:{[seller]:'Sam Seller'},contacts:[],enabled:true,mints:[mint],allowFunding:true,locale:'en-GB'}
    :method==='listing'?order.listing:method==='records'?[]:method==='discoverProviders'?[]:null,{listing_id:listing.id,order},{inline:true});
  try{
    for(let i=0;i<30 && !/Nobody else offers/.test(host.textContent);i++)await settle();
    assert.match(host.textContent,/This has no fixed price\. Agree on one with Sam Seller in messages first, then enter it here\./);
    assert.match(host.textContent,/Nobody else offers escrow right now\. Paste the profile address of somebody you both trust, or go back and choose to pay Sam Seller directly\./);
  }finally{page.close();}
});

test('a provider writes the reason first, and both sides are told what locking means',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();
  let view=await screenOf(p,buyer);await view.until(/The money is locked, not sent/);
  assert.match(view.host.textContent,/If you two disagree, Iris Escrow decides/);view.page.close();
  await p.pay();await E.say(p.api(seller),seller,await p.view(seller),'dispute');await p.settle();
  view=await screenOf(p,provider);await view.until(/Write|reason/i);
  const box=[...view.host.querySelectorAll('textarea')].find(node=>node.placeholder==='Write it here first');assert.ok(box);
  const choices=()=>[...view.host.querySelectorAll('button')].filter(b=>/^(Refund|Pay|Release|Give)/.test(b.textContent));
  assert.ok(choices().length>=2,view.buttons().join());assert.ok(choices().every(b=>b.disabled),'no decision without a reason');
  box.value='The photo shows a broken leg.';box.dispatchEvent(new window.Event('input'));assert.ok(choices().every(b=>!b.disabled));
  box.value='  ';box.dispatchEvent(new window.Event('input'));assert.ok(choices().every(b=>b.disabled));
  view.page.close();
});

test('before anything is sent, either person can call off a paid order, and the money goes back only when the seller agrees',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const steps=(who,action)=>p.log.filter(r=>r.from===who&&r.step.action===action);
  const buys=await screenOf(p,buyer);await buys.until(/Now it’s Sam Seller’s turn/);
  await buys.press(/^Cancel$/);assert.match(buys.host.textContent,/Ask Sam Seller to cancel\? If they agree, you get [^ ]+ sats back\. If they don’t, Iris Escrow can decide\./);
  assert.equal(steps(buyer,'return').length,0,'nothing is asked before the question is answered');
  await buys.press(/^Ask to cancel$/);await buys.until(/You asked for your money back/);
  assert.ok(steps(buyer,'return').length);assert.equal(steps(buyer,'comment').at(-1).step.text,'I’d like to cancel this.');assert.ok(!buys.buttons().includes('Cancel'));
  const sells=await screenOf(p,seller);await sells.until(/Bea Buyer asks for the money back/);
  assert.match(sells.host.textContent,/Bea Buyer: “I’d like to cancel this\.”/);assert.ok(!sells.buttons().some(b=>/^Cancel/.test(b)));
  assert.ok(sells.buttons().includes('Give the money back'));assert.equal(steps(seller,'cosign').length,0,'asking alone moves nothing');
});

test('a seller who can’t deliver cancels and returns the locked money in one step, until the order is on its way',async()=>{
  const p=threePeople({refund_at:soon()});await p.agree();await p.pay();
  const sells=await screenOf(p,seller);await sells.until(/Cancel and return the money/);
  await sells.press(/^Cancel and return the money$/);assert.match(sells.host.textContent,/send [^ ]+ sats back to Bea Buyer\? You can’t undo this/);
  await sells.press(/^Cancel and return$/);assert.deepEqual(p.log.filter(r=>r.from===seller&&r.step.action==='cosign').map(r=>r.step.direction).filter((d,i,all)=>all.indexOf(d)===i),['refund']);
  await p.settle();assert.deepEqual(p.spent,[[buyer,'refund']]);assert.equal(p.order.status,'cancelled');
  const back=await screenOf(p,buyer);await back.until(/Sam Seller cancelled/);assert.match(back.host.textContent,/ sats are in your wallet\./);
  const gave=await screenOf(p,seller);await gave.until(/Money returned/);assert.doesNotMatch(gave.host.textContent,/ cancelled/);
  const sent=threePeople({refund_at:soon()});await sent.agree();await sent.pay();sent.order.status='in-transit';
  const late=await screenOf(sent,seller);await late.until(/Something wrong/);assert.ok(!late.buttons().some(b=>/^Cancel/.test(b)));assert.ok(late.buttons().includes('Give the money back'),'still possible under “Something wrong?”');
  // What the seller wrote next to the button goes along, and the buyer reads it where the money is.
  const field=[...late.host.querySelectorAll('textarea')].find(node=>node.placeholder==='Write it here first');field.value='The car broke down.';field.dispatchEvent(new window.Event('input'));
  await late.press(/^Give the money back$/);await late.press(/^Give it back$/);
  assert.deepEqual(sent.log.filter(r=>r.from===seller&&['comment','cosign'].includes(r.step.action)).map(r=>r.step.text??r.step.direction).filter((d,i,all)=>all.indexOf(d)===i),['The car broke down.','refund']);
  await sent.settle();const told=await screenOf(sent,buyer);await told.until(/Sam Seller cancelled/);assert.match(told.host.textContent,/Sam Seller: “The car broke down\.”/);
});
