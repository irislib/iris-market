import test from 'node:test';
import assert from 'node:assert/strict';
class Element {
 constructor(tag){this.tag=tag;this.dataset={};this.children=[];this.attributes=new Map()}
 append(...children){for(const child of children){child.parent=this;this.children.push(child)}}
 prepend(...children){for(const child of children)child.parent=this;this.children.unshift(...children)}
 remove(){this.parent.children=this.parent.children.filter(child=>child!==this)}
 setAttribute(key,value){this.attributes.set(key,value)}
 querySelectorAll(selector){return this.children.filter(child=>selector==='[data-person-relationship]'&&'personRelationship'in child.dataset)}
}
const roots=[];
globalThis.window={addEventListener(){}};
globalThis.document={createElement:tag=>new Element(tag),querySelectorAll(selector){
 const all=roots.flatMap(row=>[row,...row.children]);
 return all.filter(node=>selector==='[data-person-avatar]'?'personAvatar'in node.dataset:selector==='[data-person-name]'?'personName'in node.dataset:selector==='button[data-person]'?node.tag==='button'&&'person'in node.dataset:selector==='.user-row[data-person]'?'person'in node.dataset:false)
}};
const {setupPeople,createUserRow,refreshPeople,resetPeople,warmProfiles}=await import('../src/people.ts');
test('people without a photo get the same picture as in the phone apps',async()=>{
 const {minidenticon}=await import('minidenticons');
 // The phone apps’ tests expect these two as well.
 for(const [key,hue,cells] of [['11'.repeat(32),240,'00 04 13 21 24 40 44 33'],['ab'.repeat(32),0,'00 04 11 14 20 40 44 31 34']]){
  const svg=minidenticon(key,65,55);assert.match(svg,new RegExp(`viewBox="-1.5 -1.5 8 8".*hsl\\(${hue} 65% 55%\\)`));
  assert.deepEqual([...svg.matchAll(/x="(\d)" y="(\d)"/g)].map(m=>m[1]+m[2]).sort(),cells.split(' ').sort());
 }
});
test('shared user rows refresh one relationship badge and remove stale evidence',()=>{
 const key='a'.repeat(64);let relation={distance:1,badge:'following',description:'Followed by the selected profile',knownFollowers:[],knownFollowerCount:0,partial:true};
 setupPeople({getRelays:()=>['wss://people.example'],isPreview:()=>true,relationshipFor:k=>{assert.equal(k,key);return relation},makeRelationshipBadge:r=>{const badge=new Element('span');badge.setAttribute('aria-label',r.description);return badge}});
 const row=createUserRow(key,{onClick(){}});roots.push(row);
 assert.equal(row.querySelectorAll('[data-person-relationship]').length,1);
 const previous=row.children[0];refreshPeople();assert.equal(row.children[0],previous,'unchanged relationship badge stays attached');
 relation={...relation,distance:2,description:'Followed by one known person'};refreshPeople();
 assert.equal(row.querySelectorAll('[data-person-relationship]').length,1);assert.notEqual(row.children[0],previous);assert.equal(row.children[0].attributes.get('aria-label'),relation.description);
 relation=undefined;refreshPeople();assert.equal(row.querySelectorAll('[data-person-relationship]').length,0);assert.equal(row.children.length,2);
 resetPeople();roots.length=0;
});

test('missing names retry after a bounded interval without duplicate active watches',async()=>{
 const originalNow=Date.now;let clock=1000000;Date.now=()=>clock;
 const key='b'.repeat(64),opened=[],bootstrap=[];
 try{
  setupPeople({getRelays:()=>['wss://people.example'],isPreview:()=>false,loadBootstrap:async options=>{bootstrap.push(options)},watchMetadata:(keys,options)=>{const watch={keys,close(){options.onClose()}};opened.push(watch);return watch}});
  warmProfiles([key]);await Promise.resolve();assert.equal(opened.length,1);assert.equal(bootstrap.length,1);
  clock+=31000;warmProfiles([key]);await Promise.resolve();assert.equal(opened.length,1,'a slow live reply remains on its original watch');
  opened[0].close();warmProfiles([key]);await Promise.resolve();assert.equal(opened.length,2,'missing metadata is not suppressed for five minutes');
  resetPeople();assert.equal(bootstrap[0].signal.aborted,true);
 }finally{Date.now=originalNow;resetPeople()}
});

test('rows still showing a placeholder are asked again when their watch ends, a bounded number of times',async()=>{
 const shown='c'.repeat(64),gone='d'.repeat(64),opened=[];
 try{
  setupPeople({getRelays:()=>['wss://people.example'],isPreview:()=>false,loadBootstrap:async()=>{},watchMetadata:(keys,options)=>{const watch={keys,close(){options.onClose()}};opened.push(watch);return watch}});
  roots.push(createUserRow(shown));warmProfiles([gone]);await Promise.resolve();
  assert.deepEqual(opened.map(watch=>watch.keys),[[shown,gone]]);
  opened[0].close();await Promise.resolve();assert.deepEqual(opened[1]?.keys,[shown],'only the row on screen is asked again');
  opened[1].close();await Promise.resolve();assert.equal(opened.length,3);
  opened[2].close();await Promise.resolve();assert.equal(opened.length,3,'an unanswered row is not asked forever');
 }finally{resetPeople();roots.length=0}
});
