import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_HOME_FEED_PROMPT,FOR_YOU_EMPTY_DELAY_MS,HOME_FEED_STORAGE_KEY,createForYouEmptyGate,homeFeedConditions,homeProductText,loadHomeFeed,saveHomeFeed} from '../src/home-feed.ts';
import {validateInput} from '../src/feed-filter/models.ts';

test('the small model checks useful intent and exclusions separately; long custom prompts fit each request',()=>{
  const rules=homeFeedConditions(DEFAULT_HOME_FEED_PROMPT,'deberta');
  assert.equal(rules.length,4);assert(!rules[2].productConfirmation);assert(rules[3].productConfirmation);assert.equal(rules[2].condition,rules[3].condition);assert.match(rules[0].condition,/useful/);assert.equal(rules[1].exclude,true);assert.equal(rules[2].exclude,true);assert.match(rules[2].condition,/steroids/);
  for(const model of ['browser','deberta']){
    const conditions=homeFeedConditions('creative things '.repeat(60)+'musical instruments',model);
    assert(conditions.length>1);
    for(const {condition} of conditions)validateInput(condition,'Example item');
    assert.match(conditions.at(-1).condition,/musical instruments/);
  }
});

test('home preferences default to off on web, preserve explicit opt-in and keep only custom legacy prompts enabled',()=>{
  const data=new Map(),storage={getItem:key=>data.has(key)?data.get(key):null,setItem:(key,value)=>data.set(key,value)};
  assert.deepEqual(loadHomeFeed(storage),{enabled:false,prompt:DEFAULT_HOME_FEED_PROMPT});
  // Legacy v1 default-prompt save turns off under the new default.
  data.set('market-home-feed-v1',JSON.stringify({enabled:true,prompt:DEFAULT_HOME_FEED_PROMPT}));
  assert.deepEqual(loadHomeFeed(storage),{enabled:false,prompt:DEFAULT_HOME_FEED_PROMPT});
  // Legacy v1 custom prompt preserves opt-in.
  data.set('market-home-feed-v1',JSON.stringify({enabled:true,prompt:'Handmade ceramics'}));
  assert.deepEqual(loadHomeFeed(storage),{enabled:true,prompt:'Handmade ceramics'});
  data.clear();
  saveHomeFeed(storage,{enabled:true,prompt:'  Handmade things  '});
  assert.deepEqual(loadHomeFeed(storage),{enabled:true,prompt:'Handmade things'});
  assert.deepEqual([...data.keys()],[HOME_FEED_STORAGE_KEY]);
  saveHomeFeed(storage,{enabled:false,prompt:'x'.repeat(1200)});assert.equal(loadHomeFeed(storage).enabled,false);assert.equal(loadHomeFeed(storage).prompt.length,1000);
  data.set(HOME_FEED_STORAGE_KEY,'invalid');assert.deepEqual(loadHomeFeed(storage),{enabled:false,prompt:DEFAULT_HOME_FEED_PROMPT});
});

test('For you empty gate waits 2 seconds before showing empty notice and resets when matches arrive or scope changes',()=>{
  let readyCalls=0,nextId=1;
  const timers=new Map();
  const gate=createForYouEmptyGate(()=>{readyCalls++;},{
    setTimer:(fn,ms)=>{const id=nextId++;timers.set(id,{fn,ms});return id;},
    clearTimer:id=>{timers.delete(id);},
  });
  assert.equal(FOR_YOU_EMPTY_DELAY_MS,2000);
  assert.equal(gate.update(true,'home-a'),false);
  assert.equal(timers.size,1);
  assert.equal([...timers.values()][0].ms,2000);
  // Matches arriving before 2s cancel the pending notice.
  assert.equal(gate.update(false,'home-a'),false);
  assert.equal(timers.size,0);
  assert.equal(readyCalls,0);
  // Scope change restarts the 2s timer.
  assert.equal(gate.update(true,'home-a'),false);
  const firstId=[...timers.keys()][0];
  assert.equal(gate.update(true,'home-b'),false);
  assert.equal(timers.has(firstId),false);
  assert.equal(timers.size,1);
  // Once 2s elapses with no matches, onReady fires and update returns true.
  const [[firedId,fired]]=[...timers.entries()];
  timers.delete(firedId);
  fired.fn();
  assert.equal(readyCalls,1);
  assert.equal(gate.update(true,'home-b'),true);
  // Matches later arriving reset the gate for any future empty state.
  assert.equal(gate.update(false,'home-b'),false);
  assert.equal(gate.update(true,'home-b'),false);
  gate.dispose();
  assert.equal(timers.size,0);
});

test('the default specialist-product check includes seller tags even after a long description',()=>{
  assert.equal(homeProductText({title:'Enantato de Testosterona',tags:['hormônios','anabolizante'],description:'Copy '.repeat(1000)}),'Enantato de Testosterona\nhormônios, anabolizante');
  assert.equal(homeProductText({title:'Bicycle',category:'Transport'}),'Bicycle\nTransport');
  assert.equal(homeProductText({title:'Bicycle',tags:[],category:'Other'}),'Bicycle');
  assert(!homeFeedConditions('Creative things','deberta').some(rule=>rule.productConfirmation));
});
