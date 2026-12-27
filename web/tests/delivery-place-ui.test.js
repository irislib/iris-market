import test from 'node:test';
import assert from 'node:assert/strict';
import {window,settle} from './support/dom.mjs';
import {flushSync} from 'svelte';
import {createDeliveryPlaceInput} from '../src/delivery-place-ui.ts';
// Assertions follow clicks and input events directly, so apply Svelte's updates synchronously.
const nativeClick=window.HTMLElement.prototype.click;
window.HTMLElement.prototype.click=function(){nativeClick.call(this);flushSync();};
const fire=(node,name)=>{node.dispatchEvent(new window.Event(name,{bubbles:true}));flushSync();};
document.documentElement.dataset.appearance='light';
const all=node=>[node,...node.querySelectorAll('*')];
// The innermost element whose accessible label or whole text matches.
const find=(ui,label)=>all(ui.element).filter(n=>n.getAttribute('aria-label')===label||n.textContent===label).at(-1);
const tick=async t=>{t.mock.timers.tick(280);await Promise.resolve();await Promise.resolve();flushSync();};
test('private point requires address, never auto-locates, and typing drops previous coordinates',async()=>{
 let gps=0,maps=0;const ui=createDeliveryPlaceInput({label:'Destination',value:{label:'Home',address:'Old address',coordinates:[24,60]},geolocation:{getCurrentPosition(){gps++;}},createMap:async()=>{maps++;},searchPlaces:async()=>[]});
 assert.equal(gps,0);assert.equal(maps,0);assert.deepEqual(ui.read().coordinates,[24,60]);
 const input=find(ui,'Destination address or meeting point');input.value='New address';fire(input,'input');assert.equal(ui.read().coordinates,undefined);
 input.value='';fire(input,'input');assert.throws(()=>ui.read(),/Enter the destination/);
 find(ui,'Use my location for destination').click();assert.equal(gps,1);ui.destroy();
});
test('a flat number keeps the chosen point, a different address does not',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const ui=createDeliveryPlaceInput({label:'Delivery',searchPlaces:async()=>[{name:'Helsinginkatu 12',context:'Helsinki',lat:60.18,lng:24.95}],geolocation:{getCurrentPosition(success){success({coords:{longitude:25,latitude:61}});}}});
 const input=find(ui,'Delivery address or meeting point'),type=value=>{input.value=value;fire(input,'input');};
 type('Helsingin');await tick(t);find(ui,'Helsinginkatu 12 · Helsinki').click();
 type('Helsinginkatu 12, Helsinki, A 5');assert.deepEqual(ui.read(),{label:'Helsinginkatu 12',address:'Helsinginkatu 12, Helsinki, A 5',coordinates:[24.95,60.18]});
 type('Mannerheimintie 1');assert.equal(ui.read().coordinates,undefined);
 type('');find(ui,'Use my location for delivery').click();type('My street 3 B');assert.deepEqual(ui.read().coordinates,[25,61]);
 type('');assert.throws(()=>ui.read());type('Elsewhere');assert.equal(ui.read().coordinates,undefined);
 // Whoever shared where they are first can add the whole address, letter by letter.
 type('');find(ui,'Use my location for delivery').click();for(const text of ['M','Mannerheimintie 1','Mannerheimintie 1, Helsinki'])type(text);
 assert.deepEqual(ui.read(),{label:'Delivery',address:'Mannerheimintie 1, Helsinki',coordinates:[25,61]});assert.match(ui.element.querySelector('[role=status]').textContent,/stays where you put it\. Clear it if this address is somewhere else/);
 find(ui,'Clear map point').click();assert.equal(ui.read().coordinates,undefined);ui.destroy();
});
test('Enter chooses a suggestion, and never sends the form around the address',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let found=[];const ui=createDeliveryPlaceInput({label:'Delivery',searchPlaces:async()=>found});document.body.append(ui.element);t.after(()=>{ui.destroy();ui.element.remove();});
 const input=find(ui,'Delivery address or meeting point'),type=async value=>{input.focus();input.value=value;fire(input,'input');await tick(t);};
 const enter=()=>{const event=new window.Event('keydown',{bubbles:true,cancelable:true});event.key='Enter';input.dispatchEvent(event);flushSync();return event.defaultPrevented;};
 await type('Tapiolantie 1');assert.equal(enter(),true,'also without a suggestion');assert.equal(ui.read().address,'Tapiolantie 1');
 found=[{name:'Helsinginkatu 12',context:'Helsinki',lat:60.18,lng:24.95}];await type('Helsingin');assert.equal(enter(),true);assert.deepEqual(ui.read().coordinates,[24.95,60.18]);
 found=[...found,{name:'Helsingintie 4',context:'Espoo',lat:60.2,lng:24.6}];await type('Helsing');assert.equal(enter(),true);
 assert.equal(ui.read().coordinates,undefined,'it does not guess which one');assert.equal(document.activeElement?.textContent,'Helsinginkatu 12 · Helsinki');
});
const house=(name,town='Helsinki',extra={})=>({name,displayName:'Address',type:'house',class:'building',contextParts:[town],lat:60.18,lng:24.95,...extra});
test('one matching house is taken as typed, and a longer number is another address',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let found=[house('Helsinginkatu 1')],hint;const ui=createDeliveryPlaceInput({label:'Destination',near:()=>[24.9,60.1],createMap:async()=>({resize(){},setDark:async()=>{},destroy:async()=>{}}),searchPlaces:async(_query,given)=>{hint=given;return found;}});
 const input=find(ui,'Destination address or meeting point'),type=async value=>{input.value=value;fire(input,'input');await tick(t);};
 await type('Helsinginkatu 1 A 5');assert.equal(input.value,'Helsinginkatu 1 A 5','the field stays as typed');assert.deepEqual(ui.read(),{label:'Helsinginkatu 1',address:'Helsinginkatu 1 A 5, Helsinki',coordinates:[24.95,60.18]},'whoever reads it needs the town');
 assert.deepEqual(hint.near,[24.9,60.1]);assert.match(ui.element.textContent,/Found on the map/);
 await type('Helsinginkatu 1');found=[];await type('Helsinginkatu 12');assert.equal(ui.read().coordinates,undefined);
 found=[house('Kalevankatu 40'),house('Kalevankatu 40','Kerava')];await type('Kalevankatu 40 B 2');assert.equal(ui.read().coordinates,undefined);
 find(ui,'Kalevankatu 40 · Helsinki').click();assert.equal(ui.read().address,'Kalevankatu 40 B 2, Helsinki');assert.deepEqual(ui.read().coordinates,[24.95,60.18]);
 found=[{...house('Aleksanterinkatu'),type:'street',displayName:'Street',approximate:true}];await type('Aleksanterinkatu 1');assert.equal(ui.read().coordinates,undefined);
 find(ui,'Aleksanterinkatu · Helsinki').click();for(let i=0;i<9;i++)await Promise.resolve();flushSync();assert.equal(ui.read().address,'Aleksanterinkatu 1, Helsinki');assert.match(ui.element.textContent,/Move the pin/);
 // A suggested street keeps the flat number too.
 found=[house('Kalevankatu 40B','Helsinki',{suggested:true}),house('Kalevankatu 40B','Kerava',{suggested:true})];await type('Kalevan 40 B 12');
 find(ui,'Kalevankatu 40B · Helsinki').click();assert.equal(ui.read().address,'Kalevankatu 40B 12, Helsinki');assert.deepEqual(ui.read().coordinates,[24.95,60.18]);ui.destroy();
});
test('a home address at checkout is looked up only when asked',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let searches=0;const ui=createDeliveryPlaceInput({label:'Delivery',title:'Delivery address',plain:true,searchPlaces:async()=>{searches++;return [house('Helsinginkatu 12')];}});
 const input=find(ui,'Delivery address or meeting point'),button=find(ui,'Find on the map, to follow the delivery');assert.equal(button.hidden,true);
 input.value='Helsinginkatu 12 A 5';fire(input,'input');await tick(t);assert.equal(searches,0);assert.equal(button.hidden,false);
 button.click();await tick(t);assert.equal(searches,1);assert.equal(ui.read().coordinates,undefined,'the same street is in other towns too');
 find(ui,'Helsinginkatu 12 · Helsinki').click();assert.deepEqual(ui.read().coordinates,[24.95,60.18]);assert.equal(ui.read().address,'Helsinginkatu 12 A 5, Helsinki');assert.equal(button.hidden,true);ui.destroy();
});
test('a search that failed is tried again by itself',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let searches=0,away=true;const ui=createDeliveryPlaceInput({label:'Delivery',title:'Delivery address',plain:true,searchPlaces:async()=>{searches++;if(away)throw Error('Offline');return [house('Helsinginkatu 12')];}});
 const input=find(ui,'Delivery address or meeting point');input.value='Helsinginkatu 12';fire(input,'input');
 find(ui,'Find on the map, to follow the delivery').click();await tick(t);const failed='Place search unavailable. You can enter the address yourself.';assert(find(ui,failed));
 away=false;t.mock.timers.tick(3000);await tick(t);assert.equal(searches,2);assert(find(ui,'Helsinginkatu 12 · Helsinki'));assert(!find(ui,failed));assert(!find(ui,'Try again'));
 // Whoever doesn't want to wait, or came back after it gave up, presses once.
 away=true;input.value='Helsinginkatu 13';fire(input,'input');find(ui,'Find on the map, to follow the delivery').click();await tick(t);
 for(const wait of [3000,10000,30000,60000]){t.mock.timers.tick(wait);await tick(t);}
 assert.equal(searches,6);assert(find(ui,failed));away=false;find(ui,'Try again').click();await tick(t);assert.equal(searches,7);assert(!find(ui,'Try again'));ui.destroy();
});
test('a home address says when the map knows the street but not the door',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let found=[{...house('Fleminginkatu'),type:'street',displayName:'Street',approximate:true}];
 const ui=createDeliveryPlaceInput({label:'Delivery',title:'Delivery address',plain:true,searchPlaces:async()=>found}),input=find(ui,'Delivery address or meeting point'),button=find(ui,'Find on the map, to follow the delivery');
 const look=async text=>{input.value=text;fire(input,'input');await tick(t);button.click();await tick(t);assert.equal(ui.read().coordinates,undefined);assert.equal(ui.read().address,text);};
 await look('Fleminginkatu 5, Helsinki');assert.match(ui.element.textContent,/Fleminginkatu is on the map, but not this number\. The address is used as you wrote it/);
 await look('Fleminginkatu 5, Kerava');assert.match(ui.element.textContent,/Not found on the map/,'a street in another town is no match');
 found=[];await look('Nosuchstreet 5, Helsinki');assert.match(ui.element.textContent,/Not found on the map/);ui.destroy();
});
test('an order can be brought to a station, and a whole district asks for a street',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const quarter={...house('Kamppi'),type:'suburb'};let found=[{...house('Kamppi metro station'),type:'subway'},quarter];
 const ui=createDeliveryPlaceInput({label:'Delivery',title:'Delivery address',plain:true,searchPlaces:async()=>found}),input=find(ui,'Delivery address or meeting point'),button=find(ui,'Find on the map, to follow the delivery');
 const look=async text=>{input.value=text;fire(input,'input');await tick(t);button.click();await tick(t);};
 await look('Kamppi metro');find(ui,'Kamppi metro station · Helsinki').click();await tick(t);
 assert.equal(ui.read().address,'Kamppi metro station, Helsinki');assert(ui.read().coordinates);
 found=[quarter];await look('Kamppi');assert.match(ui.element.textContent,/Add a street and number/);assert.equal(ui.read().coordinates,undefined);ui.destroy();
});
test('half a street name offers whole addresses, and choosing one writes it out',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const espoo={...house('Tapiolantie 13','Espoo'),suggested:true},road={...house('Tapionraitti','Espoo'),type:'street',approximate:true,suggested:true};let found=[espoo];
 const ui=createDeliveryPlaceInput({label:'Destination',near:()=>[24.95,60.18],createMap:async()=>({resize(){},setDark:async()=>{},destroy:async()=>{}}),searchPlaces:async()=>found});
 const input=find(ui,'Destination address or meeting point'),type=async value=>{input.value=value;fire(input,'input');await tick(t);};
 await type('13 tap');assert.equal(ui.read().coordinates,undefined,'only a person decides which street was meant');
 find(ui,'Tapiolantie 13 · Espoo').click();assert.equal(ui.read().address,'Tapiolantie 13, Espoo');assert.deepEqual(ui.read().coordinates,[24.95,60.18]);
 found=[road];await type('99 tap');find(ui,'Tapionraitti · Espoo').click();assert.equal(ui.read().address,'Tapionraitti 99, Espoo');ui.destroy();
});
test('an address is never placed in a town nobody named',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const raseborg=house('Fleminginkatu 5','Raseborg',{lat:59.978,lng:23.445}),helsinki=house('Fleminginkatu 5','Helsinki',{lat:60.187,lng:24.955});let found=[raseborg];
 const ui=createDeliveryPlaceInput({label:'Destination',createMap:async()=>({resize(){},setDark:async()=>{},destroy:async()=>{}}),searchPlaces:async()=>found});
 const input=find(ui,'Destination address or meeting point'),type=async value=>{input.value=value;fire(input,'input');await tick(t);};
 await type('Fleminginkatu 5');assert.equal(ui.read().coordinates,undefined);assert.match(ui.element.textContent,/If not, add the town/);
 found=[helsinki];await type('Fleminginkatu 5, Helsinki');assert.deepEqual(ui.read().coordinates,[24.955,60.187]);assert.match(ui.element.textContent,/Found on the map in Helsinki/);
 await type('Fleminginkatu 5, Helsinki, door code 12');assert.deepEqual(ui.read().coordinates,[24.955,60.187],'a note is no new place');
 // Choosing a town writes it down, and naming another one looks again.
 found=[raseborg];await type('Fleminginkatu 5');find(ui,'Fleminginkatu 5 · Raseborg').click();assert.equal(ui.read().address,'Fleminginkatu 5, Raseborg');
 found=[helsinki];await type('Fleminginkatu 5');await type('Fleminginkatu 5, Helsinki');assert.deepEqual(ui.read().coordinates,[24.955,60.187]);
 // A named town with no such house does not fall back to another town.
 found=[raseborg];await type('Fleminginkatu 5, Helsinki 00500');assert.deepEqual(ui.read().coordinates,[24.955,60.187]);await type('Fleminginkatu 7, Helsinki');assert.equal(ui.read().coordinates,undefined);ui.destroy();
});
test('local suggestion adds a point and stale suggestions or GPS cannot alter a destroyed editor',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let callback;const ui=createDeliveryPlaceInput({label:'Pickup',searchPlaces:async()=>[{name:'Station',displayName:'Central station',lat:60,lng:24}],geolocation:{getCurrentPosition(success){callback=success;}}});
 const input=find(ui,'Pickup address or meeting point');input.value='Station';fire(input,'input');await tick(t);find(ui,'Station · Central station').click();assert.deepEqual(ui.read(),{label:'Station',address:'Station',coordinates:[24,60]});
 find(ui,'Use my location for pickup').click();input.value='Changed';fire(input,'input');callback({coords:{longitude:25,latitude:61}});assert.equal(ui.read().coordinates,undefined);
 ui.destroy();callback({coords:{longitude:25,latitude:61}});assert.equal(ui.read().coordinates,undefined);
});
test('map opens lazily, choosing its center is explicit, and destroy closes the map',async()=>{
 let creates=0,closed=0;const listeners=new Map(),canvas=document.createElement('canvas');const raw={on(name,fn){listeners.set(name,fn);},off(name){listeners.delete(name);},getCanvas:()=>canvas,getCenter:()=>({lng:24,lat:60}),jumpTo(){}};
 const ui=createDeliveryPlaceInput({label:'Destination',value:{label:'Home',address:'Home entrance'},searchPlaces:async()=>[],createMap:async(_container,options)=>{creates++;const overlay=options.createOverlay(raw);return{resize(){},setDark:async()=>{},destroy:async()=>{closed++;overlay.destroy();}};}});
 assert.equal(creates,0);const details=all(ui.element).find(n=>n.tagName==='DETAILS');details.open=true;fire(details,'toggle');await settle();assert.equal(creates,1);assert.equal(ui.read().coordinates,undefined);
 find(ui,'Use map center').click();assert.deepEqual(ui.read().coordinates,[24,60]);ui.destroy();assert.equal(closed,1);
});
test('place selected while the native map loads is centered and retained, and an older suggestion cannot replace it',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const drafts=[],jumps=[],listeners=new Map(),canvas=document.createElement('canvas');let attach;
 const raw={on(name,fn){listeners.set(name,fn);},off(name){listeners.delete(name);},getCanvas:()=>canvas,getCenter:()=>({lng:0,lat:0}),jumpTo(value){jumps.push(value);}};
 const ui=createDeliveryPlaceInput({label:'Meeting point',onDraftChange:value=>drafts.push(value),searchPlaces:async query=>[{name:query,context:'Finland',lat:query==='Helsinki'?60.17:61.5,lng:query==='Helsinki'?24.94:23.76}],createMap:(_container,options)=>new Promise(resolve=>{attach=()=>{const overlay=options.createOverlay(raw);resolve({resize(){},setDark:async()=>{},destroy:async()=>overlay.destroy()});};})});
 const loading=ui.showMap();assert.equal(all(ui.element).find(n=>n.tagName==='DETAILS').open,true);
 const input=find(ui,'Meeting point address or meeting point');input.value='Helsinki';fire(input,'input');await tick(t);const old=find(ui,'Helsinki · Finland');old.click();
 assert.deepEqual(drafts.at(-1),{label:'Helsinki',address:'Helsinki, Finland',coordinates:[24.94,60.17]});
 attach();await loading;assert.deepEqual(jumps.at(-1),{center:[24.94,60.17],zoom:15});
 input.value='Tampere';fire(input,'input');await tick(t);find(ui,'Tampere · Finland').click();old.click();
 assert.deepEqual(ui.read(),{label:'Tampere',address:'Tampere, Finland',coordinates:[23.76,61.5]});assert.deepEqual(jumps.at(-1),{center:[23.76,61.5],zoom:15});
 ui.setValue(ui.read());assert.deepEqual(ui.read().coordinates,[23.76,61.5]);ui.destroy();
});
