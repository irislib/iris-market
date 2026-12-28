import test from 'node:test';
import assert from 'node:assert/strict';
import {window} from './support/dom.mjs';
import {flushSync} from 'svelte';
const {fitted,kept,zoomed,MAX_ZOOM,WHOLE}=await import('../src/photo-view/zoom.ts');
const {openPhotos}=await import('../src/photo-view.ts');

const photo={width:4000,height:3000},stage={width:1000,height:600};
test('a photo fills the window without being cut, and zoom keeps the spot under the finger',()=>{
  assert.deepEqual(fitted(photo,stage),{width:800,height:600});
  assert.deepEqual(fitted({width:0,height:0},stage),stage,'before the photo has loaded');
  const at={x:100,y:50},next=zoomed(WHOLE,2,at,photo,stage);
  assert.deepEqual(next,{scale:2,x:-100,y:-50});
  // The spot that was at (100,50) is still there.
  assert.deepEqual({x:next.x+100*2,y:next.y+50*2},at);
  assert.equal(zoomed(WHOLE,99,at,photo,stage).scale,MAX_ZOOM);
  assert.deepEqual(zoomed(next,.2,at,photo,stage),WHOLE,'zooming out ends with the whole photo in the middle');
});

test('a zoomed photo cannot be dragged out of the window',()=>{
  assert.deepEqual(kept({scale:2,x:9999,y:-9999},photo,stage),{scale:2,x:300,y:-300});
  assert.deepEqual(kept({scale:1.1,x:50,y:50},photo,stage),{scale:1.1,x:0,y:30});
});

const sources=['blob:one','blob:two','blob:three'];
function open(options={}){
  const closed=openPhotos({sources,title:'Bottles',...options});flushSync();
  const view=document.querySelector('dialog.photo-view'),stage=view.querySelector('.photo-stage');
  stage.getBoundingClientRect=()=>({left:0,top:0,width:1000,height:600});
  const load=()=>{const image=view.querySelector('.photo-place img:last-child');Object.defineProperties(image,{naturalWidth:{value:4000,configurable:true},naturalHeight:{value:3000,configurable:true}});image.dispatchEvent(new window.Event('load'));flushSync();};
  load();
  const send=(type,x,y,extra={})=>{const event=new window.Event(type,{bubbles:true,cancelable:true});Object.assign(event,{button:0,pointerId:1,pointerType:'mouse',clientX:x,clientY:y,...extra});stage.dispatchEvent(event);flushSync();return event;};
  const drag=(x,y,extra)=>{send('pointerdown',500,300,extra);send('pointermove',500+x,300+y,extra);send('pointerup',500+x,300+y,extra);};
  const key=name=>{view.dispatchEvent(new window.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true}));flushSync();};
  return{closed,view,load,send,drag,key,at:()=>Number(view.querySelector('.photo-count').textContent.match(/\d+/)[0]),scale:()=>Number(view.querySelector('.photo-place').style.transform.match(/scale\((.+)\)/)[1])};
}

test('a click zooms in and out, a click beside the photo closes it',async()=>{
  const f=open();assert.equal(f.scale(),1);
  f.send('pointerdown',500,300);f.send('pointerup',500,300);assert.equal(f.scale(),2.5);
  f.send('pointerdown',500,300);f.send('pointerup',500,300);assert.equal(f.scale(),1);
  f.send('pointerdown',20,300);f.send('pointerup',20,300);assert.equal(await f.closed,0);
  assert.equal(document.querySelector('dialog.photo-view'),null);
});

test('arrow keys and swipes go through the photos; a zoomed photo moves instead',async()=>{
  const f=open({index:1});assert.equal(f.at(),2);
  f.key('ArrowRight');assert.equal(f.at(),3);f.key('ArrowRight');assert.equal(f.at(),3);f.key('ArrowLeft');assert.equal(f.at(),2);
  f.load();f.drag(-200,5,{pointerType:'touch'});assert.equal(f.at(),3);f.load();f.drag(20,0,{pointerType:'touch'});assert.equal(f.at(),3,'a small move is no swipe');
  f.drag(200,5,{pointerType:'touch'});assert.equal(f.at(),2);
  f.load();f.key('+');assert.equal(f.scale(),1.5);f.drag(-200,0,{pointerType:'touch'});f.key('ArrowRight');assert.equal(f.at(),2);
  f.key('0');assert.equal(f.scale(),1);f.drag(3,200,{pointerType:'touch'});assert.equal(await f.closed,1,'pulling it down closes it');
});

test('on a touch screen two taps or two fingers zoom, one tap does nothing',async()=>{
  const f=open(),touch={pointerType:'touch'},tap=(x=500,y=300)=>{f.send('pointerdown',x,y,touch);f.send('pointerup',x,y,touch);};
  tap();assert.equal(f.scale(),1);tap();assert.equal(f.scale(),2.5);tap();tap();assert.equal(f.scale(),1);
  f.send('pointerdown',450,300,touch);f.send('pointerdown',550,300,{...touch,pointerId:2});
  f.send('pointermove',400,300,touch);f.send('pointermove',600,300,{...touch,pointerId:2});assert.equal(f.scale(),2);
  f.send('pointerup',400,300,touch);f.send('pointerup',600,300,{...touch,pointerId:2});assert.equal(f.scale(),2);assert.equal(f.at(),1);
  const wheel=f.send('wheel',500,300,{deltaY:5000,deltaMode:0});assert.equal(wheel.defaultPrevented,true,'the page behind does not move');assert.equal(f.scale(),1);
  window.dispatchEvent(new window.Event('popstate'));assert.equal(await f.closed,0,'Back closes it');
});
