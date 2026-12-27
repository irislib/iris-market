import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {archiveQuestionKey, cancelQuestionKey, finishQuestionKey, nextStepKey, openOrFree, orderNextStep, goodsOut, paymentTitle, saleOver, courierGone, unsentNote,twiceNote} from '../src/order-next-step.ts';

const read=name=>JSON.parse(readFileSync(new URL('../../shared/order-next-step/'+name,import.meta.url),'utf8'));
const steps=read('steps.json'),vectors=read('vectors.json');
for(const {name,role,order,key,cancel,archive,finish,note,paymentTitle:title} of vectors)test(`next step for the ${role}: ${name}`,()=>{
  assert.equal(nextStepKey(order,role)??null,key);
  assert.equal(goodsOut(order,role)??saleOver(order,role)??courierGone(order,role,nextStepKey(order,role))??unsentNote(order,nextStepKey(order,role))??twiceNote(order,role,nextStepKey(order,role)),note);
  if(cancel)assert.equal(cancelQuestionKey(order,role),cancel);
  if(finish!==undefined)assert.equal(finishQuestionKey(order,role)??null,finish);
  if(archive)assert.equal(archiveQuestionKey({payment:{amount:'1'}},nextStepKey(order,role)),archive);
  if(title)assert.equal(paymentTitle(order,role),title);
});
test('every text is reachable, and names are filled in literally',()=>{
  assert.deepEqual(Object.keys(steps).filter(key=>!vectors.some(v=>v.key===key||v.cancel===key||v.archive===key||v.finish===key||v.note===key)),[]);
  const step=orderNextStep({status:'requested'},'buyer','$& Bea');
  assert.equal(step.title,'Waiting for $& Bea to accept');assert.equal(step.yours,false);
});
test('a delivery for a sale that is over says so before anything else',()=>{
  const step=orderNextStep({status:'in-transit',deliveryRequest:{},saleOver:true,payment:{status:'requested'}},'buyer','Mia');
  assert.equal(step.key,'pay');assert.match(step.detail,/^The sale this is for is over\. Tell Mia whether to bring it back\. /);assert(!step.apart);
});
test('whoever is left without the parcel, or with it, hears about it next to whatever else is said',()=>{
  const gone={status:'cancelled',left:true,deliveryRequest:{}},paid={payment:{status:'received'}};
  assert.deepEqual(orderNextStep({...gone,cancelledByOther:true},'buyer','Cora'),{key:'cancelled-other-out',yours:false,title:'Cora cancelled on the way',detail:'Cora has the parcel, so agree in messages how it comes back.',apart:true});
  const owed=orderNextStep({...gone,...paid,cancelledByOther:true},'buyer','Cora');
  assert.match(owed.title,/has your money/);assert.match(owed.detail,/send the money back here.*Cora has the parcel/);
  assert.equal(orderNextStep({...gone,deliveryRequest:{passengers:1}},'buyer','Dan').detail,'Nothing more happens here.');
});
test('an order without a price is told from a free one',()=>{
  const cost=(prices,delivery)=>openOrFree({items:prices.map(price=>({price})),deliveryCost:delivery===undefined?undefined:{price:delivery}});
  assert.equal(cost(['']),'open');assert.equal(cost(['5','ask me']),'open');assert.equal(cost(['1e3']),'open');assert.equal(cost(['5']),undefined);
  assert.equal(cost(['0','0.00']),'free');assert.equal(cost(['0'],'4'),undefined);assert.equal(cost(['0'],'0'),'free');assert.equal(cost([]),undefined);
});
