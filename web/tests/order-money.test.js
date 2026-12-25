import test from 'node:test';
import assert from 'node:assert/strict';
import {directMoney,leastRefund} from '../src/order-money.ts';

test('a refund may be smaller by a payment fee, with the same limits as on the phones',()=>{
  for(const [amount,least] of [[1,1],[10,1],[13,1],[24,12],[1000,980],[1000000,999800]])assert.equal(leastRefund(amount),least,String(amount));
});
test('only what the seller sends back is allowed to be smaller',()=>{
  const code='cashuBo2FteBtodHRwczovL3Rlc3RudXQuY2FzaHUuc3BhY2VhdWNzYXRhdIA',order={id:'o',status:'cancelled',payment:{status:'received'}},seen=[];
  const about=(mine)=>({id:String(mine),text:code,mine,context:{order_id:'o'}});
  directMoney(order,true,[about(true),about(false)],(text,refund)=>{seen.push(refund);return false;});
  assert.deepEqual(seen,[true,false]);
});
