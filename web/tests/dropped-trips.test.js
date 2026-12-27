import test from 'node:test';
import assert from 'node:assert/strict';
import {droppedTrips} from '../src/dropped-trips.ts';

const trip=(seller,createdAt,change={})=>({buyer:'me',seller,createdAt,updatedAt:createdAt,status:'cancelled',cancelledBy:seller,deliveryRequest:{pickup:{label:'',address:'Station'},destination:{label:'',address:'Hotel'}},...change});
test('what was said for the last driver goes along to the next one, without the choice the form adds itself',()=>{
  const note=text=>droppedTrips([trip('finn',5,{note:text})],'me',10).note;
  assert.equal(note('Two suitcases'),'Two suitcases');assert.equal(note('A parcel. Ring twice'),'Ring twice');
  assert.equal(note('A parcel'),undefined);assert.equal(note('A parcel of books'),'A parcel of books');
});
test('whoever dropped the last trip is known, and the trip itself until somebody else is booked for it',()=>{
  const found=droppedTrips([trip('finn',5)],'me',10);
  assert.deepEqual(found.people,['finn']);assert.equal(found.trip.destination.address,'Hotel');
  const mine=droppedTrips([trip('finn',5,{cancelledBy:'me'})],'me',10);
  assert.deepEqual([mine.people,mine.trip.destination.address],[[],'Hotel'],'this person cancelled it, and may book again without typing it all');
  assert.deepEqual(droppedTrips([trip('finn',5)],'me',90000),{people:[],trip:undefined},'long ago');
  assert.deepEqual(droppedTrips([trip('finn',5),trip('cora',6,{status:'requested',cancelledBy:undefined})],'me',10),{people:['finn'],trip:undefined});
  assert.deepEqual(droppedTrips([trip('finn',5),trip('finn',6,{status:'delivered',cancelledBy:undefined})],'me',10),{people:[],trip:undefined},'they came the next time');
  assert.equal(droppedTrips([trip('finn',5,{sourceOrderId:'order'})],'me',10).trip,undefined,'a courier for an order is booked again on that order');
  assert.deepEqual(droppedTrips([trip('finn',5)],undefined,10).people,[]);
});
