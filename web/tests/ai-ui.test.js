import test from 'node:test';
import assert from 'node:assert/strict';
import {setupAI,AI_MODE_STORAGE_KEY,AI_MODEL_STORAGE_KEY} from '../src/ai-ui.ts';
import {BrowserFeedFilterClient} from '../src/feed-filter/browser-client.ts';
import {rankListings} from '../src/ranking.ts';

class Element extends EventTarget {
  constructor(value=''){super();this.value=value;this.textContent='';this.hidden=false;this.disabled=false;this.attributes=new Map();this.children=[];this.styles=new Map();this.style={setProperty:(key,value)=>this.styles.set(key,value)};this.handlers=new Map();}
  addEventListener(name,listener,options){const list=this.handlers.get(name)||[];list.push(listener);this.handlers.set(name,list);super.addEventListener(name,listener,options);}
  append(...children){this.children.push(...children);}
  setAttribute(name,value){this.attributes.set(name,value);}
  removeAttribute(name){this.attributes.delete(name);}
  focus(){this.focused=true;}
}
function setView(field,value){const button=field('result-view');assert.equal(button.textContent,value==='all'?'Show all':'Show AI selected');return button.onclick();}
const bicycle={id:'bicycle',title:'Bicycle',description:'City bicycle',side:'offer',category:'transport'};
function fixture({rows=[bicycle],query='',gpu=true,client:provided,fetchMoreCandidates,prioritizeCandidates,onTextSearch,autoPrepare=false,mode='ai',storage,saveData,browserClient,homeFeed,isHomeVisible,onSubmit,onRender=()=>{}}={}){
  const elements=new Map(),calls=[];
  const field=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  globalThis.document={querySelector:selector=>field(selector.slice(1)),createElement:()=>new Element()};globalThis.window=new EventTarget();
  field('search-mode').value=mode;field('search').value=query;field('ai-model').value='deberta';field('ai-threshold').value='0.5';field('ai-threshold').options=['0.5','0.3','0.1'].map(value=>({value}));
  const client=provided??{info:null,async load(model,device,progress){calls.push(['load',model,device]);progress('Downloading model…');this.info={model,device};return this.info;},async classify(condition,text){calls.push(['classify',condition,text]);return{score:.8};},dispose(){calls.push(['dispose']);this.info=null;}};
  const ui=setupAI({getCandidates:()=>rows,onChange:()=>{onRender();ui.refresh();},client,hasWebGPU:()=>gpu,fetchMoreCandidates,prioritizeCandidates,onTextSearch,autoPrepare,storage,saveData,browserClient,homeFeed,isHomeVisible,onSubmit});ui.refresh();
  return{ui,client,calls,field,setRows(value){rows=value;ui.refresh();}};
}

test('home preferences leave ordinary browsing available until a model starts',async()=>{
  const {ui,calls,field}=fixture({homeFeed:{enabled:true,prompt:'Useful things'},autoPrepare:false});
  await ui.ready;
  assert.equal(ui.homeActive(),false);assert.equal(ui.isVisible(bicycle),true);assert.equal(calls.length,0);
  await ui.submit('');
  assert.equal(ui.homeActive(),true);assert.equal(ui.pagination().reviewed,1);
  field('search-mode').value='text';ui.stop();
});

test('AI can reject direct title, description, category and tag candidates',async()=>{
  const rows=[
    {id:'title',title:'BICYCLE'},
    {id:'description',title:'Item',description:'Copy '.repeat(500)+'bicycle'},
    {id:'tag',title:'Item',tags:[...Array(20).fill('other'),'Bicycle']},
    {id:'category',title:'Item',category:'Bicycle'},
    {id:'semantic',title:'City bike'},
    {id:'location',title:'Item',location:'Bicycle'},
    {id:'substring',title:'Bicycles'},
  ];
  let finish;const client={info:null,load(){return new Promise(resolve=>finish=()=>{this.info={model:'deberta'};resolve(this.info);});},async classify(_query,text){return{score:text.includes('City bike')?.9:.05};},dispose(){this.info=null;}};
  const {field,ui}=fixture({rows,query:'bicycle',client});const run=field('search-run').onclick();
  assert.deepEqual(rows.filter(ui.isVisible).map(row=>row.id),[]);
  assert.equal(ui.pagination().matches,0);assert.equal(ui.scoreFor(rows[0]),undefined);
  finish();await run;
  assert.deepEqual(rows.filter(ui.isVisible).map(row=>row.id),['semantic']);
  assert.equal(ui.scoreFor(rows[0]),.05);assert.equal(ui.scoreFor(rows[4]),.9);assert.equal(ui.pagination().matches,1);
  const ranked=rankListings(rows.filter(ui.isVisible),{query:'bicycle',aiScoreFor:ui.scoreFor});
  assert.equal(ranked[0].id,'semantic','strong semantic evidence can outrank a weak direct mention');
  field('search').value='bicycle under 200';await field('search-run').onclick();
  assert.equal(ui.isVisible(rows[0]),false,'longer searches still require AI approval');
});

test('home preferences filter locally without becoming a search or a relay request',async()=>{
  const calls=[],submissions=[];let fetched=0;
  const rows=[{id:'desk',title:'Creative writing desk'},bicycle];
  const client={info:{model:'deberta'},async load(){},async classify(condition,text){calls.push([condition,text]);return{score:condition.includes('Creative')&&text.includes('desk')||condition.includes('bicycle')&&text.includes('Bicycle')?.9:.1};},dispose(){}};
  const {ui,field}=fixture({rows,client,homeFeed:{enabled:true,prompt:'Creative things'},onSubmit:q=>submissions.push(q),fetchMoreCandidates:async()=>{fetched++;return false;}});
  await ui.submit('');
  assert.equal(ui.query(),'');assert.equal(fetched,0);assert.deepEqual(submissions,[]);
  assert.deepEqual(rows.filter(ui.isVisible).map(l=>l.id),['desk']);
  assert(calls.every(([condition])=>condition==='This listing offers Creative things.'));
  await ui.submit('bicycle');assert.equal(ui.query(),'bicycle');assert.deepEqual(submissions,['bicycle']);
  assert.deepEqual(rows.filter(ui.isVisible).map(l=>l.id),['bicycle']);
  ui.setHomeFeed({enabled:true,prompt:'Practical tools'});
  assert.equal(ui.query(),'bicycle','Editing home preferences preserves the current search');
  assert.equal(ui.homeFeed().prompt,'Practical tools');
  field('search-mode').value='text';ui.stop();
});

test('For you continues reviewing older inventory when the reader loads more',async()=>{
  let fetched=0;
  const rows=[bicycle];
  const {ui,field}=fixture({rows,homeFeed:{enabled:true,prompt:'Useful things'},fetchMoreCandidates:async()=>{
    fetched++;
    rows.push({id:'desk',title:'Desk'});
    return false;
  }});
  await ui.submit('');
  assert.equal(fetched,0);
  await ui.loadMore();
  assert.equal(fetched,1);
  assert.equal(ui.pagination().matches,2);
  assert.equal(ui.pagination().hasMore,false);
  field('search-mode').value='text';ui.stop();
});

test('home review has a CPU budget, explicit continuation and a lasting Stop',async()=>{
  let reviewed=0;const rows=Array.from({length:250},(_,id)=>({id:String(id),title:'Item'}));
  const client={info:{model:'deberta'},async load(){},async classify(){reviewed++;return{score:.1};},dispose(){}};
  const {ui,field,setRows}=fixture({rows,client,homeFeed:{enabled:true,prompt:'Useful listings'}});
  await ui.submit('');assert.equal(reviewed,240);assert.equal(ui.pagination().remaining,10);
  await ui.loadMore();assert.equal(reviewed,250);
  field('ai-stop').onclick();setRows([...rows,{id:'later',title:'Late listing'}]);
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(reviewed,250,'Polling cannot restart a stopped home pass');
  setView(field, 'all');assert.equal(ui.isVisible({id:'later'}),true);
  field('search-mode').value='text';ui.stop();
});

test('leaving Home cancels its review and reveals unreviewed items elsewhere',async()=>{
  let visible=true,reviewed=0;
  const client={info:{model:'deberta'},async load(){},async classify(){reviewed++;return{score:.1};},dispose(){}};
  const {ui,field,setRows}=fixture({client,homeFeed:{enabled:true,prompt:'Inspiring offers'},isHomeVisible:()=>visible});
  await ui.submit('');visible=false;ui.viewChanged();setRows([{id:'new',title:'New item'}]);
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(reviewed,1);assert.equal(ui.isVisible({id:'new'}),true);
  field('search-mode').value='text';ui.stop();
});

test('returning to a reviewed Home keeps decisions after the runtime goes idle',async()=>{
  let visible=true,loads=0,reviews=0;
  const client={info:{model:'deberta'},async load(){loads++;this.info={model:'deberta'};},async classify(){reviews++;return {score:.9};},dispose(){this.info=null;}};
  const {ui,setRows}=fixture({client,homeFeed:{enabled:true,prompt:'Useful things'},autoPrepare:true,isHomeVisible:()=>visible});
  await ui.ready;await ui.submit('');
  visible=false;ui.viewChanged();client.dispose();
  setRows([bicycle,{id:'desk',title:'Desk'}]);visible=true;ui.viewChanged();
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(ui.isVisible(bicycle),true);assert.equal(reviews,1);assert.equal(loads,0);
  await ui.loadMore();assert.equal(loads,1);assert.equal(reviews,2);
});
test('model failures leave direct candidates accessible through Show all',async()=>{
  const row={...bicycle,eventId:'first'};
  const client={info:null,async load(){throw Error('Model unavailable');},async classify(){throw Error('Unexpected inference');},dispose(){this.info=null;}};
  const {field,ui,setRows}=fixture({rows:[row],query:'bicycle',client});await field('search-run').onclick();
  assert.match(field('ai-error').textContent,/Model unavailable/);assert.equal(ui.isVisible(row),false);assert.equal(ui.scoreFor(row),undefined);setView(field, 'all');assert.equal(ui.isVisible(row),true);await setView(field, 'ai');
  const updated={...row,eventId:'second',title:'Desk',description:''};setRows([updated]);
  assert.equal(ui.isVisible(updated),false);assert.equal(ui.pagination().matches,0);
});

test('direct candidates require bounded AI review and keep their real scores',async()=>{
  const rows=Array.from({length:53},(_,i)=>({...bicycle,id:`direct-${i}`}));let classified=0;
  const client={info:{model:'deberta'},async load(){},async classify(){classified++;return{score:.8};},dispose(){this.info=null;}};
  const {field,ui}=fixture({rows,query:'bicycle',client});await field('search-run').onclick();
  assert.equal(rows.filter(ui.isVisible).length,24);assert.equal(classified,48);assert.equal(ui.pagination().reviewed,24);
  await ui.loadMore();assert.equal(classified,96);assert.equal(ui.scoreFor(rows[47]),.8);
  await ui.loadMore();assert.equal(classified,106);assert.equal(ui.pagination().hasMore,false);
});

test('empty AI search explicitly loads the model without classifying any listing',async()=>{
  const {field,calls}=fixture();
  assert.equal(field('search-run').textContent,'Search');assert.equal(field('search-run').disabled,false);
  assert.equal(field('search').attributes.get('aria-describedby'),'ai-progress');
  await field('search-run').onclick();assert.deepEqual(calls,[['load','deberta','wasm']]);
  assert.equal(field('search-run').textContent,'Search');assert.doesNotMatch(field('ai-progress').textContent,/ready/i);
  await field('search-run').onclick();assert.equal(calls.length,1);
});

test('typing a query enables explicit download and reviews the existing candidates',async()=>{
  const {field,calls,ui}=fixture();field('search').value='bicycle';field('search').dispatchEvent(new Event('input'));
  assert.equal(field('search-run').disabled,false);assert.equal(field('search-run').textContent,'Search');
  await field('search-run').onclick();assert.deepEqual(calls[0],['load','deberta','wasm']);assert.equal(calls[1][0],'classify');assert.match(calls[1][1],/bicycle/);
  assert.equal(field('search-run').textContent,'Search');assert.equal(field('search-run').disabled,false);assert.equal(ui.isVisible(bicycle),true);
});

test('no candidates allows explicit preload, then becomes searchable when listings arrive',async()=>{
  const {field,calls,setRows}=fixture({rows:[],query:'bicycle'});
  assert.equal(field('search-run').disabled,false);assert.equal(field('search-run').textContent,'Search');assert.equal(field('ai-progress').textContent,'');
  await field('search-run').onclick();assert.equal(calls.filter(call=>call[0]==='classify').length,0);
  assert.equal(field('search-run').disabled,false);assert.doesNotMatch(field('ai-progress').textContent,/ready/i);
  setRows([bicycle]);assert.equal(field('search-run').disabled,false);assert.equal(field('search-run').textContent,'Search');
  await field('search-run').onclick();assert.equal(calls.filter(call=>call[0]==='load').length,1);assert.equal(calls.filter(call=>call[0]==='classify').length,2);
});

test('unsupported WebGPU offers an explicit CPU model choice before downloading',async()=>{
  const {field,calls,ui}=fixture({query:'bicycle',gpu:false});field('ai-model').value='qwen35';ui.refresh();
  assert.equal(field('search-run').textContent,'Search');assert.match(field('ai-progress').textContent,/unavailable in this browser/);
  await field('search-run').onclick();assert.equal(field('ai-model').value,'deberta');assert.equal(calls.some(call=>call[0]==='load'),false);
  assert.equal(field('search-run').textContent,'Search');
});

test('mode changes refresh candidates and text search never loads a model',async()=>{
  const {field,calls,setRows,ui}=fixture({rows:[],query:'bicycle'});field('search-mode').onclick();
  assert.equal(field('search-run').textContent,'Search');assert.equal(field('search-run').disabled,false);assert.equal(field('ai-options').hidden,true);
  await field('search-run').onclick();assert.equal(calls.some(call=>call[0]==='load'),false);
  setRows([bicycle]);await field('search-mode').onclick();ui.refresh();assert.equal(field('search-run').disabled,false);assert.equal(calls.some(call=>call[0]==='load'),true);
});

test('typing preserves submitted results without starting classification',async()=>{
  const {field,ui,calls}=fixture({query:'bicycle'});await field('search-run').onclick();
  const count=calls.length;assert.equal(ui.query(),'bicycle');assert.equal(ui.isVisible(bicycle),true);
  field('search').value='chair';field('search').dispatchEvent(new Event('input'));
  assert.equal(ui.query(),'bicycle');assert.equal(ui.isVisible(bicycle),true);assert.equal(calls.length,count);
});

test('clearing a submitted query immediately resets matches and the summary',async()=>{
  const text=[];const {field,ui,client}=fixture({query:'bicycle',onTextSearch:value=>text.push(value)});
  await field('search-run').onclick();assert.equal(field('ai-summary').hidden,false);
  field('search').value='';field('search').dispatchEvent(new Event('input'));
  assert.equal(ui.query(),'');assert.equal(field('ai-summary').hidden,true);assert.equal(ui.pagination().hasMore,false);assert.equal(ui.isVisible({id:'unreviewed'}),true);assert.deepEqual(text,['']);assert(client.info);
});

test('clearing while classification is pending rejects its late result',async()=>{
  let finish;const client={info:{model:'deberta'},async load(){},classify:()=>new Promise(resolve=>finish=resolve),dispose(){this.info=null;}};
  const {field,ui}=fixture({query:'a bicycle',client});const run=field('search-run').onclick();
  for(let i=0;i<8&&!finish;i++)await Promise.resolve();assert(finish);
  field('search').value='';field('search').dispatchEvent(new Event('input'));finish({score:0});await run;
  assert.equal(ui.query(),'');assert.equal(ui.searching(),false);assert.equal(field('ai-summary').hidden,true);assert.equal(ui.isVisible(bicycle),true);
});

test('model failures keep unknowns hidden and offer explicit Show all',async()=>{
  const client={info:null,load:async()=>{throw Error('Download unavailable');},classify:async()=>({score:0}),dispose(){this.info=null;}};
  const {field,ui}=fixture({query:'a bicycle',client});await field('search-run').onclick();
  assert.match(field('ai-error').textContent,/Download unavailable/);assert.match(field('ai-error').textContent,/All results/);
  assert.equal(ui.pagination().paused,true);
  assert.equal(field('search-run').disabled,false);assert.equal(ui.isVisible(bicycle),false);assert.equal(field('result-view').hidden,false);
  setView(field, 'all');assert.equal(ui.isVisible(bicycle),true);
});

test('typing during preload preserves download and searches latest text after completion',async()=>{
  let complete,report,disposed=0;const conditions=[];
  const client={info:null,load(_model,_device,progress){report=progress;return new Promise(resolve=>complete=()=>{this.info={model:'deberta'};resolve(this.info);});},async classify(condition){conditions.push(condition);return{score:.8};},dispose(){disposed++;this.info=null;}};
  const {field,ui}=fixture({client});const run=field('search-run').onclick();
  const progress=field('ai-summary').children.find(node=>node.id==='ai-download-progress');assert.equal(progress.hidden,true);
  report('Downloading DeBERTa · 4 / 8 MB · 50%',{loaded:4000000,total:8000000});assert.equal(progress.value,.5);assert.equal(progress.hidden,false);
  field('search').value='chair';field('search').dispatchEvent(new Event('input'));field('search').value='bicycle';field('search').dispatchEvent(new Event('input'));
  assert.equal(disposed,0);assert.equal(ui.query(),'');complete();await run;
  assert.equal(conditions.length,2);assert(conditions.every(condition=>condition.includes('bicycle')));assert.doesNotMatch(conditions[0],/chair/);assert.equal(ui.query(),'bicycle');assert.equal(progress.hidden,true);assert.doesNotMatch(field('ai-progress').textContent,/ready/i);
});

test('explicit Stop cancels an empty-query download without a false error',async()=>{
  let rejectLoad,disposed=0;
  const client={info:null,load:()=>new Promise((_,reject)=>rejectLoad=reject),classify:async()=>{throw Error('Must not classify');},dispose(){disposed++;rejectLoad(Error('Stopped'));}};
  const {field,ui}=fixture({client});const run=field('search-run').onclick();assert.equal(field('ai-stop').hidden,false);
  field('ai-stop').onclick();await run;assert.equal(disposed,1);assert.equal(ui.searching(),false);assert.equal(field('search-run').disabled,false);assert.equal(field('ai-error').textContent,'');assert.equal(field('ai-summary').children[0].hidden,true);
});


test('submission hides unknowns and infinite-scroll pages collect 24 matches each',async()=>{
  const rows=Array.from({length:53},(_,i)=>({...bicycle,id:`listing-${i}`}));let resolve,started,classified=0;
  const pending=new Promise(done=>started=done);
  const client={info:{model:'deberta'},load:async()=>{},async classify(){classified++;if(classified===1){started();return new Promise(done=>resolve=done);}return{score:.8};},dispose(){this.info=null;}};
  const {field,ui}=fixture({rows,query:'a bicycle',client});assert.equal(ui.isVisible(rows[0]),true);
  const run=field('search-run').onclick();await pending;assert.equal(ui.query(),'a bicycle');assert.equal(ui.isVisible(rows[0]),false);assert.equal(ui.isVisible(rows[52]),false);
  assert.equal(ui.pagination().loading,true);resolve({score:.8});await run;
  assert.equal(classified,24);assert.equal(ui.pagination().remaining,29);assert.equal(ui.pagination().hasMore,true);assert.equal(ui.isVisible(rows[0]),true);assert.equal(ui.isVisible(rows[1]),true);
  field('search').value='unsubmitted draft';field('search').dispatchEvent(new Event('input'));await ui.loadMore();
  assert.equal(classified,48);assert.equal(ui.query(),'a bicycle');assert.equal(ui.pagination().remaining,5);assert.equal(ui.isVisible(rows[0]),true);
  await ui.loadMore();assert.equal(classified,53);assert.equal(ui.pagination().hasMore,false);assert.equal(ui.pagination().reviewed,53);assert.equal(ui.isVisible(rows[52]),true);
  assert.equal(field('search-run').textContent,'Search');assert.doesNotMatch(field('ai-summary-text').textContent,/next 12/);
});

test('sparse matches scan beyond 24 candidates until each matching window is filled',async()=>{
  const rows=Array.from({length:150},(_,i)=>({...bicycle,id:`sparse-${i}`}));let classified=0;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>({score:++classified%3===0?.9:.05}),dispose(){this.info=null;}};
  const {field,ui}=fixture({rows,query:'a bicycle',client});await field('search-run').onclick();
  assert.equal(classified,72);assert.equal(rows.filter(ui.isVisible).length,24);assert.equal(ui.pagination().matches,24);assert.equal(ui.pagination().target,24);
  await ui.loadMore();assert.equal(classified,144);assert.equal(rows.filter(ui.isVisible).length,48);assert.equal(ui.pagination().target,48);
  await ui.loadMore();assert.equal(classified,150);assert.equal(ui.pagination().matches,50);assert.equal(ui.pagination().hasMore,false);
});

test('match collection fetches older candidates and stops once filled or source exhausted',async()=>{
  const initial=Array.from({length:10},(_,i)=>({...bicycle,id:`initial-${i}`})),older=Array.from({length:24},(_,i)=>({...bicycle,id:`older-${i}`}));let classified=0,fetches=0,harness;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>({score:++classified<=10?.1:.9}),dispose(){this.info=null;}};
  harness=fixture({rows:initial,query:'a bicycle',client,fetchMoreCandidates:async()=>{fetches++;if(fetches===1){harness.setRows([...initial,...older]);return true;}return false;}});
  await harness.field('search-run').onclick();assert.equal(classified,34);assert.equal(fetches,1);assert.equal(harness.ui.pagination().matches,24);
  await harness.ui.loadMore();assert.equal(fetches,2);assert.equal(classified,34);assert.equal(harness.ui.pagination().hasMore,false);
  await harness.ui.loadMore();assert.equal(fetches,2);
});

test('older inventory failure pauses without automatic retry or revealing unknown listings',async()=>{
  let fetches=0;const client={info:{model:'deberta'},load:async()=>{},classify:async()=>({score:.1}),dispose(){this.info=null;}};
  const {field,ui}=fixture({query:'a bicycle',client,fetchMoreCandidates:async()=>{fetches++;throw Error('Listings unavailable');}});
  await field('search-run').onclick();assert.equal(fetches,1);assert.equal(ui.pagination().paused,true);assert.equal(ui.pagination().error,'Could not fetch more results.');assert.equal(field('ai-error').textContent,'');assert.equal(field('ai-progress').textContent,'');assert(client.info);assert.equal(ui.isVisible(bicycle),false);
});

const deferred=()=>{let resolve,reject;const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});return{promise,resolve,reject};};
async function until(check){for(let i=0;i<40&&!check();i++)await new Promise(resolve=>setTimeout(resolve,0));assert(check(),'expected asynchronous progress');}

test('new candidates stream into classification before their source page finishes',async()=>{
  const source=deferred(),texts=[];let fetches=0;
  const client={info:{model:'deberta'},load:async()=>{},async classify(_condition,text){texts.push(text);return{score:.9};},dispose(){this.info=null;}};
  const {field,ui,setRows}=fixture({rows:[],query:'a bicycle',client,fetchMoreCandidates:()=>{fetches++;return source.promise;}});
  const run=field('search-run').onclick();await until(()=>fetches===1);
  assert.equal(field('ai-summary-text').textContent,'Waiting for listings · 0 matches · 0 checked');
  setRows([bicycle]);await until(()=>ui.isVisible(bicycle));
  assert.equal(ui.searching(),true);assert.match(field('ai-summary-text').textContent,/^(Waiting for listings · )?1 match · 1 checked$/);
  const second={...bicycle,id:'second'};setRows([bicycle,second]);await until(()=>ui.isVisible(second));
  assert.match(field('ai-summary-text').textContent,/^(Waiting for listings · )?2 matches · 2 checked$/);
  assert.equal(fetches,1,'incoming candidates do not start parallel pagination');
  source.resolve(false);await run;
  assert.equal(texts.length,2);assert.equal(ui.pagination().hasMore,false);
  assert.equal(field('ai-summary-text').textContent,'2 matches · 2 checked');
});

test('Stop settles a source wait immediately and its late failure cannot change a new query',async()=>{
  const source=deferred(),texts=[];let fetches=0;
  const client={info:{model:'deberta'},async load(){this.info={model:'deberta'};},async classify(condition){texts.push(condition);return{score:.9};},dispose(){this.info=null;}};
  const {field,ui,setRows}=fixture({rows:[],query:'bicycle',client,fetchMoreCandidates:()=>++fetches===1?source.promise:Promise.resolve(false)});
  let stopped=false;const old=field('search-run').onclick().then(()=>{stopped=true;});await until(()=>fetches===1);
  field('ai-stop').onclick();await until(()=>stopped);
  assert.equal(field('ai-summary-text').textContent,'Search paused · 0 matches · 0 checked');
  field('search').value='chair';const next=field('search-run').onclick();
  setRows([{...bicycle,id:'chair',title:'Chair'}]);await until(()=>texts.length>=1);
  assert.match(texts[0],/chair/);assert.equal(fetches,1,'a new query shares the outstanding source operation');
  source.reject(Error('Old relay failed'));await Promise.all([old,next]);
  assert.equal(fetches,2);assert.equal(field('ai-error').textContent,'');assert.equal(ui.query(),'chair');assert.equal(ui.pagination().matches,1);
});

test('a late source failure after a full match window is handled on continuation',async()=>{
  const source=deferred();let fetches=0;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>({score:.9}),dispose(){this.info=null;}};
  const {field,ui,setRows}=fixture({rows:[],query:'bicycle',client,fetchMoreCandidates:()=>{fetches++;return source.promise;}});
  let finished=false;const run=field('search-run').onclick().then(()=>{finished=true;});await until(()=>fetches===1);
  setRows(Array.from({length:24},(_,i)=>({...bicycle,id:`stream-${i}`})));await until(()=>finished);await run;
  assert.equal(ui.pagination().matches,24);assert.equal(ui.searching(),false);
  source.reject(Error('Remaining listings unavailable'));await Promise.resolve();
  await ui.loadMore();assert.equal(fetches,1);assert.equal(ui.pagination().paused,true);assert.equal(field('ai-error').textContent,'');assert.equal(ui.pagination().error,'');assert.equal(field('ai-progress').textContent,'');assert(client.info,'a source error must not unload the model');
  assert.equal(field('ai-summary-text').textContent,'24 matches · 24 checked');
  setView(field, 'all');assert.equal(field('ai-summary-text').textContent,'All matching listings');
});

test('a new query ignores stale exhaustion and reviews the final arriving page',async()=>{
  const source=deferred(),conditions=[];let fetches=0,harness;
  const client={info:{model:'deberta'},load:async()=>{},async classify(condition){conditions.push(condition);return{score:.9};},dispose(){this.info=null;}};
  harness=fixture({rows:[],query:'bicycle',client,fetchMoreCandidates:()=>{
    if(++fetches===1)return source.promise;
    harness.setRows([{...bicycle,id:'chair',title:'Chair'}]);return Promise.resolve(false);
  }});
  let oldFinished=false;const old=harness.field('search-run').onclick().then(()=>{oldFinished=true;});await until(()=>fetches===1);
  harness.field('search').value='chair';const next=harness.field('search-run').onclick();await until(()=>oldFinished);
  assert.equal(fetches,1);source.resolve(false);await Promise.all([old,next]);
  assert.equal(fetches,2,'stale exhaustion does not suppress the new query source');
  assert.equal(conditions.length,2);assert(conditions.every(condition=>condition.includes('chair')));
  assert.equal(harness.ui.pagination().matches,1);assert.equal(harness.ui.pagination().hasMore,false);
});

test('Stop keeps confirmed matches and pagination resumes the submitted query',async()=>{
  const rows=[bicycle,{...bicycle,id:'second'}];let rejectCurrent,started,count=0;const conditions=[];
  const pending=new Promise(done=>started=done);
  const client={info:{model:'deberta'},load:async function(){this.info={model:'deberta'};return this.info;},async classify(condition){conditions.push(condition);if(++count===1||count>2)return{score:.9};started();return new Promise((_,reject)=>rejectCurrent=reject);},dispose(){this.info=null;rejectCurrent?.(Error('Stopped'));}};
  const {field,ui}=fixture({rows,query:'a bicycle',client});const run=field('search-run').onclick();await pending;
  assert.equal(ui.isVisible(rows[0]),true);assert.equal(ui.isVisible(rows[1]),false);field('ai-stop').onclick();await run;
  assert.equal(ui.isVisible(rows[0]),true);assert.equal(ui.isVisible(rows[1]),false);assert.equal(field('ai-error').textContent,'');assert.equal(ui.pagination().hasMore,true);assert.equal(ui.pagination().paused,true);
  field('search').value='chair';field('search').dispatchEvent(new Event('input'));await ui.loadMore();assert.match(conditions.at(-1),/bicycle/);assert.equal(ui.query(),'a bicycle');assert.equal(ui.isVisible(rows[1]),true);assert.equal(ui.pagination().paused,false);
  field('search').value='';field('search').dispatchEvent(new Event('input'));assert.equal(ui.query(),'');assert.equal(field('ai-summary').hidden,true);assert.equal(ui.isVisible(rows[1]),true);
});


test('text mode commits only on Enter or Search, never while typing',async()=>{
  const submitted=[];const {field,calls}=fixture({query:'chair',onTextSearch:value=>submitted.push(value)});
  field('search-mode').value='text';
  field('search').dispatchEvent(new Event('input'));
  assert.deepEqual(submitted,[]);
  const enter=new Event('keydown');Object.defineProperty(enter,'key',{value:'Enter'});
  field('search').dispatchEvent(enter);assert.deepEqual(submitted,['chair']);
  field('search').value='  desk  ';field('search').dispatchEvent(new Event('input'));
  assert.deepEqual(submitted,['chair']);
  await field('search-run').onclick();assert.deepEqual(submitted,['chair','desk']);
  assert.equal(calls.length,0,'text search never loads or queries a model');
});


test('topic matching can recover from vague title evidence using the description',async()=>{
 const texts=[];const client={info:{model:'deberta'},load:async()=>{},async classify(condition,text){texts.push(text);return{score:text.includes('City bicycle')?.9:.35};},dispose(){this.info=null;}};
 const {field,ui}=fixture({query:'cycling',client});await field('search-run').onclick();
 assert.equal(texts.length,2);assert.equal(ui.isVisible(bicycle),true);
});

const memoryStorage=values=>{const data=new Map(Object.entries(values||{}));return{getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};};

test('background preparation reports progress, enables available AI and never submits typed text',async()=>{
  let finish,report;const calls=[];
  const client={info:null,load(model,_device,progress){calls.push('load');report=progress;return new Promise(resolve=>finish=()=>{this.info={model};resolve(this.info);});},async classify(){calls.push('classify');return{score:.9};},dispose(){}};
  const {ui,field}=fixture({mode:'text',autoPrepare:true,client});await until(()=>!!finish);
  assert.equal(field('search-mode').attributes.get('aria-busy'),'true');assert.equal(field('search-run').disabled,false);
  report('Downloading…',{loaded:40,total:100});assert.equal(field('ai-summary').children[0].value,.4);
  field('search').value='bicycle';field('search').dispatchEvent(new Event('input'));assert.deepEqual(calls,['load']);finish();await ui.ready;
  assert.equal(ui.enabled(),true);assert.equal(ui.query(),'');assert.equal(field('search-mode').attributes.get('aria-busy'),'false');assert.deepEqual(calls,['load']);
  await field('search-run').onclick();assert.deepEqual(calls,['load','classify','classify']);
});

test('explicit enabled and disabled choices survive refresh, with off preventing any automatic model load',async()=>{
  const storage=memoryStorage();const first=fixture({mode:'text',storage});await first.ui.ready;await first.field('search-mode').onclick();
  assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'on');
  const reloaded=fixture({mode:'text',storage,autoPrepare:true});assert.equal(reloaded.ui.enabled(),true);await reloaded.ui.ready;
  assert.equal(reloaded.calls.filter(call=>call[0]==='load').length,1);reloaded.field('search-mode').onclick();assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'off');
  const off=fixture({mode:'text',storage,autoPrepare:true});await off.ui.ready;assert.equal(off.ui.enabled(),false);assert.equal(off.calls.length,0);
});

test('data saver and preview suppress automatic downloads while an explicit action remains available',async()=>{
  const saver=fixture({mode:'text',autoPrepare:true,saveData:()=>true});await saver.ui.ready;assert.equal(saver.calls.length,0);
  await saver.field('search-mode').onclick();assert.equal(saver.calls.filter(call=>call[0]==='load').length,1);
  const preview=fixture({mode:'text',autoPrepare:false});await preview.ui.ready;assert.equal(preview.calls.length,0);
});

test('turning AI off during background loading cannot be undone by its late completion',async()=>{
  let rejectLoad;const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'on'});
  const client={info:null,load:()=>new Promise((_,reject)=>rejectLoad=reject),async classify(){throw Error('Must not classify');},dispose(){rejectLoad?.(Error('Stopped'));}};
  const {ui,field}=fixture({storage,autoPrepare:true,client});await until(()=>!!rejectLoad);field('search-mode').onclick();await ui.ready;
  assert.equal(ui.enabled(),false);assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'off');assert.equal(field('ai-error').textContent,'');
});

test('a submitted text search is preserved when background AI finishes',async()=>{
  let finish;const queries=[];
  const client={info:null,load(model){return new Promise(resolve=>finish=()=>{this.info={model};resolve(this.info);});},async classify(){throw Error('Must not classify');},dispose(){}};
  const {ui,field}=fixture({mode:'text',query:'bicycle',client,autoPrepare:true,onTextSearch:query=>queries.push(query)});await until(()=>!!finish);
  await field('search-run').onclick();finish();await ui.ready;assert.equal(ui.enabled(),false);assert.deepEqual(queries,['bicycle']);assert.equal(ui.query(),'');
});

test('restored browser provider auto-loads only an already available model and never loads DeBERTa',async()=>{
  let creates=0,prompts=0;const session={destroy(){},async clone(){return{destroy(){},async prompt(){prompts++;return 'true';}};}};
  const browserClient=new BrowserFeedFilterClient({getAPI:()=>({availability:async()=> 'available',create:async()=>{creates++;return session;}})});
  const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'on',[AI_MODEL_STORAGE_KEY]:'browser'});
  const {ui,field,calls}=fixture({mode:'text',query:'bicycle',storage,browserClient,autoPrepare:true});await ui.ready;
  assert.equal(field('ai-model').value,'browser');assert.equal(ui.enabled(),true);assert.equal(creates,1);assert.equal(prompts,0);assert.equal(calls.length,0);
  await field('search-run').onclick();assert.equal(prompts,1);assert.equal(field('ai-threshold').disabled,true);browserClient.dispose();
});

test('only trusted search activation can prepare a selected downloadable browser model; focus, scroll and typing do not classify',async()=>{
  let creates=0,prompts=0;const session={destroy(){},async clone(){return{destroy(){},async prompt(){prompts++;return 'true';}};}};
  const browserClient=new BrowserFeedFilterClient({getAPI:()=>({availability:async()=> 'downloadable',create:async()=>{creates++;return session;}}),hasActivation:()=>true});
  const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'on',[AI_MODEL_STORAGE_KEY]:'browser'});
  const {ui,field}=fixture({storage,browserClient,autoPrepare:true});await ui.ready;assert.equal(creates,0);
  field('search').dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('scroll'));field('search').dispatchEvent(new Event('click'));assert.equal(creates,0);
  const saved=Object.getOwnPropertyDescriptor(globalThis,'navigator');Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userActivation:{isActive:true}}});
  try{field('search').handlers.get('click')[0]({isTrusted:true});assert.equal(creates,1);await until(()=>!!browserClient.info);
    field('search').value='bicycle';field('search').dispatchEvent(new Event('input'));assert.equal(prompts,0);await field('search-run').onclick();assert.equal(prompts,1);
  }finally{if(saved)Object.defineProperty(globalThis,'navigator',saved);else delete globalThis.navigator;browserClient.dispose();}
});

test('classification passes the exact signed listing revision to the pinned decision cache',async()=>{
  const options=[],client={info:{model:'deberta'},async load(){},async classify(_condition,_text,value){options.push(value);return{score:.9};},dispose(){}};
  const {field}=fixture({query:'bicycle',rows:[{...bicycle,eventId:'a'.repeat(64)}],client});await field('search-run').onclick();assert.deepEqual(options.map(value=>value.eventId),['a'.repeat(64),'a'.repeat(64)]);assert(options[0].signal instanceof AbortSignal);
});

test('relevance scores expose only current submitted query/model/revision decisions',async()=>{
  const row={...bicycle,eventId:'a'.repeat(64)},client={info:{model:'deberta'},async load(){},async classify(){return{score:.83};},dispose(){this.info=null;}};
  const {ui,field}=fixture({query:'a bicycle',rows:[row],client});assert.equal(ui.scoreFor(row),undefined);await field('search-run').onclick();
  assert.equal(ui.scoreFor(row),.83);assert.equal(ui.scoreFor({...row,eventId:'b'.repeat(64)}),undefined);
  field('search').value='unsubmitted edit';field('search').dispatchEvent(new Event('input'));assert.equal(ui.query(),'a bicycle');assert.equal(ui.scoreFor(row),.83);
  setView(field, 'all');assert.equal(ui.scoreFor(row),undefined);setView(field, 'ai');assert.equal(ui.scoreFor(row),.83);
  field('ai-error').textContent='Search failed';assert.equal(ui.scoreFor(row),undefined);field('ai-error').textContent='';
  field('ai-model').onchange();assert.equal(ui.scoreFor(row),undefined);assert.equal(ui.query(),'');
  field('search-mode').onclick();assert.equal(ui.scoreFor(row),undefined);
});


test('submitted AI searches hold a model lease across source waits and release on completion, empty query and Stop',async()=>{
  let pins=0,releases=0,fetches=0;const source=deferred();
  const client={info:{model:'deberta'},pin(){pins++;let done=false;return()=>{if(!done){done=true;pins--;releases++;}};},async load(){this.info={model:'deberta'};},async classify(){return{score:.9,cached:true};},dispose(){this.info=null;}};
  const {field,ui,setRows}=fixture({rows:[],query:'chair',client,fetchMoreCandidates:()=>{fetches++;return source.promise;}});
  const run=field('search-run').onclick();await until(()=>fetches===1);assert.equal(pins,1);
  setRows([{...bicycle,title:'Chair'}]);await until(()=>ui.pagination().matches===1);assert.equal(pins,1,'cache-hit work followed by a source wait remains pinned');
  source.resolve(false);await run;assert.equal(pins,0);assert.equal(releases,1);
  field('search').value='';await field('search-run').onclick();assert.equal(pins,0);assert.equal(releases,2,'the empty already-loaded path releases its lease');
  const waiting=deferred();let stopped=false;const second=fixture({rows:[],query:'desk',client,fetchMoreCandidates:()=>waiting.promise});
  const pending=second.field('search-run').onclick().then(()=>{stopped=true;});await until(()=>pins===1);
  second.field('ai-stop').onclick();await until(()=>stopped);await pending;assert.equal(pins,0);assert.equal(client.info,null);assert.equal(releases,3);
});

test('a remembered Browser choice survives unavailable, missing and failed probes without silently loading DeBERTa',async()=>{
  for(const getAPI of [()=>undefined,()=>({availability:async()=> 'unavailable',create:async()=>{throw Error('must not load');}}),()=>({availability:async()=>{throw Error('transient probe failure');},create:async()=>{throw Error('must not load');}})]) {
    const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'on',[AI_MODEL_STORAGE_KEY]:'browser'});
    const browserClient=new BrowserFeedFilterClient({getAPI});
    const {ui,field,calls}=fixture({mode:'text',storage,browserClient,autoPrepare:true});
    assert.equal(field('ai-model').value,'browser','restore before the asynchronous probe so an early Search cannot load another model');await ui.ready;
    assert.equal(field('ai-model').value,'browser');assert.equal(storage.getItem(AI_MODEL_STORAGE_KEY),'browser');
    assert.equal(ui.enabled(),true);assert.equal(calls.length,0,'no alternative model is prepared');
    assert.match(field('ai-error').textContent,/Browser AI is unavailable.*Reload to retry/);
    assert.equal(field('ai-model').children.some(option=>option.value==='browser'&&/unavailable/.test(option.textContent)),true);
    await field('search-run').onclick();assert.equal(calls.length,0,'an explicit search still cannot silently choose DeBERTa');
    ui.stop();
  }
});

test('an unavailable remembered Browser choice preserves explicit Off',async()=>{
  const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'off',[AI_MODEL_STORAGE_KEY]:'browser'});
  const {ui,field,calls}=fixture({mode:'ai',storage,browserClient:new BrowserFeedFilterClient({getAPI:()=>undefined}),autoPrepare:true});await ui.ready;
  assert.equal(ui.enabled(),false);assert.equal(field('ai-model').value,'browser');assert.equal(calls.length,0);
  assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'off');
});


test('a relay pagination failure preserves model and decisions and manual retry resumes without reclassification',async()=>{
  const good={...bicycle,id:'known-match'},bad={...bicycle,id:'known-negative',title:'No match'},next={...bicycle,id:'new-match'};
  const modelInfo={model:'deberta'};let fetches=0,disposals=0,classified=0,harness;
  const client={info:modelInfo,load:async()=>{throw Error('must reuse the loaded model');},async classify(_condition,text){classified++;return{score:text.includes('No match')?.1:.9};},dispose(){disposals++;this.info=null;}};
  harness=fixture({rows:[good,bad],query:'a bicycle',client,fetchMoreCandidates:async()=>{
    if(++fetches===1)throw Error('Private relay error details');
    harness.setRows([good,bad,next]);return false;
  }});
  await harness.field('search-run').onclick();
  assert.equal(fetches,1);assert.equal(classified,2);assert.equal(disposals,0);assert.equal(client.info,modelInfo);
  assert.equal(harness.ui.pagination().paused,true);assert.equal(harness.ui.pagination().hasMore,true);
  assert.equal(harness.ui.pagination().matches,1);assert.equal(harness.ui.scoreFor(good),.9);assert.equal(harness.ui.scoreFor(bad),.1);
  assert.equal(harness.ui.isVisible(good),true);assert.equal(harness.ui.isVisible(bad),false);
  assert.equal(harness.field('ai-error').textContent,'');assert.doesNotMatch(harness.ui.pagination().error,/Private relay/);
  harness.field('search').value='an unsubmitted edit';await harness.ui.loadMore();
  assert.equal(fetches,2);assert.equal(classified,3,'known decisions survive the retry');assert.equal(disposals,0);
  assert.equal(harness.ui.query(),'a bicycle');assert.equal(harness.ui.pagination().matches,2);assert.equal(harness.ui.pagination().target,24);
  assert.equal(harness.ui.pagination().paused,false);assert.equal(harness.ui.pagination().error,'');assert.equal(harness.ui.pagination().hasMore,false);
});

test('an actual classification failure still disposes the model and reports an AI error',async()=>{
  let disposals=0;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>{throw Error('Inference failed');},dispose(){disposals++;this.info=null;}};
  const {field,ui}=fixture({query:'a bicycle',client});await field('search-run').onclick();
  assert.equal(disposals,1);assert.equal(client.info,null);assert.equal(ui.pagination().paused,true);
  assert.match(field('ai-error').textContent,/Inference failed.*All results/);
});

test('automatic enabling and a user model switch survive a failed Browser load and refresh',async()=>{
  const storage=memoryStorage();
  const browserClient=new BrowserFeedFilterClient({getAPI:()=>({availability:async()=> 'available',create:async()=>{throw Error('Browser preparation timed out');}})});
  const first=fixture({mode:'text',storage,browserClient,autoPrepare:true});await first.ui.ready;
  assert.equal(first.ui.enabled(),true);assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'on','automatic enabling is a durable mode choice');
  first.field('ai-model').value='browser';first.field('ai-model').onchange();
  assert.equal(storage.getItem(AI_MODEL_STORAGE_KEY),'browser');assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'on');
  await first.field('search-run').onclick();assert.match(first.field('ai-error').textContent,/Browser preparation timed out/);
  const reloaded=fixture({mode:'text',storage,browserClient:new BrowserFeedFilterClient({getAPI:()=>undefined}),autoPrepare:true});await reloaded.ui.ready;
  assert.equal(reloaded.ui.enabled(),true);assert.equal(reloaded.field('ai-model').value,'browser');assert.equal(reloaded.calls.length,0);
});

test('model selection persists current Off instead of enabling AI on reload',async()=>{
  const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'off'});
  const first=fixture({mode:'ai',storage});await first.ui.ready;
  first.field('ai-model').value='browser';first.field('ai-model').onchange();
  assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'off');
  const reloaded=fixture({mode:'ai',storage,autoPrepare:true,browserClient:new BrowserFeedFilterClient({getAPI:()=>undefined})});await reloaded.ui.ready;
  assert.equal(reloaded.ui.enabled(),false);assert.equal(reloaded.field('ai-model').value,'browser');assert.equal(reloaded.calls.length,0);
});

test('a legacy remembered model with a missing mode migrates to On without downloading unavailable Browser AI',async()=>{
  for(const model of ['browser','deberta']) {
    const storage=memoryStorage({[AI_MODEL_STORAGE_KEY]:model});
    const {ui,field,calls}=fixture({mode:'text',storage,autoPrepare:false,browserClient:new BrowserFeedFilterClient({getAPI:()=>undefined})});
    assert.equal(ui.enabled(),true);assert.equal(field('ai-model').value,model);await ui.ready;
    assert.equal(storage.getItem(AI_MODE_STORAGE_KEY),'on');assert.equal(calls.length,0);
  }
});


test('repeated same-query Submit coalesces an active pass and preserves decisions on continuation',async()=>{
  const first=deferred();let classified=0,disposals=0;
  const rows=Array.from({length:40},(_,index)=>({...bicycle,id:`repeat-${index}`}));
  const client={info:{model:'deberta'},load:async()=>{},async classify(){classified++;if(classified===1)await first.promise;return{score:.9,cached:true};},dispose(){disposals++;this.info=null;}};
  const {field,ui}=fixture({rows,query:'a bicycle',client});
  const run=field('search-run').onclick();await until(()=>classified===1);
  const repeated=field('search-run').onclick();assert.equal(repeated,run,'same running pass is shared');assert.equal(classified,1);
  first.resolve();await run;assert.equal(classified,24);assert.equal(ui.pagination().matches,24);
  const next=field('search-run').onclick();assert.equal(ui.scoreFor(rows[0]),.9,'confirmed matches never disappear on resubmit');
  await next;assert.equal(classified,40);assert.equal(ui.pagination().matches,40);assert.equal(disposals,0);
});

test('a long cached scan yields to input timers and batches expensive render callbacks',async()=>{
  const rows=Array.from({length:1000},(_,index)=>({...bicycle,id:`cached-${index}`}));let classified=0,paints=0,heartbeatAt=-1;
  const client={info:{model:'deberta'},load:async()=>{},async classify(){classified++;return{score:.01,cached:true};},dispose(){this.info=null;}};
  const {field,ui}=fixture({rows,query:'a bicycle',client,onRender:()=>paints++});
  const run=field('search-run').onclick();setTimeout(()=>{heartbeatAt=classified;},0);await run;
  assert.equal(classified,1000);assert(heartbeatAt>0&&heartbeatAt<1000,'input timer must run during, not after, the cached scan');
  assert(paints<150,`renders must be coalesced rather than per-item (${paints})`);assert.equal(ui.pagination().reviewed,1000);
});

test('Stop is responsive during a long cached pass and no late decisions resume it',async()=>{
  const rows=Array.from({length:1000},(_,index)=>({...bicycle,id:`cancel-cache-${index}`}));let classified=0,disposals=0;
  const client={info:{model:'deberta'},load:async()=>{},async classify(){classified++;return{score:.01,cached:true};},dispose(){disposals++;this.info=null;}};
  const {field,ui}=fixture({rows,query:'a bicycle',client});const run=field('search-run').onclick();
  setTimeout(()=>field('ai-stop').onclick(),0);await run;
  const stoppedAt=classified;await new Promise(resolve=>setTimeout(resolve,5));
  assert(stoppedAt<1000);assert.equal(classified,stoppedAt);assert.equal(disposals,1);assert.equal(ui.pagination().paused,true);assert.equal(field('ai-error').textContent,'');
});

test('a different submitted query aborts prior inference and ignores its stale result',async()=>{
  let oldSignal,oldCalls=0,newCalls=0,disposals=0;
  const client={info:{model:'deberta'},load:async()=>{},async classify(condition,_text,options){
    if(condition.includes('old query')){oldCalls++;oldSignal=options.signal;return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Stopped','AbortError')),{once:true}));}
    newCalls++;return{score:.9};
  },dispose(){disposals++;this.info=null;}};
  const {field,ui}=fixture({query:'old query',client});const old=field('search-run').onclick();await until(()=>oldCalls===1);
  field('search').value='new query';const next=field('search-run').onclick();assert.equal(oldSignal.aborted,true);await Promise.all([old,next]);
  assert.equal(ui.query(),'new query');assert.equal(newCalls,1);assert.equal(ui.pagination().matches,1);assert.equal(disposals,0);assert.equal(field('ai-error').textContent,'');
});

test('source failure keeps partial matches quiet; only a failed explicit retry reports a bottom error',async()=>{
  let fetches=0,disposals=0;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>({score:.9}),dispose(){disposals++;this.info=null;}};
  const {field,ui}=fixture({query:'a bicycle',client,fetchMoreCandidates:async()=>{if(++fetches<3)throw Error('Relay diagnostic');return false;}});
  await field('search-run').onclick();assert.equal(ui.pagination().matches,1);assert.equal(ui.pagination().error,'');assert.equal(field('ai-summary-text').textContent,'1 match · 1 checked');assert.equal(field('ai-error').textContent,'');assert.equal(field('ai-progress').textContent,'');
  await ui.loadMore();assert.equal(ui.pagination().error,'Could not fetch more results.');assert.equal(field('ai-error').textContent,'');assert.equal(field('ai-progress').textContent,'');assert.equal(ui.pagination().matches,1);
  await ui.loadMore();assert.equal(ui.pagination().error,'');assert.equal(fetches,3);assert.equal(disposals,0);assert(client.info);
});


test('immediately cached source pages also yield instead of chaining pagination renders',async()=>{
  let fetches=0,heartbeatAt=-1;
  const client={info:{model:'deberta'},load:async()=>{},classify:async()=>{throw Error('No candidates');},dispose(){this.info=null;}};
  const {field}=fixture({rows:[],query:'a bicycle',client,fetchMoreCandidates:async()=>{fetches++;return true;}});
  const run=field('search-run').onclick();setTimeout(()=>{heartbeatAt=fetches;},0);await run;
  assert.equal(fetches,32);assert(heartbeatAt>0&&heartbeatAt<32,'input can run between immediate source pages');assert(client.info);
});

const example=(field,{query='bicycle',title='City bicycle',description='A bicycle for everyday rides.'}={})=>{field('ai-test-query').value=query;field('ai-test-title').value=title;field('ai-test-description').value=description;};
test('AI settings test returns a decision/model/time while preserving submitted results and preferences',async()=>{
  let renders=0,fetches=0;const memory=new Map([[AI_MODE_STORAGE_KEY,'on'],[AI_MODEL_STORAGE_KEY,'deberta']]),storage={getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)};
  const {field,ui,calls}=fixture({query:'bicycle',storage,onRender:()=>renders++,fetchMoreCandidates:async()=>{fetches++;return false;}});await field('search-run').onclick();
  const before={renders,fetches,score:ui.scoreFor(bicycle),preferences:[...memory]};example(field,{query:'chair',title:'Dining chair',description:'A wooden chair.'});
  await field('ai-test-run').onclick();
  assert.match(field('ai-test-status').textContent,/^Match · DeBERTa · \d+ ms$/);assert(!field('ai-test-status').textContent.includes('%'));
  assert.equal(ui.query(),'bicycle');assert.equal(ui.scoreFor(bicycle),before.score);assert.equal(renders,before.renders);assert.equal(fetches,before.fetches);assert.deepEqual([...memory],before.preferences);assert.equal(field('search').value,'bicycle');assert.equal(ui.enabled(),true);
  assert(calls.some(call=>call[0]==='classify'&&call[1].includes('chair')));
});
test('AI settings test loads explicitly while Off, and validates missing inputs before download or inference',async()=>{
  const memory=new Map([[AI_MODE_STORAGE_KEY,'off']]),storage={getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)};
  const {field,ui,calls}=fixture({mode:'text',storage,autoPrepare:true});example(field,{query:''});await field('ai-test-run').onclick();assert.match(field('ai-test-status').textContent,/Enter a search/);assert.equal(calls.length,0);
  example(field,{title:'',description:''});await field('ai-test-run').onclick();assert.match(field('ai-test-status').textContent,/example listing/);assert.equal(calls.length,0);
  example(field);await field('ai-test-run').onclick();await ui.ready;assert.equal(calls.filter(call=>call[0]==='load').length,1);assert.match(field('ai-test-status').textContent,/Match/);assert.equal(ui.enabled(),false);assert.equal(memory.get(AI_MODE_STORAGE_KEY),'off');assert.equal(ui.query(),'');assert.equal(field('ai-summary').hidden,true);
});
test('AI settings test shares model progress and cancels its own pending load without late inference',async()=>{
  let resolveLoad,report,classified=0,disposed=0;
  const client={info:null,load(_model,_device,progress){report=progress;return new Promise(resolve=>resolveLoad=()=>{this.info={model:'deberta'};resolve(this.info);});},async classify(){classified++;return{score:.9};},dispose(){disposed++;this.info=null;}};
  const {field}=fixture({mode:'text',client});example(field);const run=field('ai-test-run').onclick();
  report('Downloading model…',{loaded:25,total:100});assert.equal(field('ai-test-progress').value,.25);assert.equal(field('ai-test-progress').hidden,false);assert.equal(field('ai-test-run').disabled,true);assert.equal(field('ai-test-cancel').hidden,false);
  await field('ai-test-run').onclick();assert.equal(disposed,0);field('ai-test-cancel').onclick();assert.equal(disposed,1);assert.equal(field('ai-test-status').textContent,'Test cancelled.');
  resolveLoad();await run;assert.equal(classified,0);assert.equal(field('ai-test-status').textContent,'Test cancelled.');assert.equal(field('ai-test-progress').hidden,true);
});
test('editing test inputs aborts inference and suppresses stale results without touching feed state',async()=>{
  let finish,signal;
  const client={info:{model:'deberta'},async load(){},classify(_condition,_text,options){signal=options.signal;return new Promise(resolve=>finish=resolve);},dispose(){this.info=null;}};
  const {field,ui}=fixture({mode:'text',client});example(field);const run=field('ai-test-run').onclick();await until(()=>!!finish);
  field('ai-test-title').value='New title';field('ai-test-title').dispatchEvent(new Event('input'));assert(signal.aborted);finish({score:1});await run;assert.equal(field('ai-test-status').textContent,'');assert.equal(ui.query(),'');assert.equal(ui.enabled(),false);
});
test('settings test is mutually exclusive with feed inference and repeated Search cannot alter its sandbox',async()=>{
  let finish,signal,calls=0;
  const client={info:{model:'deberta'},async load(){},classify(_condition,_text,options){calls++;signal=options.signal;return new Promise(resolve=>finish=resolve);},dispose(){this.info=null;}};
  const {field,ui}=fixture({query:'main feed',client});example(field,{query:'city bicycle'});const testRun=field('ai-test-run').onclick();await until(()=>!!finish);
  await field('search-run').onclick();assert.equal(calls,1);assert.equal(ui.query(),'');finish({score:.8});await testRun;
  const feedRun=field('search-run').onclick();await until(()=>calls===2);await field('ai-test-run').onclick();assert.match(field('ai-test-status').textContent,/Stop the current search/);assert.equal(calls,2);finish({score:.8});await feedRun;assert(!signal.aborted);
});
test('model changes and leaving AI settings cancel the test and ignore its late decision',async()=>{
  for(const action of ['model','details','pagehide']){
    let finish,signal;const client={info:{model:'deberta'},async load(){},classify(_condition,_text,options){signal=options.signal;return new Promise(resolve=>finish=resolve);},dispose(){this.info=null;}};
    const {field}=fixture({client});example(field);const run=field('ai-test-run').onclick();await until(()=>!!finish);
    if(action==='model'){field('ai-model').value='qwen35';field('ai-model').onchange();}
    else if(action==='details'){field('ai-settings').open=false;field('ai-settings').dispatchEvent(new Event('toggle'));}
    else window.dispatchEvent(new Event('pagehide'));
    assert(signal.aborted);finish({score:1});await run;assert.equal(field('ai-test-status').textContent,'');
  }
});
test('browser downloading availability is not readiness: test waits for actual session and labels the browser model',async()=>{
  let finishCreate,prompts=0;
  const session={destroy(){},async clone(){return{destroy(){},prompt:async()=>{prompts++;return 'true';}};},prompt:async()=>{prompts++;return 'true';}};
  const browserClient=new BrowserFeedFilterClient({getAPI:()=>({availability:async()=> 'downloading',create:()=>new Promise(resolve=>finishCreate=()=>resolve(session))}),hasActivation:()=>true});
  const {field,ui}=fixture({mode:'text',browserClient});await ui.ready;field('ai-model').value='browser';field('ai-model').onchange();example(field);
  const run=field('ai-test-run').onclick();assert(finishCreate);assert.equal(prompts,0);assert.doesNotMatch(field('ai-test-status').textContent,/^Match/);assert.equal(field('ai-test-run').disabled,true);
  finishCreate();await run;assert.equal(prompts,1);assert.match(field('ai-test-status').textContent,/^Match · Browser model · \d+ ms$/);assert.equal(ui.enabled(),false);browserClient.dispose();
});
test('model failures report only in the test result and No match never exposes a probability',async()=>{
  for(const fail of [false,true]){
    const client={info:{model:'deberta'},async load(){},classify:async()=>{if(fail)throw Error('Model could not finish');return{score:0,cached:true};},dispose(){this.info=null;}};
    const {field,ui}=fixture({client,mode:'text'});example(field);await field('ai-test-run').onclick();
    assert.match(field('ai-test-status').textContent,fail?/Model could not finish/:/^No match · DeBERTa · \d+ ms · cached$/);assert.equal(field('ai-error').textContent,'');assert.equal(ui.enabled(),false);assert.equal(ui.query(),'');
  }
});

test('cancelling a test that shares startup preparation preserves that load and never opts AI in',async()=>{
  let complete,disposed=0,classified=0;const memory=new Map(),storage={getItem:key=>memory.get(key)??null,setItem:(key,value)=>memory.set(key,value)};
  const client={info:null,load(){return new Promise(resolve=>complete=()=>{this.info={model:'deberta'};resolve(this.info);});},classify:async()=>{classified++;return{score:1};},dispose(){disposed++;this.info=null;}};
  const {field,ui}=fixture({mode:'text',client,storage,autoPrepare:true});await until(()=>!!complete);example(field);const run=field('ai-test-run').onclick();
  field('ai-test-cancel').onclick();assert.equal(disposed,0,'an independently running startup load remains owned by startup');complete();await Promise.all([run,ui.ready]);
  assert.equal(classified,0);assert.equal(ui.enabled(),false);assert.equal(memory.get(AI_MODE_STORAGE_KEY),undefined);assert.equal(field('ai-test-status').textContent,'Test cancelled.');assert(client.info);
});
test('leaving the Settings page aborts its test through the page visibility observer',async()=>{
  const original=globalThis.MutationObserver;let observe,disconnected=false,finish,signal;
  globalThis.MutationObserver=class{constructor(callback){observe=callback;}observe(){}disconnect(){disconnected=true;}};
  try{
    const client={info:{model:'deberta'},async load(){},classify(_condition,_text,options){signal=options.signal;return new Promise(resolve=>finish=resolve);},dispose(){this.info=null;}};
    const {field}=fixture({mode:'text',client});example(field);const run=field('ai-test-run').onclick();await until(()=>!!finish);
    field('preferences-dialog').hidden=true;observe();assert(signal.aborted);finish({score:1});await run;assert.equal(field('ai-test-status').textContent,'');
    window.dispatchEvent(new Event('pagehide'));assert(disconnected);
  }finally{if(original===undefined)delete globalThis.MutationObserver;else globalThis.MutationObserver=original;}
});

test('AI settings sandbox leaves an unentered category empty rather than inventing Other',async()=>{
  const inputs=[];const client={info:{model:'deberta'},async load(){},async classify(_condition,text){inputs.push(text);return{score:.8};},dispose(){this.info=null;}};
  const {field}=fixture({mode:'text',client});example(field,{query:'fresh apples',title:'Fresh apples',description:'Fresh eating apples.'});await field('ai-test-run').onclick();
  assert.equal(inputs.length,1);assert.doesNotMatch(inputs[0],/Category:/);assert.doesNotMatch(inputs[0],/Location:|Price:/);assert(!inputs[0].includes('food'),'no semantic category is inferred from example text');
});

test('main search and the settings sandbox both use model-aware hypotheses',async()=>{
  for(const model of ['deberta','qwen35']){
    const conditions=[];const client={info:{model},async load(){},async classify(condition){conditions.push(condition);return{score:.8};},dispose(){this.info=null;}};
    const {field}=fixture({client,query:'fresh apples'});field('ai-model').value=model;
    await field('search-run').onclick();example(field,{query:'fresh apples'});await field('ai-test-run').onclick();
    assert.equal(conditions.length,2);assert(conditions.every(condition=>condition===(model==='deberta'?'This listing offers fresh apples.':'This listing matches this search: fresh apples')));
  }
});


test('checked activity counts completed unique revisions including negative decisions and preserves continuation',async()=>{
  const decisions=[];const client={info:{model:'deberta'},async load(){this.info={model:'deberta'};},classify:()=>{const decision=deferred();decisions.push(decision);return decision.promise;},dispose(){}};
  const first={...bicycle,eventId:'revision-one'},second={...bicycle,id:'second',eventId:'revision-two'};
  const {field,ui,setRows}=fixture({rows:[first],query:'a bicycle',client});
  const running=field('search-run').onclick();await until(()=>decisions.length===1);
  assert.equal(field('ai-summary-text').textContent,'0 matches · 0 checked');
  decisions[0].resolve({score:0});await running;
  assert.equal(field('ai-summary-text').textContent,'0 matches · 1 checked');
  field('search').value='unsubmitted edit';field('search').dispatchEvent(new Event('input'));
  assert.equal(field('ai-summary-text').textContent,'0 matches · 1 checked');
  setRows([first,first,second]);const continued=ui.loadMore();await until(()=>decisions.length===2);
  decisions[1].resolve({score:.9});await continued;
  assert.equal(ui.pagination().reviewed,2);assert.equal(field('ai-summary-text').textContent,'1 match · 2 checked');
  field('ai-stop').onclick();assert.equal(field('ai-summary-text').textContent,'Search paused · 1 match · 2 checked');
  field('search').value='a desk';const replacement=field('search-run').onclick();await until(()=>decisions.length===3);
  assert.equal(field('ai-summary-text').textContent,'0 matches · 0 checked');
  decisions[2].reject(new Error('Synthetic classifier failure'));await replacement;
  assert.equal(ui.pagination().reviewed,0,'failed decisions are not counted');
  assert.equal(field('ai-summary-text').textContent,'Search paused · 0 matches · 0 checked');
  field('search').value='';field('search').dispatchEvent(new Event('input'));
  assert.equal(ui.pagination().reviewed,0);assert.equal(field('ai-summary').hidden,true);
});

test('model and candidate waits are distinct from completed matching activity',async()=>{
  const loading=deferred(),source=deferred();const client={info:null,load(){return loading.promise.then(()=>{this.info={model:'deberta'};});},dispose(){}};
  const {field}=fixture({rows:[],query:'desk',client,fetchMoreCandidates:()=>source.promise});
  const running=field('search-run').onclick();await until(()=>field('ai-summary-text').textContent.includes('Loading model'));
  assert.equal(field('ai-summary-text').textContent,'Loading model… · 0 matches · 0 checked');
  loading.resolve();await until(()=>field('ai-summary-text').textContent.startsWith('Waiting for listings'));
  assert.equal(field('ai-summary-text').textContent,'Waiting for listings · 0 matches · 0 checked');source.resolve(false);await running;
  assert.equal(field('ai-summary-text').textContent,'0 matches · 0 checked');
});

test('only submitted conversational searches select the trained head', async()=>{
  const heads=[];
  const client={info:{model:'deberta'},async load(){},selectSearchHead:async query=>query==='I need a folding bicycle.',async classify(_condition,_text,options){
    heads.push(options.searchHead);return{score:1};
  },dispose(){}};
  const {ui,field}=fixture({client,homeFeed:{enabled:true,prompt:'I need items for my house'}});
  for(const [query,trained] of [['',false],['bicycle',false],['folding bicycle',false],['I need a folding bicycle.',true]]){
    heads.length=0;
    await ui.submit(query);
    assert.deepEqual(heads,query==='bicycle'?[false,false]:[trained]);
  }
  field('search-mode').value='text';ui.stop();
});

test('a productive sparse search reaches beyond 1,000 and pauses after a dry batch; Load more resumes in place',async()=>{
  const rows=Array.from({length:1800},(_,i)=>({
    id:String(i),eventId:String(i),title:[900,1120,1650].includes(i)?'Orchard fruit':'Desk',
  }));
  const checked=new Set();
  const client={info:{},async classify(condition,text,{eventId}){
    if(condition==='This item is fruit.'){assert(!checked.has(eventId));checked.add(eventId);}
    return {score:text.includes('Orchard fruit')?.9:.01};
  },dispose(){}};
  const {ui}=fixture({rows,query:'fruit',client});
  await ui.submit('fruit');
  assert.equal(ui.pagination().matches,2);
  assert.equal(ui.pagination().reviewed,1500);
  assert.equal(ui.pagination().paused,true);
  assert.equal(ui.pagination().hasMore,true);
  await ui.loadMore();
  assert.equal(ui.pagination().matches,3);
  assert.equal(ui.pagination().reviewed,1800);
});

test('large uncached searches review independent revisions concurrently and stop at the page target',async()=>{
  const rows=Array.from({length:40},(_,i)=>({id:String(i),eventId:'rev-'+i,title:'Listing '+i}));
  const ids=[],checkedByExtra=[];
  let active=0,peak=0,released=0;
  const classify=async (_condition,_text,{eventId})=>{
    peak=Math.max(peak,++active);ids.push(eventId);
    await new Promise(resolve=>setImmediate(resolve));active--;
    // A single irrelevant listing shifts the pair boundary past the target.
    return {score:eventId==='rev-0'?.001:.8,cached:false};
  };
  const extra={info:{model:'deberta'},classify(...args){checkedByExtra.push(args[2].eventId);return classify(...args);},dispose(){released++;}};
  const client={info:{model:'deberta'},classify,startSearchWorker:()=>extra,dispose(){}};
  const {ui}=fixture({rows,client});
  await ui.submit('meat');
  assert.equal(peak,2);assert(checkedByExtra.length>0);assert.equal(released,1);
  assert.equal(ui.pagination().matches,24);assert.equal(ui.pagination().reviewed,25);
  assert.deepEqual(new Set(ids),new Set(rows.slice(0,25).map(item=>item.eventId)));
  assert.equal(ids.length,49);assert.equal(ui.scoreFor(rows[0]),undefined);
});

test('failed auxiliary inference retries the listing on the main worker',async()=>{
  let failures=0;
  const rows=Array.from({length:27},(_,i)=>({id:String(i),title:'Listing '+i}));
  const extra={info:{model:'deberta'},classify(){failures++;throw Error('Worker lost');},dispose(){}};
  const client={info:{model:'deberta'},classify:async()=>({score:.8}),startSearchWorker:()=>extra,dispose(){}};
  const {ui,field}=fixture({rows,client});
  await ui.submit('meat');assert.equal(failures,1);assert.equal(ui.pagination().matches,24);
  assert.equal(field('ai-error').textContent,'');
});

test('cache hits never start a second model and changing strictness reveals every eligible score',async()=>{
  let starts=0,calls=0;
  const rows=Array.from({length:32},(_,i)=>({id:String(i),eventId:String(i),title:'Listing '+i}));
  const client={info:{model:'deberta'},async classify(condition,_text,{eventId}){
    calls++;return {score:condition.startsWith('This item')?(eventId==='0'?.04:.001):1,cached:true};
  },startSearchWorker(){starts++;},dispose(){}};
  const {ui,field}=fixture({rows,client});await ui.submit('meat');
  assert.equal(starts,0);assert.equal(calls,33);assert.equal(ui.pagination().matches,0);
  field('ai-threshold').value='0.1';field('ai-threshold').onchange();
  assert.equal(calls,33);assert.equal(ui.pagination().matches,1);assert.equal(ui.scoreFor(rows[0]),.2);
});

test('cancelling parallel review releases its worker and discards both pending revisions',async()=>{
  const rows=Array.from({length:32},(_,i)=>({id:String(i),eventId:String(i),title:'Listing '+i}));
  let unblock,started,disposed=0;
  const ready=new Promise(resolve=>{started=resolve;});
  const extra={info:{model:'deberta'},classify:async(_condition,_text,{signal})=>{
    started(signal);return new Promise(resolve=>{unblock=()=>resolve({score:.9});});
  },dispose(){disposed++;}};
  const client={info:{model:'deberta'},async classify(){return {score:.9};},startSearchWorker:()=>extra,dispose(){}};
  const {ui}=fixture({rows,client});
  const run=ui.submit('meat'),signal=await ready;
  ui.stop();assert(signal.aborted);unblock();await run;
  assert.equal(disposed,1);assert.equal(ui.query(),'');assert.equal(ui.pagination().reviewed,0);
});

test('the Home worker pair honors the review limit and stays idle for cached passes',async()=>{
  const rows=Array.from({length:250},(_,i)=>({id:String(i),title:'Listing '+i}));
  for(const cached of [false,true]){
    let starts=0,active=0,peak=0;
    const classify=async()=>{peak=Math.max(peak,++active);await new Promise(resolve=>setImmediate(resolve));active--;return {score:.01,cached};};
    const client={info:{model:'deberta'},classify,dispose(){},startSearchWorker(){starts++;return {info:{model:'deberta'},classify,dispose(){}};}};
    const {ui}=fixture({rows,client,homeFeed:{enabled:true,prompt:'Handmade bowls'}});await ui.submit('');
    assert.equal(ui.pagination().reviewed,240);assert.equal(ui.pagination().matches,0);
    assert.equal(starts,cached?0:1);assert.equal(peak,cached?1:2);
  }
});

test('a relaxed Home cutoff completes deferred conditions before showing a listing',async()=>{
  const {DEFAULT_HOME_FEED_PROMPT}=await import('../src/home-feed.ts');
  const rows=[{id:'drug',title:'Example product',tags:['category']},{id:'ordinary',title:'Ordinary item'}];
  const calls=[];
  const client={info:{model:'deberta'},dispose(){},async classify(condition,text){
    calls.push([condition,text]);
    if(condition.includes('useful item'))return {score:.4};
    if(condition.includes('prescription medicines')&&text==='Example product\ncategory')return {score:.95};
    if(condition==='This product is a drug.')return {score:.99};
    return {score:0};
  }};
  const {ui,field}=fixture({rows,client,homeFeed:{enabled:true,prompt:DEFAULT_HOME_FEED_PROMPT}});
  await ui.submit('');assert.equal(calls.length,2);assert.equal(ui.pagination().matches,0);
  field('ai-threshold').value='.3';field('ai-threshold').onchange();await ui.submit('');
  assert.deepEqual(rows.filter(ui.isVisible).map(r=>r.id),['ordinary']);assert.equal(ui.scoreFor(rows[1]),.4);
  assert(calls.some(([q,t])=>q==='This product is a drug.'&&t==='Example product\ncategory'));
});

test('suggested Home reviews across sellers and counts only the current side, even after an exhausted review budget', async()=>{
  const offers=Array.from({length:260},(_,i)=>({id:'o'+i,author:i<240?'A':i<250?'B':'C',title:'Offer',side:'offer'}));
  const request={id:'wanted',author:'D',title:'Wanted desk',side:'request'};
  const seen=[];
  const client={info:{model:'deberta'},async classify(_,text,{eventId}){seen.push(eventId);return {score:text.includes('Wanted desk')?.9:.01};},dispose(){}};
  const rows=offers.map(l=>({...l,eventId:l.id}));
  const {ui,field,setRows}=fixture({rows,client,homeFeed:{enabled:true,prompt:'Useful listings'}});
  field('sort').value='suggested';
  await ui.submit('');
  assert.deepEqual(seen.slice(0,6),['o0','o240','o250','o1','o241','o251']);
  assert.equal(ui.pagination().reviewed,240);
  setRows([]);
  assert.equal(field('ai-summary-text').textContent,'0 matches · 0 checked');
  setRows([{...request,eventId:request.id}]);
  await until(()=>ui.pagination().reviewed===1);
  assert.equal(field('ai-summary-text').textContent,'1 match · 1 checked');
  field('search-mode').value='text';ui.stop();
});

test('All results survives queries and reloads and AI selected resumes the submitted query',async()=>{
  const storage=memoryStorage({[AI_MODE_STORAGE_KEY]:'on'});
  const first=fixture({storage,query:'bicycle'});
  await first.ui.submit('bicycle');
  await setView(first.field,'all');
  await first.ui.submit('garden');
  assert.equal(first.ui.showingAll(),true);
  assert.equal(first.ui.query(),'garden');
  const next=fixture({storage,mode:'text',autoPrepare:true});
  await next.ui.ready;
  await next.ui.submit('garden');
  assert.equal(next.field('result-view').textContent,'Show AI selected');
  assert.equal(next.calls.length,0);
  next.field('search').value='unsubmitted edit';
  await setView(next.field,'ai');
  assert.equal(next.ui.query(),'garden');
  assert.equal(next.field('search').value,'unsubmitted edit');
  assert(next.calls.some(call=>call[0]==='load'));
  assert.equal(storage.getItem('market-result-view'),'ai');
});

test('Home keeps unreviewed listings on screen until its first run has finished',async()=>{
  const rows=[{id:'wanted',title:'Wanted item'},{id:'other',title:'Other item'}];
  let release;const held=new Promise(resolve=>{release=resolve;});
  const client={info:{model:'deberta'},dispose(){},async classify(condition,text){await held;return {score:text.startsWith('Wanted')?.9:0};}};
  const {ui}=fixture({rows,client,homeFeed:{enabled:true,prompt:'wanted items'}});
  const run=ui.submit('');
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(ui.homeActive(),true);
  assert.deepEqual(rows.filter(ui.isVisible).map(row=>row.id),['wanted','other']);
  release();await run;
  assert.deepEqual(rows.filter(ui.isVisible).map(row=>row.id),['wanted']);
});

test('switching from Show all to Show AI selected enters searching before rendering and empty Home pass stays unsettled',async()=>{
  let release;const held=new Promise(resolve=>{release=resolve;});
  const phases=[];
  const client={info:{model:'deberta'},dispose(){},async classify(){await held;return {score:.9};}};
  let harness;
  harness=fixture({rows:[],client,homeFeed:{enabled:true,prompt:'Useful things'},onRender:()=>{if(harness)phases.push(harness.ui.searching());}});
  // An empty initial Home pass with 0 candidates must not mark Home settled and hide arriving listings.
  await harness.ui.submit('');
  const arriving={id:'bike',title:'City bike'};
  harness.setRows([arriving]);
  assert.equal(harness.ui.isVisible(arriving),true);
  // Toggling from Show all back to AI selected starts searching before onChange renders.
  setView(harness.field,'all');
  phases.length=0;
  const resuming=setView(harness.field,'ai');
  assert.equal(phases[0],true,'first render after switching to AI selected is already searching');
  release();await resuming;
  harness.field('search-mode').value='text';harness.ui.stop();
});

test('work-stealing keeps fast workers busy while another worker reviews a slow listing, and prioritization orders review',async()=>{
  let releaseSlow;const slowHeld=new Promise(resolve=>{releaseSlow=resolve;});
  const rows=Array.from({length:12},(_,i)=>({id:String(i),eventId:'ev-'+i,title:i===11?'Target violin':'Item '+i}));
  const seen=[];let fastCompletedWhileSlowBusy=0,slowActive=false;
  const extra={
    info:{model:'deberta'},
    async classify(_cond,_text,{eventId}){
      seen.push(eventId);
      if(slowActive)fastCompletedWhileSlowBusy++;
      await new Promise(resolve=>setImmediate(resolve));
      return {score:eventId==='ev-11'?.9:.01,cached:false};
    },
    dispose(){},
  };
  const client={
    info:{model:'deberta'},
    async classify(_cond,_text,{eventId}){
      seen.push(eventId);
      if(eventId==='ev-0'){slowActive=true;await slowHeld;slowActive=false;return {score:.01,cached:false};}
      await new Promise(resolve=>setImmediate(resolve));
      return {score:eventId==='ev-11'?.9:.01,cached:false};
    },
    startSearchWorkers:()=>[extra],
    dispose(){},
  };
  const {ui}=fixture({
    rows,client,
    prioritizeCandidates:(_q,list)=>[...list].sort((a,b)=>Number(b.id==='11')-Number(a.id==='11')),
  });
  const run=ui.submit('instruments');
  await until(()=>fastCompletedWhileSlowBusy>=4);
  assert.equal(seen[0],'ev-11','prioritized candidate is reviewed first');
  assert(fastCompletedWhileSlowBusy>=4,'fast worker kept stealing work while slow worker was blocked');
  releaseSlow();await run;
  assert.equal(ui.pagination().reviewed,12);assert.equal(ui.pagination().matches,1);
});

test('leaving Home waits for the current auxiliary call and schedules no further work', {timeout:3000}, async()=>{
  let visible=true, releaseAux, running=false, returnedWhileBusy=false, disposed=0, hiddenCalls=0
  const rows=Array.from({length:32},(_,i)=>({id:String(i),eventId:String(i),title:'Listing '+i}))
  const result={score:.9,cached:false}
  const client={info:{model:'deberta'},async classify(){
    if(!visible) hiddenCalls++
    await new Promise(resolve=>setImmediate(resolve))
    return result
  },startSearchWorkers:()=>[{
    info:{model:'deberta'},async classify(){
      running=true
      await new Promise(resolve=>{releaseAux=resolve})
      running=false
      return result
    },dispose(){disposed++;returnedWhileBusy=running}
  }],dispose(){}}
  const {ui}=fixture({rows,client,homeFeed:{enabled:true,prompt:'Useful things'},isHomeVisible:()=>visible})
  const run=ui.submit('')
  await until(()=>running)
  visible=false
  ui.viewChanged()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(disposed,0)
  releaseAux()
  await run
  assert.equal(disposed,1)
  assert.equal(returnedWhileBusy,false)
  assert.equal(hiddenCalls,0)
})
