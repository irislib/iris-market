import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {runInNewContext} from 'node:vm'
import {build} from 'esbuild'
import {createOfflineShell} from '../src/offline-shell.ts'
import {keepCurrent,registerPwa} from '../src/pwa.ts'
import {loadsOnFirstUse} from '../scripts/vite-assets.ts'

const hash=text=>createHash('sha256').update(text).digest('hex')
const revision=hash('release one'),scope='https://example.com/mount/market/'
const bodies={'index.html':'<!doctype html><title>Market</title>','app.js':'export const app=true','chunks/map-A.js':'export const map=true'}
const assets=Object.entries(bodies).map(([path,text])=>({path,sha256:hash(text),bytes:Buffer.byteLength(text)}))
function memoryCaches(){
  const stores=new Map()
  return{stores,async open(name){if(!stores.has(name))stores.set(name,new Map());const store=stores.get(name);return{async put(url,response){store.set(url,response.clone())},async match(url){return store.get(url)?.clone()}}},async keys(){return [...stores.keys()]},async delete(name){return stores.delete(name)}}
}
const navigation=path=>({url:new URL(path,scope).href,method:'GET',mode:'navigate'})
// Static hosts serve the entry at its directory URL and redirect index.html there.
async function fetchAsset(request) {
  const path = new URL(request.url).pathname.slice(new URL(scope).pathname.length)
  if (path === 'index.html') throw new TypeError('Redirect rejected')
  return new Response(bodies[path || 'index.html'], {headers: {'Content-Type': path ? 'application/javascript' : 'text/html'}})
}

test('installs a verified release and serves routed pages and chunks completely offline',async()=>{
  const caches=memoryCaches();let online=true,calls=0
  const shell=createOfflineShell({scope,revision,assets,caches,fetch:async request=>{calls++;if(!online)throw new Error('offline');assert.equal(request.credentials,'omit');return fetchAsset(request)}})
  await shell.install();online=false
  for(const path of ['', 'saved','post','courier','settings/profile','orders/order123','orders/'+'a'.repeat(64)+'%3A4c926c9c-5445-4eb3-b390-8acefa21182e','messages','wallet']){
    const request=navigation(path);assert(shell.handles(request));assert.equal(await(await shell.respond(request)).text(),bodies['index.html'])
  }
  const chunk=new Request(new URL('chunks/map-A.js',scope));assert(shell.handles(chunk));assert.equal(await(await shell.respond(chunk)).text(),bodies['chunks/map-A.js'])
  assert.equal(calls,assets.length)
})

test('shell refuses private, external, API, uploaded and non-GET responses',()=>{
  const shell=createOfflineShell({scope,revision,assets,caches:memoryCaches(),fetch:fetchAsset})
  for(const path of ['api/orders','upload/document.pdf','invite','../private','unknown','settings/secret'])assert.equal(shell.handles(navigation(path)),false,path)
  for(const url of ['https://other.example/app.js',new URL('app.js?token=secret',scope),new URL('secret.key',scope)])assert.equal(shell.handles(new Request(url)),false)
  assert.equal(shell.handles(new Request(new URL('app.js',scope),{method:'POST',body:'private'})),false)
})

test('tampered or incomplete new releases do not replace the working offline release',async()=>{
  const caches=memoryCaches(),old=createOfflineShell({scope,revision,assets,caches,fetch:fetchAsset});await old.install()
  const changed=assets.map(asset=>asset.path==='app.js'?{...asset,sha256:hash('export const app=2222')}:asset)
  const next=createOfflineShell({scope,revision:hash('new'),assets:changed,caches,fetch:async request=>request.url.endsWith('app.js')?new Response('forged'):fetchAsset(request)})
  await assert.rejects(next.install(),/verification|bound/)
  assert.deepEqual(await caches.keys(),[old.name]);assert.equal(await(await old.respond(navigation('saved'))).text(),bodies['index.html'])
  const missing=createOfflineShell({scope,revision:hash('missing'),assets:changed,caches,fetch:async()=>new Response('missing',{status:404})})
  await assert.rejects(missing.install(),/unavailable/)
})

test('a new release downloads only what changed, and keeps the extras that somebody uses',async()=>{
  const map={path:'chunks/map-view.js',sha256:hash('export const view=1'),bytes:19},unused={path:'chunks/other.js',sha256:hash('unused'),bytes:6}
  const caches=memoryCaches(),serve=async request=>request.url.endsWith('map-view.js')?new Response('export const view=1'):fetchAsset(request)
  const old=createOfflineShell({scope,revision,assets,onDemand:[map,unused],caches,fetch:serve});await old.install()
  await old.respond(new Request(new URL(map.path,scope)))
  const app='export const app=3',asked=[]
  const next=createOfflineShell({scope,revision:hash('changed'),assets:assets.map(asset=>asset.path==='app.js'?{path:'app.js',sha256:hash(app),bytes:app.length}:asset),onDemand:[map,unused],caches,fetch:async request=>{asked.push(new URL(request.url).pathname.split('/').at(-1));return new Response(app)}})
  await next.install();await next.activate()
  assert.deepEqual(asked,['app.js'])
  const offline=async path=>(await next.respond(new Request(new URL(path,scope)))).text()
  assert.equal(await offline('app.js'),app);assert.equal(await offline('chunks/map-A.js'),bodies['chunks/map-A.js']);assert.equal(await offline(map.path),'export const view=1')
  assert.deepEqual(asked,['app.js'])
})

test('every page is saved with its release, only large extras wait for their first use',()=>{
  for(const page of ['orders-ui','wallet-ui','account-ui','composer','listing-page','escrow-trade-ui','cashu-ts.es','sdk','shipment','handoff-image','profile-ui','courier'])assert.equal(loadsOnFirstUse(`chunks/${page}-Ab12.js`),false,page)
  for(const extra of ['chunks/maplibre-gl-Ab12.js','maplibre-gl-worker.mjs','topic-vectors.bin'])assert.equal(loadsOnFirstUse(extra),true,extra)
})

test('a page that is still open keeps getting the files of its own release',async()=>{
  const serve=(path,text)=>async request=>new URL(request.url).pathname.endsWith(path)?new Response(text):fetchAsset(request),caches=memoryCaches()
  const release=(name,file,text)=>createOfflineShell({scope,revision:hash(name),assets:[...assets.slice(0,2),{path:file,sha256:hash(text),bytes:text.length}],caches,fetch:async request=>{if(gone.has(request.url))return new Response('not found',{status:404});return serve(file,text)(request)}})
  const gone=new Set(),first=release('1','chunks/orders-1.js','one'),second=release('2','chunks/orders-2.js','two'),third=release('3','chunks/orders-3.js','three')
  await first.install();await first.activate();await second.install();await second.activate()
  gone.add(new URL('chunks/orders-1.js',scope).href)
  const earlier=new Request(new URL('chunks/orders-1.js',scope));assert(second.handles(earlier));assert.equal(await(await second.respond(earlier)).text(),'one')
  assert.equal(await(await second.respond(new Request(new URL('chunks/orders-2.js',scope)))).text(),'two')
  await third.install();await third.activate();assert.deepEqual(await caches.keys(),[second.name,third.name],'one earlier release is enough')
  assert.equal((await third.respond(earlier)).status,404,'the page then says that a part is missing')
})

test('activation retires only old releases from the same mount, preserving private stores and other apps',async()=>{
  const caches=memoryCaches();await createOfflineShell({scope,revision:hash('older'),assets,caches,fetch:fetchAsset}).install()
  const old=createOfflineShell({scope,revision,assets,caches,fetch:fetchAsset});await old.install()
  await caches.open('private-vault');await caches.open(`iris-market-shell:https://example.com/other/:${revision}`)
  const next=createOfflineShell({scope,revision:hash('next'),assets,caches,fetch:fetchAsset});await next.install();await next.activate()
  assert.deepEqual((await caches.keys()).sort(),['private-vault',`iris-market-shell:https://example.com/other/:${revision}`,old.name,next.name].sort())
})

test('a new worker takes over at once and claims open pages after retiring older caches',async()=>{
  const workerPath=fileURLToPath(new URL('../src/service-worker.ts',import.meta.url))
  const current=hash('next'),caches=memoryCaches(),listeners=new Map(),claims=[]
  const cacheKey=version=>`iris-market-shell:${scope}:${version}`
  await caches.open(cacheKey(hash('older')));await caches.open(cacheKey(revision));await caches.open(cacheKey(current))
  const {outputFiles}=await build({entryPoints:[workerPath],bundle:true,write:false,format:'iife',
    define:{__MARKET_SHELL__:JSON.stringify(assets),__MARKET_REVISION__:JSON.stringify(current)}})
  let skipped=0
  const self={registration:{scope},caches,fetch:fetchAsset,skipWaiting:async()=>{skipped++},clients:{claim:async()=>claims.push(await caches.keys())},
    addEventListener:(type,fn)=>listeners.set(type,fn)}
  runInNewContext(outputFiles[0].text,{self,URL,Request,Response,Headers,Uint8Array,crypto,Number})
  let activation
  listeners.get('install')({waitUntil:work=>{activation=work}});await activation;assert.equal(skipped,1)
  listeners.get('activate')({waitUntil:work=>{activation=work}})
  await activation
  assert.deepEqual(claims,[[cacheKey(revision),cacheKey(current)]])
})

test('cache eviction uses network without persisting an unverified replacement',async()=>{
  const caches=memoryCaches(),shell=createOfflineShell({scope,revision,assets,caches,fetch:async()=>new Response('new network page')})
  assert.equal(await(await shell.respond(navigation('saved'))).text(),'new network page')
  assert.equal(caches.stores.get(shell.name).size,0)
})

test('invalid paths, hashes and unbounded releases are rejected before any download',()=>{
  const make=items=>createOfflineShell({scope,revision,assets:items,caches:memoryCaches(),fetch:fetchAsset})
  for(const path of ['../private','/app.js','https://evil.test/a','a//b','a?key=secret'])assert.throws(()=>make([...assets,{...assets[1],path}]),/Invalid/)
  assert.throws(()=>make([{...assets[0],bytes:25*1024*1024}]),/bound/)
  assert.throws(()=>make([{...assets[0],sha256:'bad'}]),/Invalid/)
})

function openPage(t,{controller={},browsing=true}={}){
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1_000_000})
  const page=new EventTarget(),target=new EventTarget(),serviceWorker=new EventTarget(),state={reloads:0,looked:0,browsing,busy:false}
  page.hidden=false;serviceWorker.controller=controller;serviceWorker.getRegistration=async()=>({update:async()=>{state.looked++}})
  keepCurrent({serviceWorker,page,target,browsing:()=>state.browsing,busy:()=>state.busy,reload:()=>state.reloads++})
  return Object.assign(state,{arrive:()=>serviceWorker.dispatchEvent(new Event('controllerchange')),touch:()=>target.dispatchEvent(new Event('pointerdown')),
    hide(hidden){page.hidden=hidden;page.dispatchEvent(new Event('visibilitychange'))},wait:minutes=>t.mock.timers.tick(minutes*60_000)})
}
test('a page nobody touched yet changes to the newest version by itself, once',t=>{
  const p=openPage(t);p.arrive();assert.equal(p.reloads,1);p.arrive();assert.equal(p.reloads,1)
})
test('the first visit does not load twice',t=>{
  const p=openPage(t,{controller:null});p.arrive();assert.equal(p.reloads,0);p.arrive();assert.equal(p.reloads,1)
})
test('a page in use changes only after it was out of sight for a while',t=>{
  const p=openPage(t);p.touch();p.arrive();p.wait(60);assert.equal(p.reloads,0,'never while somebody looks at it')
  p.hide(true);p.wait(10);p.hide(false);p.wait(60);assert.equal(p.reloads,0);p.hide(true);p.wait(29);assert.equal(p.reloads,0);p.wait(1);assert.equal(p.reloads,1)
})
test('an order, a payment or something typed is never loaded again',t=>{
  const p=openPage(t,{browsing:false});p.arrive();p.touch();p.hide(true);p.wait(300);p.hide(false);assert.equal(p.reloads,0)
  p.browsing=true;p.busy=true;p.hide(true);p.wait(300);p.hide(false);assert.equal(p.reloads,0);p.busy=false;p.hide(true);p.wait(30);assert.equal(p.reloads,1)
})
test('a page that stays open looks for a new version every hour, and when somebody comes back',async t=>{
  const p=openPage(t),settle=()=>new Promise(done=>setImmediate(done));p.wait(59);await settle();assert.equal(p.looked,0);p.wait(1);await settle();assert.equal(p.looked,1)
  p.hide(true);p.wait(120);await settle();assert.equal(p.looked,1,'not while nobody looks');p.hide(false);await settle();assert.equal(p.looked,2)
})

test('registration stays at the current deployment base',async()=>{
  const calls=[],serviceWorker={register:async(...args)=>{calls.push(args);return{scope:args[1].scope}}}
  const result=await registerPwa({serviceWorker,href:`${scope}index.html`})
  assert.equal(result.scope,'/mount/market/');assert.deepEqual(calls[0],[`${scope}sw.js`,{scope:'/mount/market/',type:'module',updateViaCache:'none'}])
  await registerPwa({serviceWorker,href:'http://untrusted.example/'});assert.equal(calls.length,1)
  assert.equal(await registerPwa({serviceWorker:{register:async()=>{throw new Error('private mode')}},href:scope}),null)
})

test('manifest has portable start/scope and opaque icons at installation sizes',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../manifest.webmanifest',import.meta.url),'utf8'))
  assert.equal(manifest.start_url,'./');assert.equal(manifest.scope,'./');assert.equal(manifest.display,'standalone')
  for(const size of [192,512]){
    const icon=manifest.icons.find(icon=>icon.sizes===`${size}x${size}`);assert(icon)
    const png=await readFile(new URL(`../${icon.src}`,import.meta.url));assert.equal(png.readUInt32BE(16),size);assert.equal(png.readUInt32BE(20),size);assert.equal(png[25],2)
  }
})
