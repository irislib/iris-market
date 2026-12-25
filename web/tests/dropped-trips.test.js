import test from 'node:test';
import assert from 'node:assert/strict';
import {droppedTrips} from '../src/dropped-trips.ts';

const trip=(seller,createdAt,change={})=>({buyer:'me',seller,createdAt,updatedAt:createdAt,status:'cancelled',cancelledBy:seller,deliveryRequest:{pickup:{label:'',address:'Station'},destination:{label:'',address:'Hotel'}},...change});
test('whoever dropped the last trip is known, and the trip itself until somebody else is booked for it',()=>{
  const found=droppedTrips([trip('finn',5)],'me',10);
  assert.deepEqual(found.people,['finn']);assert.equal(found.trip.destination.address,'Hotel');
  assert.deepEqual(droppedTrips([trip('finn',5,{cancelledBy:'me'})],'me',10),{people:[],trip:undefined},'this person cancelled it');
  assert.deepEqual(droppedTrips([trip('finn',5)],'me',90000),{people:[],trip:undefined},'long ago');
  assert.deepEqual(droppedTrips([trip('finn',5),trip('cora',6,{status:'requested',cancelledBy:undefined})],'me',10),{people:['finn'],trip:undefined});
  assert.deepEqual(droppedTrips([trip('finn',5),trip('finn',6,{status:'delivered',cancelledBy:undefined})],'me',10),{people:[],trip:undefined},'they came the next time');
  assert.equal(droppedTrips([trip('finn',5,{sourceOrderId:'order'})],'me',10).trip,undefined,'a courier for an order is booked again on that order');
  assert.deepEqual(droppedTrips([trip('finn',5)],undefined,10).people,[]);
});
