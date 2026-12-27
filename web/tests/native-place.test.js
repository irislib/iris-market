import test from 'node:test';
import assert from 'node:assert/strict';
import {mountNativePlace,cleanNativePlace} from '../src/native-place.ts';

test('private place bridge isolates draft data and clears native coordinates after address edits',()=>{
  const messages=[],values=[];let options,destroyed=0,opened=0;
  const win=new EventTarget();win.webkit={messageHandlers:{marketMap:{postMessage:v=>messages.push(v)}}};
  globalThis.window=win;globalThis.document={documentElement:{dataset:{}},getElementById:()=>({replaceWith(){}}),querySelectorAll:()=>[]};
  try {
    const api=mountNativePlace({createPicker:settings=>{options=settings;return{element:{},rename(){},showMap(){opened++;},searchAddress(){},setValue:v=>values.push(v),destroy(){destroyed++}}}});
    assert.deepEqual(messages,[{type:'ready',mode:'place',version:1}]);assert.equal(opened,1,'dedicated native place editor opens its map immediately');
    const place={label:'Door',address:'Meeting point',coordinates:[24,60]};api.setValue(place);assert.equal(values.length,1);
    api.setValue({...place,orderId:'private'});assert.equal(values.length,1);
    options.onDraftChange({label:'Door',address:''});assert.deepEqual(messages.at(-1),{type:'place',place:{label:'Door',address:''}});
    let fixes=0,errors=0;options.geolocation.getCurrentPosition(()=>fixes++,()=>errors++);
    const id=messages.at(-1).id;api.setLocation('stale',[24,60]);assert.equal(fixes,0);api.setLocation(id,[181,0]);assert.equal(errors,1);
    options.geolocation.getCurrentPosition(position=>{assert.equal(position.coords.latitude,60);fixes++},()=>errors++);
    api.setLocation(messages.at(-1).id,[24,60]);assert.equal(fixes,1);
    win.dispatchEvent(new Event('pagehide'));assert.equal(destroyed,1);api.setValue(place);assert.equal(values.length,1);
  }finally{delete globalThis.window;delete globalThis.document;}
});
test('the app says where an address probably is, before the address',()=>{
  const win=new EventTarget();win.webkit={messageHandlers:{marketMap:{postMessage(){}}}};let near;const asked=[];
  globalThis.window=win;globalThis.document={documentElement:{dataset:{}},getElementById:()=>({replaceWith(){}}),querySelectorAll:()=>[]};
  try{
    const api=mountNativePlace({createPicker:options=>{near=options.near;return{element:{},rename(){},showMap(){},searchAddress(){asked.push(near());},setValue(){},destroy(){}};}});
    api.setNear({point:[24.94,60.17],town:'Tampere'});api.setValue({label:'Pickup',address:'Mannerheimintie 5'});assert.deepEqual(asked,[[24.94,60.17]]);
    const area={type:'Polygon',coordinates:[[[24,60],[26,60],[26,62],[24,62],[24,60]]]};
    api.setNear({area,town:'Tampere'});assert.deepEqual(near(),[25,61]);
    api.setNear({town:'Tampere, Finland'});assert(Math.abs(near()[0]-23.76)<.1&&Math.abs(near()[1]-61.5)<.1);
    for(const nothing of [null,{},{point:[500,0]},{area:{type:'Point'}},{town:'Nosuchtown'}]){api.setNear(nothing);assert.equal(near(),undefined);}
  }finally{delete globalThis.window;delete globalThis.document;}
});
test('a place that is only near the address says so without troubling installed apps',()=>{
  const ios=[],android=[];let change;
  const mount=win=>{globalThis.window=win;globalThis.document={documentElement:{dataset:{}},getElementById:()=>({replaceWith(){}}),querySelectorAll:()=>[]};
    mountNativePlace({createPicker:settings=>{change=settings.onDraftChange;return{element:{},rename(){},showMap(){},searchAddress(){},setValue(){},destroy(){}}}});};
  const place={label:'Door',address:'Street 999',coordinates:[24,60]};
  try{
    const win=new EventTarget();win.webkit={messageHandlers:{marketMap:{postMessage:v=>ios.push(v)}}};mount(win);
    change(place,true);assert.deepEqual(ios.at(-1),{type:'place',place:{...place,approximate:true}},'no unknown field beside the place');
    change(place,false);assert.deepEqual(ios.at(-1),{type:'place',place});
    const older=new EventTarget();older.MarketMapBridge={placeReady(){},placeChanged:raw=>android.push(JSON.parse(raw))};mount(older);
    change(place,true);assert.deepEqual(android,[place],'no unknown field inside the place');
    const newer=new EventTarget(),heard=[];newer.MarketMapBridge={placeReady(){},placeApproximate:v=>heard.push(v),placeChanged:raw=>heard.push(JSON.parse(raw))};mount(newer);
    change(place,true);change(place,false);assert.deepEqual(heard,[true,place,false,place]);
  }finally{delete globalThis.window;delete globalThis.document;}
});
test('private point projections reject unrelated fields, oversized addresses and invalid coordinates',()=>{
  assert.throws(()=>cleanNativePlace({label:'x',address:'x',token:'secret'}));
  assert.throws(()=>cleanNativePlace({label:'x',address:'x'.repeat(501)}));
  assert.throws(()=>cleanNativePlace({label:'x',address:'x',coordinates:[0,NaN]}));
  assert.deepEqual(cleanNativePlace({label:'',address:''}),{label:'',address:''});
});
test('the page says what the place is for, and a place name alone is no reason to',()=>{
 for(const [first,names] of [[{label:'Destination',address:'Tapiolantie 13'},['Destination']],[{label:'Destination',address:''},['Destination']],[{label:'Helsinki',address:'Helsinki'},[]],[{label:'',address:''},[]]]){
  const win=new EventTarget();win.webkit={messageHandlers:{marketMap:{postMessage(){}}}};
  globalThis.window=win;globalThis.document={documentElement:{dataset:{}},getElementById:()=>null,querySelectorAll:()=>[]};const named=[];
  try{const api=mountNativePlace({createPicker:()=>({element:{},rename(label){named.push(label);},showMap(){},searchAddress(){},setValue(){},destroy(){}})});
  api.setValue(first);
  // What is chosen afterwards is the place itself.
  api.setValue({label:'Kalevankatu 40',address:'Kalevankatu 40, Helsinki'});assert.deepEqual(named,names);
  win.dispatchEvent(new Event('pagehide'));
  }finally{delete globalThis.window;delete globalThis.document;}
 }
});

test('opening native search with a manually typed place starts suggestions once',()=>{
 const win=new EventTarget();win.webkit={messageHandlers:{marketMap:{postMessage(){}}}};
 globalThis.window=win;globalThis.document={documentElement:{dataset:{}},getElementById:()=>({replaceWith(){}}),querySelectorAll:()=>[]};let searches=0;
 try{const api=mountNativePlace({createPicker:()=>({element:{},rename(){},showMap(){},searchAddress(){searches++;},setValue(){},destroy(){}})});
 api.setValue({label:'Helsinki',address:'Helsinki'});assert.equal(searches,1);
 api.setValue({label:'Tampere',address:'Tampere'});assert.equal(searches,1);
 win.dispatchEvent(new Event('pagehide'));
 }finally{delete globalThis.window;delete globalThis.document;}
});
