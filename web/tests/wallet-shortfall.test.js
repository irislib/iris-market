import test from 'node:test';
import assert from 'node:assert/strict';
import {missingSats,shortfallIn,shortfallMessage} from '../src/wallet/shortfall.ts';

test('the missing amount covers the fees of many small coins, as on the phones',()=>{
  assert.equal(missingSats(24,0,0,0),24);assert.equal(missingSats(24,20,3,0),4);
  assert.equal(missingSats(24,0,0,400),36);assert.equal(missingSats(24,28,12,400),10);
  assert(missingSats(20_000,0,0,100)<=20_010);
});

test('the message carries the amount',()=>{
  assert.equal(shortfallIn(shortfallMessage(36)),36);assert.equal(shortfallIn('The mint did not complete this request.'),0);assert.equal(shortfallIn(undefined),0);
});
