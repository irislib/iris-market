import test from 'node:test';
import assert from 'node:assert/strict';
import {afterTakingBack,askedLess,askedMore,directMoney,leastRefund,missingMoney,paysOther,takenBack,sentTwice,toldTakenBack} from '../src/order-money.ts';

test('a refund may be smaller by a payment fee, with the same limits as on the phones',()=>{
  for(const [amount,least] of [[1,1],[10,1],[13,1],[24,12],[1000,980],[1000000,999800]])assert.equal(leastRefund(amount),least,String(amount));
});
test('asking for more than the order comes to is noticed, with the same limits as on the phones',()=>{
  const rates={SATS:1,TESTSAT:1,EUR:2000},satsFor=line=>rates[line.currency]?Number(line.price)*line.quantity*rates[line.currency]:null;
  const more=(price,currency,asked,extra={})=>askedMore({items:[{price,currency,quantity:1}],...extra},asked,satsFor);
  assert.equal(more('6','SATS',60),6);assert.equal(more('6','TESTSAT',7),6);assert.equal(more('6','SATS',6),undefined);
  assert.equal(more('5','EUR',11000),undefined,'the rate may have moved');assert.equal(more('5','EUR',11001),10000);
  assert.equal(more('5','XYZ',11001),undefined,'unknown without a rate');
  assert.equal(more('6','SATS',10,{deliveryCost:{price:'4',currency:'SATS'}}),undefined);assert.equal(more('6','SATS',11,{deliveryCost:{price:'4',currency:'SATS'}}),10);
});
test('asking for less than the order comes to is noticed, with the same limits as on the phones',()=>{
  const rates={TESTSAT:1,EUR:2000},satsFor=line=>rates[line.currency]?Number(line.price)*line.quantity*rates[line.currency]:null;
  const less=(price,currency,asked)=>askedLess({items:[{price,currency,quantity:1}]},asked,satsFor);
  assert.equal(less('35','TESTSAT',20),35);assert.equal(less('35','TESTSAT',35),undefined);assert.equal(less('35','TESTSAT',NaN),undefined,'nothing typed yet');
  assert.equal(less('5','EUR',9000),undefined,'the rate may have moved');assert.equal(less('5','EUR',8999),10000);
  assert.equal(less('5','XYZ',1),undefined,'unknown without a rate');
});
test('only what the seller sends back is allowed to be smaller',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',order={id:'o',status:'cancelled',payment:{status:'received'}},seen=[];
  const about=(mine)=>({id:String(mine),text:code,mine,context:{order_id:'o'}});
  directMoney(order,true,[about(true),about(false)],(text,refund)=>{seen.push(refund);return false;});
  assert.deepEqual(seen,[true,false]);
});
test('after the seller has the money, another code sent about the order changes nothing',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',about=(id,money)=>({id,text:code,mine:true,money,context:{order_id:'o'}});
  const at=(status,messages)=>directMoney({id:'o',status:'delivered',payment:{status}},true,messages,()=>true);
  assert.deepEqual(at('received',[about('paid','gone'),about('extra')]),{money:'taken'});
  assert.equal(at('requested',[about('paid','gone'),about('extra')]).message.id,'extra','before that it waits to be collected');
  // Paid again after taking it back: the seller has the money, also once the order is cancelled.
  const again=status=>directMoney({id:'o',status,payment:{status:'received'}},true,[about('first','kept'),about('again')],()=>true);
  assert.deepEqual([again('accepted'),again('cancelled')],[{money:'taken'},{money:'taken'}]);
});
test('money that came back counts as what reached the wallet, and only for the person who has it',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',about=(mine,money,came)=>({id:'m',text:code,mine,money,came,context:{order_id:'o'}});
  const at=(status,buyer,message,payment='received')=>directMoney({id:'o',status,payment:{status:payment}},buyer,[message],()=>true);
  assert.deepEqual([at('cancelled',true,about(false,'kept','17')).money,at('cancelled',true,about(false,'kept','17')).came],['returned','17']);
  assert.equal(at('cancelled',true,about(false,'kept')).came,undefined,'an older mark says no amount');
  assert.deepEqual(at('cancelled',true,about(true,'kept','19'),'requested'),{money:'back',came:'19'});
  assert.deepEqual(at('accepted',true,about(true,'kept','19'),'requested'),{money:'back'},'the order can be paid again, in full');
  assert.equal(at('cancelled',false,about(true,'kept','9')).came,undefined);
});
test('a seller hears that the money for this order was collected for another one',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',sent=(id,money,mine=false)=>({id:'for-'+id,text:code,mine,money,context:{order_id:id}});
  const at=(messages,buyer=false)=>directMoney({id:'a',status:'accepted',payment:{status:'requested'}},buyer,messages,()=>true)?.money;
  assert.equal(at([sent('a','gone'),sent('b','kept')]),'other-order');
  assert.equal(at([sent('a','gone'),sent('b','gone')]),'gone','collected somewhere else, or taken back');
  assert.equal(at([sent('a','gone'),{...sent('b','kept'),text:code+'x'}]),'gone','that was other money');
  assert.equal(at([sent('a','gone'),{...sent('a','kept'),id:'again'}]),'taken','it was for this order after all');
});
test('the same coins written as another code are the same money',async()=>{
  const {getEncodedToken}=await import('@cashu/cashu-ts'),{coinsOf,sameMoney}=await import('../src/cashu-coins.ts');
  const coin=(secret,amount)=>({id:'009a1f293253e41e',amount,secret,C:'02'+'ab'.repeat(32)}),mint='https://testnut.cashu.space',write=proofs=>getEncodedToken({mint,unit:'sat',proofs});
  const [a,b,c]=[coin('aa'.repeat(32),16),coin('bb'.repeat(32),8),coin('cc'.repeat(32),8)],first=write([a,b]),turned=write([b,a]),older='cashuA'+Buffer.from(JSON.stringify({token:[{mint,proofs:[a,b]}],unit:'sat'})).toString('base64url');
  assert.equal(new Set([first,turned,older]).size,3);assert.match(older,/^cashuA/);
  for(const code of [first,older])assert.deepEqual(coinsOf(code),[a.secret,b.secret]);
  // A long secret, and proofs of where coins come from, change nothing.
  const locked={...coin(JSON.stringify(['P2PK',{nonce:'n'.repeat(300),data:'02',tags:[]}]),4),dleq:{e:'1'.repeat(64),s:'2'.repeat(64),r:'3'.repeat(64)}};assert.deepEqual(coinsOf(write([locked])),[locked.secret]);
  assert(sameMoney(first,turned)&&sameMoney(first,older)&&sameMoney(first,write([b,c])));assert(!sameMoney(write([a]),write([c])));
  for(const broken of ['cashuBabc','cashuA!!','cashuB'+'_'.repeat(4000)])assert.deepEqual(coinsOf(broken),[broken]);
  const sent=(id,money,text,mine=false)=>({id:'for-'+id,text,mine,money,context:{order_id:id}}),order=id=>({id,status:'accepted',payment:{status:'requested'}});
  assert.equal(directMoney(order('a'),false,[sent('a','gone',turned),sent('b','kept',first)],()=>true).money,'other-order');
  assert.deepEqual([...paysOther([sent('a',undefined,first,true),sent('b',undefined,turned,true)],[order('a'),order('b')])],['for-b']);
});
test('money that never reached the seller is asked for again, and then the buyer can pay',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',sent=(id,money,mine=true,text=code)=>({id,text,mine,money,context:{order_id:'o'}});
  const order=(missing,status='accepted')=>({id:'o',status,payment:{status:'requested',...(missing?{missing}:{})}}),at=(messages,missing,status)=>directMoney(order(missing,status),true,messages,()=>true).money;
  assert.deepEqual(missingMoney(order(['a']),[sent('a','gone',false),sent('b','gone',false),sent('c',undefined,false),sent('d','gone')]),['a','b']);
  assert.equal(at([sent('a','gone')]),'taken');
  assert.equal(at([sent('a','gone')],['a']),'again');
  assert.equal(at([sent('a')],['a']),'again','also before the buyer has noticed');
  assert.equal(at([sent('a',undefined,true,'Cashu payment')],['a']),'again','and on their other device');
  assert.equal(at([sent('a','gone'),sent('b')],['a']),'sent','paid again');
  assert.equal(at([sent('a','kept')],['a']),'back','they took it back themselves');
  for(const known of [undefined,'gone'])assert.equal(at([sent('a',known)],['a'],'cancelled'),'taken','nothing is left to take back');
  assert.equal(directMoney(order(['a']),false,[sent('a','gone',false)],()=>true).money,undefined,'the seller waits for the new payment');
  assert.equal(takenBack(order(['a']),[sent('a','gone'),sent('b','kept'),sent('c')]),2,'each time paying is a new payment');
});
test('a code that was sent for two orders pays one of them, and the other still has to be paid',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',sent=(id,money)=>({id:'for-'+id,text:code,mine:true,money,context:{order_id:id}});
  const order=(id,payment='requested',status='accepted')=>({id,status,payment:{status:payment}}),both=[sent('a'),sent('b')],other=(orders,messages=both)=>[...paysOther(messages,orders)];
  assert.deepEqual(other([order('a'),order('b')]),['for-b'],'the first one, until the seller says which');
  assert.deepEqual(other([order('a'),order('b','received')],[sent('a','gone'),sent('b','gone')]),['for-a']);
  assert.deepEqual(other([order('a','requested','cancelled'),order('b')]),['for-a'],'a cancelled order needs no money');
  assert.deepEqual(other([order('a'),order('b')],[sent('a','kept'),sent('b','kept')]),[],'taken back from both');
  assert.deepEqual(other([order('a')],[sent('a')]),[]);
  const chat={id:'chat',text:code,mine:true,money:'gone',given:true};
  assert.deepEqual(other([order('a')],[chat,sent('a','gone')]),['for-a'],'somebody else had it before');
  assert.deepEqual(other([order('a','received')],[chat,sent('a','gone')]),['chat'],'the seller says it came');
  assert.deepEqual(other([order('a')],[{...chat,given:false},sent('a')]),[],'the same seller, before the order');
});

test('money that went out twice is told from money that was taken back and sent again',()=>{
  const money=(id,createdAt,state,mine=true)=>({id,text:'cashuB'+Buffer.from(id.repeat(20)).toString('base64url'),mine,createdAt,money:state,context:{order_id:'o'}});
  const at=(status,due,buyer,back,...messages)=>{const {open,both}=sentTwice({id:'o',status,payment:{status:due}},buyer,messages,()=>true,back);return both?'both':open.map(message=>message.id).join();};
  for(const [status,buyer,back] of [['accepted',true,false],['cancelled',false,true]]){
    const see=(...messages)=>at(status,'requested',buyer,back,...messages);
    assert.equal(see(money('a',10)),'');assert.equal(see(money('a',10),money('b',12)),'b,a');
    // This device took it back before, or another one did.
    assert.equal(see(money('a',10,'kept'),money('b',12)),'');assert.equal(see(money('a',10,'gone'),money('b',900)),'','taken back elsewhere, and sent again');
    assert.equal(see(money('a',10,'gone'),money('b',12)),'b');
    assert.equal(see(money('a',10,'gone'),money('b',12,'gone')),'both');assert.equal(see(money('a',10,'gone'),money('b',900,'gone')),'');
    // The other person has both only when they are in this wallet.
    const got=(...messages)=>at(status,'received',!buyer,back,...messages.map(message=>({...message,mine:false})));
    assert.equal(got(money('a',10),money('b',900)),'b,a');assert.equal(got(money('a',10,'kept'),money('b',900)),'b');
    assert.equal(got(money('a',10,'kept'),money('b',900,'kept')),'both');assert.equal(got(money('a',10,'kept'),money('b',12,'gone')),'');
  }
  // The seller confirmed one, so the other one is too much, however late it came.
  assert.equal(at('accepted','received',true,false,money('a',10,'gone'),money('b',900)),'b');
  assert.equal(at('cancelled','requested',true,false,money('a',10),money('b',12)),'','a cancelled order asks for all of it back');
  // Whoever has the money back is done, also when more of it came.
  const back=directMoney({id:'o',status:'cancelled',payment:{status:'received'}},true,[money('a',10,'kept',false),money('b',12,undefined,false)],()=>true);
  assert.equal(back.money,'returned');
});

test('of two payments sent at once the older is collected and the newer taken back, so both can move at the same time',()=>{
  const money=(id,createdAt,state,mine=false)=>({id,text:'cashuB'+Buffer.from(id.repeat(20)).toString('base64url'),mine,createdAt,money:state,context:{order_id:'o'}});
  for(const [status,buyer] of [['accepted',false],['cancelled',true]]){
    const order={id:'o',status,payment:{status:buyer?'received':'requested'}},collects=(...messages)=>directMoney(order,buyer,messages,()=>true).message?.id;
    assert.equal(collects(money('a',10),money('b',12)),'a');assert.equal(collects(money('a',10),money('b',900)),'b','sent again long after');
    assert.equal(collects(money('a',10,'gone'),money('b',12)),'b');
    assert.equal(sentTwice(order,!buyer,[money('a',10,undefined,true),money('b',12,undefined,true)],()=>true,buyer).open[0].id,'b');
  }
});
test('whoever sent money says that they took it back, so nobody takes it for collected',()=>{
  const buyer='b',seller='s',raw=(id,mine,money)=>({id,text:'cashuB'+Buffer.from(id.repeat(20)).toString('base64url'),mine,money,createdAt:10,context:{order_id:'o'}});
  const at=(owner,tookBack,status,due,...messages)=>{
    const told=toldTakenBack([{buyer,seller,...(tookBack?{tookBack}:{})}],owner).get(owner===buyer?seller:buyer),seen=messages.map(message=>afterTakingBack(message,told)),order={id:'o',status,payment:{status:due}};
    return [directMoney(order,owner===buyer,seen,()=>true).money,sentTwice(order,owner===buyer,seen,()=>true,status==='cancelled').open.map(message=>message.id).join()];
  };
  const refunds=(owner,tookBack,...money)=>at(owner,tookBack,'cancelled','received',...money.map((state,index)=>raw('xy'[index],owner===seller,state)));
  // The seller's other device only finds the code used, and must not take the second one back as well.
  assert.deepEqual(refunds(seller,undefined,undefined,'gone'),['returned','x']);
  assert.deepEqual(refunds(seller,{seller:['y']},undefined,'gone'),['returning','']);assert.deepEqual(refunds(seller,{seller:['y']},undefined,undefined),['returning','']);
  // When both were taken back at the same moment, both devices and the buyer know that the money is still owed.
  for(const money of [['kept','gone'],['gone','kept']])assert.deepEqual(refunds(seller,{seller:['y','x']},...money),[undefined,'']);
  assert.deepEqual(refunds(buyer,{seller:['x','y']},'gone','gone'),[undefined,'']);assert.deepEqual(refunds(buyer,undefined,'gone','gone'),['returned-elsewhere','']);
  // Nobody can say it for the other person, and money in the wallet is in the wallet.
  assert.deepEqual(refunds(seller,{buyer:['x','y']},'gone','gone'),['returned','']);assert.equal(refunds(buyer,{seller:['x']},'kept')[0],'returned');
  // A payment that the buyer took back is not on its way to the seller, also on their other device.
  assert.equal(at(buyer,undefined,'accepted','requested',raw('x',true,'gone'))[0],'taken');assert.equal(at(buyer,{buyer:['x']},'accepted','requested',raw('x',true,'gone'))[0],'back');
  assert.equal(at(buyer,{buyer:['x']},'accepted','requested',{...raw('x',true),text:'Cashu payment'})[0],'back');assert.equal(at(buyer,undefined,'accepted','requested',{...raw('x',true),text:'Cashu payment'})[0],'elsewhere');
  assert.equal(at(seller,{buyer:['x']},'accepted','requested',raw('x',false))[0],'gone','the seller can ask for it again');assert.equal(at(seller,{buyer:['x']},'cancelled','requested',raw('x',false,'gone'))[0],undefined);
  assert.equal(toldTakenBack([{buyer,seller,tookBack:{buyer:['x']}}],'courier').size,0);
});
