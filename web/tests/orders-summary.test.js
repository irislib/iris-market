import test from 'node:test';
import assert from 'node:assert/strict';
import {filterOrders,linePrice,orderPrice,orderTotals,ordersCsv} from '../src/orders-view/summary.ts';

const me='a'.repeat(64),you='b'.repeat(64),now=Date.UTC(2026,10,16)/1000;
const order=(id,{status='delivered',days=1,price='20',currency='EUR',quantity=1,seller=me,title='Mittens'}={})=>({id:`${you}:${id}`,buyer:seller===me?you:me,seller,status,createdAt:now-days*86400,items:[{id:`${seller}:item`,title,price,currency,quantity,eventId:'c'.repeat(64)}]});

test('history filters by period and status',()=>{
  const orders=[order('1'),order('2',{status:'cancelled',days:40}),order('3',{status:'accepted',days:400})];
  assert.deepEqual(filterOrders(orders,{period:'30d',now}).map(o=>o.id.slice(65)),['1']);
  assert.deepEqual(filterOrders(orders,{status:'open',now}).map(o=>o.id.slice(65)),['3']);
  assert.deepEqual(filterOrders(orders,{period:'last-year',now}).map(o=>o.id.slice(65)),['3']);
  assert.equal(filterOrders(orders,{now}).length,3);
});

test('totals stay per currency and leave out cancelled and negotiable orders',()=>{
  const totals=orderTotals([order('1',{quantity:2}),order('2',{status:'cancelled'}),order('3',{price:'2000',currency:'SATS'}),order('4',{price:''})]);
  assert.deepEqual(totals,[{currency:'EUR',amount:40},{currency:'SATS',amount:2000}]);
});

test('CSV export is spreadsheet-safe and names the listing revision',()=>{
  const csv=ordersCsv([order('1',{title:'=HYPERLINK("x")',quantity:3}),order('2',{seller:you,title:'Pie, blueberry'})],me,key=>key===you?'Helmi':'');
  const lines=csv.trim().split('\r\n');
  assert.equal(lines.length,3);assert.match(lines[0],/^Date,Order,Type,Item/);
  assert.match(lines[1],/,Sale,"'=HYPERLINK\(""x""\)",3,20,EUR,60,delivered,Helmi,npub1/);
  assert.match(lines[2],/,Purchase,"Pie, blueberry",/);assert.ok(lines[1].endsWith(','+'c'.repeat(64)));
});

test('sums of decimal prices show no leftovers',()=>{
  const price=item=>`${item.price} ${item.currency}`,dime={price:'0.1',currency:'EUR',quantity:1},two={price:'0.02',currency:'EUR',quantity:3};
  assert.equal(linePrice(two,price),'0.06 EUR');
  assert.equal(orderPrice({items:[dime,{...dime,price:'0.2'}]},price),'0.3 EUR');
  assert.deepEqual(orderTotals([order('1',{price:'0.1'}),order('2',{price:'0.2'})]),[{currency:'EUR',amount:0.3}]);
  assert.match(ordersCsv([order('1',{price:'0.02',quantity:3})],me),/,3,0\.02,EUR,0\.06,/);
});

test('basket prices show line totals and one order total',()=>{
  const price=item=>`${item.price} ${item.currency}`;
  assert.equal(linePrice({price:'2000',currency:'SATS',quantity:2},price),'4000 SATS');
  assert.equal(linePrice({price:'',currency:'EUR',quantity:3},price),' EUR');
  assert.equal(orderPrice({items:[{price:'1500',currency:'SATS',quantity:1},{price:'2000',currency:'SATS',quantity:2}]},price),'5500 SATS');
  assert.equal(orderPrice({items:[{price:'3',currency:'EUR',quantity:2}]},price),'3 EUR × 2');
  const deliveryCost={price:'5',currency:'EUR'};
  assert.equal(orderPrice({items:[{price:'3',currency:'EUR',quantity:2}],deliveryCost},price),'11 EUR','delivery is part of what the order costs');
  assert.equal(orderPrice({items:[{price:'',currency:'EUR',quantity:1}],deliveryCost},price),price({price:'',currency:'EUR'}),'an open price stays open');
  assert.deepEqual(orderTotals([order('1',{quantity:2,...{}}),{...order('2'),deliveryCost}]).find(total=>total.currency==='EUR')?.amount,orderTotals([order('1',{quantity:2}),order('2')]).find(total=>total.currency==='EUR').amount+5);
  assert.match(ordersCsv([{...order('1'),deliveryCost}],'me'),/,Delivery,1,5,EUR,5,/);
  assert.equal(orderPrice({items:[{price:'3',currency:'EUR',quantity:1},{price:'100',currency:'SATS',quantity:1},{price:'2',currency:'EUR',quantity:2}]},price),'7 EUR + 100 SATS','each currency has its own sum');
  assert.equal(orderPrice({items:[{price:'3',currency:'EUR',quantity:1},{price:'',currency:'SATS',quantity:1}]},price),'3 EUR + 1 more','an open price can’t be added up');
});
