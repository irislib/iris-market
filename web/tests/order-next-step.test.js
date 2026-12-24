import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nextStepKey, orderNextStep} from '../src/order-next-step.ts';

const read=name=>JSON.parse(readFileSync(new URL('../../shared/order-next-step/'+name,import.meta.url),'utf8'));
const steps=read('steps.json'),vectors=read('vectors.json');
for(const {name,role,order,key} of vectors)test(`next step for the ${role}: ${name}`,()=>assert.equal(nextStepKey(order,role)??null,key));
test('every text is reachable, and names are filled in literally',()=>{
  assert.deepEqual(Object.keys(steps).filter(key=>!vectors.some(v=>v.key===key)),[]);
  const step=orderNextStep({status:'requested'},'buyer','$& Bea');
  assert.equal(step.title,'Waiting for $& Bea to accept');assert.equal(step.yours,false);
});
