import test from 'node:test';
import assert from 'node:assert/strict';
import { ListingWindow, justPosted, setupListingGrid } from '../src/listing-grid.ts';
const items = n => Array.from({length:n}, (_,id) => ({id:String(id),title:String(id)}));
test('what somebody just posted comes first for them, also when the cards before it keep their places',()=>{
  const old=[{id:'a',author:'x',createdAt:990},{id:'b',author:'me',createdAt:100}],posted={id:'c',author:'me',createdAt:950};
  const rows=(view,items,owner='me')=>view.update(items,'home',false,item=>justPosted(item,owner,1000)).map(l=>l.id).join('');
  const view=new ListingWindow();assert.equal(rows(view,old),'ab');view.pin(2);
  assert.equal(rows(view,[...old,posted]),'cab');assert.equal(rows(view,[...old,posted]),'cab','it stays there');
  assert.equal(rows(new ListingWindow(),[...old,posted]),'cab');
  assert.equal(rows(new ListingWindow(),[...old,posted],'other'),'abc');assert.equal(rows(new ListingWindow(),[...old,posted],null),'abc');
});
function streamingGrid(t, loadOlder, olderState=()=>({hasMore:true})) {
  const saved=Object.getOwnPropertyDescriptor(globalThis,'window');
  globalThis.window={scrollY:0,addEventListener(){},removeEventListener(){}};
  const grid={children:[],setAttribute(){},insertBefore(node,anchor){node.remove();this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,node);}};
  const button={},controls={},status={};
  const view=setupListingGrid({grid,controls,button,status,cardKey:item=>item.id,olderState,loadOlder,
    makeCard:()=>({dataset:{},remove(){const index=grid.children.indexOf(this);if(index>=0)grid.children.splice(index,1);}})});
  t.after(()=>{view.dispose();if(saved)Object.defineProperty(globalThis,'window',saved);else delete globalThis.window;});
  return {grid,button,controls,status,view};
}
test('removing a saved listing leaves neighboring cards attached', t => {
  const {grid, view} = streamingGrid(t, async () => {});
  const rows = items(4);
  view.update(rows, 'saved');
  const original = [...grid.children];
  const insert = t.mock.method(grid, 'insertBefore');
  view.update(rows.filter(row => row.id !== '1'), 'saved');
  assert.equal(insert.mock.callCount(), 0);
  assert.deepEqual(grid.children, [original[0], original[2], original[3]]);
});
test('existing listings retain an ordinary load-more control after a remote failure',async t=>{
  let requests=0;const remote={hasMore:false,error:'A server is unavailable'};
  const {grid,button,status,controls,view}=streamingGrid(t,async()=>{requests++;},()=>remote);
  view.update(items(3),'profile');assert.equal(grid.children.length,3);assert.equal(controls.hidden,false);assert.equal(button.hidden,false);assert.equal(button.textContent,'Load more');assert.equal(status.textContent,'3 listings shown');
  await button.onclick();assert.equal(requests,1,'an explicit retry remains available');assert.equal(button.textContent,'Try again');assert.equal(status.textContent,'Could not load listings.');
});
test('an empty failed feed offers a concise retry, and arriving listings immediately replace the error',t=>{
  const {button,status,view}=streamingGrid(t,async()=>{},()=>({hasMore:false,error:'Offline'}));
  view.update([],'profile');assert.equal(button.textContent,'Try again');assert.equal(status.textContent,'Could not load listings.');
  view.update(items(1),'profile');assert.equal(button.textContent,'Load more');assert.equal(status.textContent,'1 listing shown');
});
test('a new search suppresses an older load error while results are pending',t=>{
  const remote={hasMore:true,error:'Offline',loading:false};
  const {status,button,view}=streamingGrid(t,async()=>{},()=>remote);
  view.update([],'food');
  assert.equal(status.textContent,'Could not load listings.');
  remote.loading=true;
  view.update([],'medicine');
  assert.equal(status.textContent,'');
  assert.equal(button.textContent,'Loading…');
});
test('an unfinished literal search owns the empty state until a reply confirms the result',t=>{
  const remote={hasMore:true,loading:true,error:'Older history timed out',emptyPending:'Searching listings…',emptyError:'Search incomplete.',emptyMore:'Search further'};
  const {status,button,controls,view}=streamingGrid(t,async()=>{},()=>remote);
  view.update([],'anime');assert.equal(view.ownsEmptyState(),true);assert.equal(controls.hidden,false);assert.equal(status.textContent,'Searching listings…');
  remote.loading=false;view.update([],'anime');assert.equal(view.ownsEmptyState(),true);assert.equal(status.textContent,'Search incomplete.');assert.equal(button.textContent,'Try again');
  remote.error='';view.update([],'anime');assert.equal(view.ownsEmptyState(),false,'the page says that nothing matched');assert.equal(controls.hidden,false);assert.equal(status.textContent,'');assert.equal(button.textContent,'Search further');
  remote.hasMore=false;view.update([],'anime');assert.equal(view.ownsEmptyState(),false);assert.equal(controls.hidden,true);
});
test('an empty browse feed hides pagination controls when the page empty state is active',t=>{
  const {controls,view}=streamingGrid(t,async()=>{},()=>({hasMore:true,loading:false}));
  view.update([],'home');
  assert.equal(view.ownsEmptyState(),false);
  assert.equal(controls.hidden,true);
});
test('the next window displays every arriving match before loading finishes',async t=>{
  let finish,requests=0;
  const {grid,button,view}=streamingGrid(t,()=>{requests++;return new Promise(resolve=>{finish=resolve;});});
  view.update(items(24),'search');
  const first=grid.children[0],pending=button.onclick();
  view.update(items(25),'search');
  assert.equal(grid.children.length,25,'first new match appears while the source is still busy');
  view.update(items(31),'search');
  assert.equal(grid.children.length,31);
  assert.equal(grid.children[0],first,'existing cards retain their DOM and position');
  assert.equal(button.disabled,true);
  finish();await pending;
  view.update(items(80),'search');
  assert.equal(grid.children.length,48,'completion does not reserve another page');
  assert.equal(requests,1);
});
test('an old load cannot block a new search or finish its loading state',async t=>{
  const finishes=[];
  const {grid,button,view}=streamingGrid(t,()=>new Promise(resolve=>finishes.push(resolve)));
  view.update(items(24),'first');const first=button.onclick();
  view.update(items(24),'second');
  assert.equal(button.disabled,false,'changing search detaches the previous load');
  const second=button.onclick();
  finishes[0]();await first;
  assert.equal(button.disabled,true,'the old completion cannot finish the new request');
  view.update(items(26),'second');assert.equal(grid.children.length,26);
  finishes[1]();await second;
  assert.equal(button.disabled,false);
});
test('initial window is bounded; load more retains the first page despite new rankings', () => {
  const view = new ListingWindow(24), all = items(80);
  assert.equal(view.update(all,'all').length,24);
  view.more();
  const next = view.update([...all].reverse(),'all');
  assert.deepEqual(next.slice(0,24),all.slice(0,24));
  assert.equal(next.length,48);
  assert.equal(new Set(next.map(x=>x.id)).size,48);
});
test('live updates replace values, remove sold items and append without moving surviving cards', () => {
  const view = new ListingWindow(3), all = items(4);
  view.update(all,'all'); view.pin();
  assert.deepEqual(view.update([{id:'new'}, {...all[2],title:'updated'},all[0],all[3]],'all').map(x=>x.id),['0','2','new']);
  assert.equal(view.update([{id:'new'}, {...all[2],title:'updated'},all[0],all[3]],'all')[1].title,'updated');
});
test('filter or sort change resets pagination; unpinned initial inventory can settle into ranking', () => {
  const view = new ListingWindow(2), all = items(6);
  view.update(all,'all');
  assert.deepEqual(view.update([...all].reverse(),'all').map(x=>x.id),['5','4']);
  view.more(); assert.equal(view.update(all,'all').length,4);
  assert.deepEqual(view.update(all,'search').map(x=>x.id),['0','1']);
  assert.equal(view.pinned,false);
});
test('duplicate coordinates never create duplicate cards', () => {
  const view = new ListingWindow(2);
  assert.deepEqual(view.update([{id:'a',title:'old'},{id:'a',title:'new'},{id:'b'}],'all'),[{id:'a',title:'new'},{id:'b'}]);
});

test('visible cards stay pinned while below-viewport cards reorder, and infinite scroll continues once scrolled', t => {
  const saved = Object.fromEntries(['window','document','IntersectionObserver'].map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  t.after(() => { for (const [key,descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key]; } });
  let intersect, onScroll, observations = 0, historyRequests = 0;
  globalThis.window = {scrollY:0,innerHeight:600,addEventListener:(_,callback)=>{onScroll=callback;},removeEventListener:()=>{}};
  globalThis.document = {querySelector:()=>null};
  globalThis.IntersectionObserver = class {
    constructor(callback) { intersect = callback; }
    observe() { observations++; }
    unobserve() {}
    disconnect() {}
  };
  const cardHeight = 300;
  const grid = {
    children:[], setAttribute() {},
    insertBefore(node,anchor) {
      node.remove();
      this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length,0,node);
    },
  };
  const button = {}, status = {}, controls = {};
  const view = setupListingGrid({
    grid,controls,button,status,cardKey:item=>item.id,
    makeCard:()=>{
      const node={
        dataset:{},
        getBoundingClientRect(){
          const index = grid.children.indexOf(node);
          const row = Math.floor(index / 2);
          return {top: row * cardHeight - window.scrollY, bottom: (row + 1) * cardHeight - window.scrollY, width: 300, height: cardHeight};
        },
        remove(){const i=grid.children.indexOf(node);if(i>=0)grid.children.splice(i,1);},
      };
      return node;
    },
    olderState:()=>({hasMore:true}),loadOlder:async()=>{historyRequests++;},
  });
  // Initial 24 cards: 4 cards (rows 0-1) are inside the 600px viewport, rest are below.
  view.update(items(24),'browse');
  intersect([{isIntersecting:true}]);
  assert.equal(historyRequests,0,'short or un-scrolled feed does not auto-load history');
  assert.equal(observations,0);
  assert.equal(button.hidden,false,'load more remains available before scrolling');

  // Higher-ranked items arrive while still at scrollY=0: viewport cards stay put, below-viewport cards reorder.
  const ranked = items(60).reverse();
  view.update(ranked,'browse');
  assert.deepEqual(grid.children.slice(0,4).map(n=>n.dataset.listingId),['0','1','2','3'],'visible viewport cards never reorder');
  assert.equal(grid.children[4].dataset.listingId,'59','below-viewport cards reorder into better ranking');
  assert.equal(grid.children.length,24);

  // Scrolling down pins newly revealed cards and enables continuous infinite scroll without a Load more button.
  window.scrollY=150;onScroll();
  assert.equal(observations,1);
  assert.equal(button.hidden,true,'Load more hides while infinite scroll is active');
  view.update(items(60),'browse');
  assert.deepEqual(grid.children.slice(0,6).map(n=>n.dataset.listingId),['0','1','2','3','59','58'],'scrolled-into-view row stays pinned');
  assert.equal(grid.children[6].dataset.listingId,'4','still-below-viewport cards may reorder');

  // Infinite scroll continues seamlessly beyond two batches.
  view.update(items(150),'browse');
  intersect([{isIntersecting:true}]);
  assert.equal(grid.children.length,48);
  intersect([{isIntersecting:true}]);
  assert.equal(grid.children.length,72);
  intersect([{isIntersecting:true}]);
  assert.equal(grid.children.length,96,'infinite scroll keeps loading past two batches');
  assert.equal(button.hidden,true);

  // Changing the view resets pagination and pinning.
  view.update(items(150),'new-search');
  assert.equal(grid.children.length,24);
  assert.equal(grid.children[0].dataset.listingId,'0');
  window.scrollY=150;onScroll();
  intersect([{isIntersecting:true}]);
  assert.equal(grid.children.length,48);
  view.dispose();
});

test('a sparse automatic remote batch pauses infinite scroll and surfaces Load more until new items arrive', async t => {
  const saved = Object.fromEntries(['window','document','IntersectionObserver'].map(key => [key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  t.after(() => { for (const [key,descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key]; } });
  let intersect, onScroll, requests = 0;
  globalThis.window = {scrollY:0,innerHeight:600,addEventListener:(_,callback)=>{onScroll=callback;},removeEventListener:()=>{}};
  globalThis.document = {querySelector:()=>null};
  globalThis.IntersectionObserver = class {
    constructor(callback) { intersect = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const grid = {children:[], setAttribute() {}, insertBefore(node,anchor){node.remove();this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,node);}};
  const button = {}, controls = {}, status = {};
  const view = setupListingGrid({
    grid,controls,button,status,cardKey:item=>item.id,
    makeCard:()=>{const node={dataset:{},remove(){const i=grid.children.indexOf(node);if(i>=0)grid.children.splice(i,1);}};return node;},
    olderState:()=>({hasMore:true}),
    loadOlder:async()=>{requests++;if(requests===2)view.update(items(26),'search');},
  });
  view.update(items(24),'search');
  window.scrollY=150;onScroll();
  assert.equal(button.hidden,true);
  intersect([{isIntersecting:true}]);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(requests,1);
  assert.equal(button.hidden,false,'empty automatic batch pauses auto-scroll and shows Load more');
  assert.match(status.textContent,/No new listings/);
  intersect([{isIntersecting:true}]);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(requests,1,'paused auto-scroll does not loop automatically');
  await button.onclick();
  assert.equal(requests,2);
  assert.equal(grid.children.length,26);
  assert.equal(button.hidden,true,'finding new items re-enables infinite scroll');
  view.dispose();
});

test('replacing a changed card leaves sibling cards untouched in the DOM', t => {
  let revision = 0;
  const rows = items(4);
  const saved = Object.getOwnPropertyDescriptor(globalThis,'window');
  globalThis.window={scrollY:0,addEventListener(){},removeEventListener(){}};
  const grid={children:[],setAttribute(){},insertBefore(node,anchor){node.remove();this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,node);}};
  const view=setupListingGrid({grid,controls:{},button:{},status:{},
    cardKey:item=>`${item.id}:${item.id==='1'?revision:0}`,olderState:()=>({hasMore:false}),loadOlder:async()=>{},
    makeCard:()=>({dataset:{},remove(){const i=grid.children.indexOf(this);if(i>=0)grid.children.splice(i,1);}})});
  t.after(()=>{view.dispose();if(saved)Object.defineProperty(globalThis,'window',saved);else delete globalThis.window;});
  view.update(rows,'browse');
  const [n0, , n2, n3] = grid.children;
  const insert = t.mock.method(grid, 'insertBefore');
  revision = 1;
  view.update(rows,'browse');
  assert.equal(insert.mock.callCount(),1,'only the replaced card is inserted');
  assert.equal(grid.children[0],n0);
  assert.equal(grid.children[2],n2);
  assert.equal(grid.children[3],n3);
});

test('hidden grid geometry never falsely pins cards below the viewport', t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis,'window');
  globalThis.window={scrollY:0,innerHeight:600,addEventListener(){},removeEventListener(){}};
  let hiddenByCss = false;
  const grid={children:[],setAttribute(){},insertBefore(node,anchor){node.remove();this.children.splice(anchor?this.children.indexOf(anchor):this.children.length,0,node);}};
  const view=setupListingGrid({grid,controls:{},button:{},status:{},cardKey:item=>item.id,olderState:()=>({hasMore:false}),loadOlder:async()=>{},
    makeCard:()=>{
      const node={
        dataset:{},
        getBoundingClientRect(){
          if (hiddenByCss) return {top:0,bottom:0,width:0,height:0};
          const row=Math.floor(grid.children.indexOf(node)/2);
          return {top:row*300,bottom:(row+1)*300,width:300,height:300};
        },
        remove(){const i=grid.children.indexOf(node);if(i>=0)grid.children.splice(i,1);},
      };
      return node;
    }});
  t.after(()=>{view.dispose();if(saved)Object.defineProperty(globalThis,'window',saved);else delete globalThis.window;});
  view.update(items(24),'browse');
  view.pin(); // pins 0..3
  hiddenByCss = true;
  view.setVisible(false);
  view.update(items(40).reverse(),'browse');
  assert.deepEqual(grid.children.slice(0,4).map(n=>n.dataset.listingId),['0','1','2','3'],'previously visible cards stay pinned');
  assert.equal(grid.children[4].dataset.listingId,'39','off-screen cards were not falsely pinned while hidden');
});

test('enabling For You immediately replaces ordinary cards with approved listings', t=>{
  const {grid,view}=streamingGrid(t,async()=>{},()=>({hasMore:false}));
  const rows=items(8);view.update(rows,'listings');view.pin();
  view.update([],'for-you');assert.equal(grid.children.length,0);
  view.update(rows.slice(2,3),'for-you');
  assert.deepEqual(grid.children.map(n=>n.dataset.listingId),[rows[2].id]);
  view.update(rows,'listings');assert.equal(grid.children.length,8);
})

test('For You spaces the approved sellers, including across a pinned page boundary', () => {
  const rows=['a1','a2','a3','a4','b1','b2','c1','c2'].map(id=>({id,author:id[0]}));
  const ids=rows=>rows.map(r=>r.id);
  const view=new ListingWindow(3);
  assert.deepEqual(ids(view.update(rows,'home',true)),['a1','b1','c1']);
  view.more();
  assert.deepEqual(ids(view.update(rows,'home',true)),['a1','b1','c1','a2','b2','c2']);
  view.more();
  assert.deepEqual(ids(view.update(rows,'home',true)),['a1','b1','c1','a2','b2','c2','a3','a4']);
  assert.deepEqual(ids(view.update(rows,'price')),['a1','a2','a3']);
});

test('late approvals can separate unseen repeats while cards already read keep their position', () => {
  const rows=['a1','a2','a3','a4','b1','b2','c1'].map(id=>({id,author:id[0]}));
  const view=new ListingWindow(10);
  view.update(rows.slice(0,4),'home',true);view.pin(1);
  assert.deepEqual(view.update(rows,'home',true).map(r=>r.id),['a1','b1','c1','a2','b2','a3','a4']);
  assert.deepEqual(view.update(rows.filter(r=>r.author!=='c'),'home',true).map(r=>r.id),['a1','b1','a2','b2','a3','a4']);
});

test('one click continues past duplicate pages, preserves cards, and stops at the first new listing',async t=>{
  let pages=0;
  const {grid,view,button}=streamingGrid(t,async()=>{if(++pages===2)view.update(items(2),'search');});
  view.update(items(1),'search');const first=grid.children[0];
  await button.onclick();
  assert.equal(pages,2);assert.equal(grid.children.length,2);assert.equal(first,grid.children[0]);
});

test('sparse pages give persistent feedback, bound work per click, and hide an exhausted control',async t=>{
  let pages=0;const remote={hasMore:true};
  const {view,button,status}=streamingGrid(t,async()=>{if(++pages===4)remote.hasMore=false;},()=>remote);
  view.update(items(1),'search');await button.onclick();
  assert.equal(pages,3);view.update(items(1),'search');
  assert.match(status.textContent,/No new listings/);
  await button.onclick();assert.equal(pages,4);assert.equal(button.hidden,true);
  assert.match(status.textContent,/No more listings/);
});

test('pending initial inventory suppresses zero until it settles and never hides arriving cards',t=>{
  const remote={hasMore:true,emptyLoading:true,emptyPending:'Searching listings…'};
  const {view,button,status}=streamingGrid(t,async()=>{},()=>remote);
  view.update([],'search');assert.equal(view.unresolved(),true);assert.equal(status.textContent,remote.emptyPending);
  view.update(items(2),'search');assert.equal(view.unresolved(),false);assert.equal(button.disabled,false);
  remote.emptyLoading=false;view.update([],'search');assert.equal(view.unresolved(),false);
});
