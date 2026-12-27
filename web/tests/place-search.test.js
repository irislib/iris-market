import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaceSearch} from '../src/places/search.ts';

test('offline public city catalog remains searchable without location or provider calls',async()=>{
  let calls=0;const search=createPlaceSearch({source:{async search(){calls++;throw new Error('Offline');}}});
  assert.deepEqual(await search.search('H'),[]);assert.equal(calls,0);
  const matches=await search.search('Helsinki');assert.ok(matches.some(place=>place.name==='Helsinki'));
  assert.ok(matches.every(place=>Number.isFinite(place.lat)&&Number.isFinite(place.lng)));
  await search.close();assert.deepEqual(await search.search('Helsinki'),[]);
});
test('catalog query is bounded and successful street/POI results are retained',async()=>{
  let input,limit;const result={name:'Synthetic street',displayName:'Synthetic street',lat:60,lng:24,type:'street',class:'highway'};
  const search=createPlaceSearch({source:{async search(q,n){input=q;limit=n;return[result];}}});
  assert.deepEqual(await search.search('x'.repeat(200)),[result]);assert.equal(input.length,160);assert.equal(limit,8);await search.close();
});
test('slow catalog falls back without accepting late results after closing',async()=>{
  let finish;const search=createPlaceSearch({timeoutMs:5,source:{search:()=>new Promise(resolve=>{finish=resolve;})}});
  const result=await search.search('Helsinki');assert.ok(result.some(place=>place.name==='Helsinki'));await search.close();finish([]);
});

test('failed catalog with no bundled match rejects instead of reporting no matches',async()=>{
  const failure=new Error('Catalog download failed');
  const search=createPlaceSearch({source:{async search(){throw failure;}}});
  await assert.rejects(search.search('Synthetic absent place'),error=>error===failure);
  await search.close();
});
test('timed out catalog with no bundled match rejects but successful empty search is empty',async()=>{
  const slow=createPlaceSearch({timeoutMs:5,source:{search:()=>new Promise(()=>{})}});
  await assert.rejects(slow.search('Synthetic absent place'),/Place search unavailable/);await slow.close();
  const empty=createPlaceSearch({source:{async search(){return[];}}});
  assert.deepEqual(await empty.search('Synthetic absent place'),[]);await empty.close();
});
test('record cache shares failure, preserves it, and retries on the next lookup',async()=>{
  const {createAsyncCache}=await import('../src/places/asyncCache.ts');
  let calls=0;const failure=new Error('Record unavailable');
  const read=createAsyncCache(async()=>{calls++;if(calls===1)throw failure;return 'record';},key=>key);
  const first=read('cid');assert.equal(read('cid'),first);
  await assert.rejects(first,error=>error===failure);
  assert.equal(await read('cid'),'record');assert.equal(calls,2);
});

test('index term download failures remain observable despite index library error swallowing',async()=>{
  const {createMapPlaceSearchSource}=await import('../src/places/index.ts');
  const {default:manifest}=await import('../src/places/manifest.json',{with:{type:'json'}});
  const failure=new Error('Catalog block download failed');
  const source=createMapPlaceSearchSource(manifest,{store:{async get(){throw failure;},async has(){return false;},async put(){return false;},async delete(){return false;}}});
  await assert.rejects(source.search('Synthetic absent place',8),error=>error===failure);
});

test('place search reads legacy and versioned encrypted address data', async () => {
  const {HashTree, MemoryStore, toHex} = await import('@hashtree/core');
  const {createMapPlaceSearchSource} = await import('../src/places/index.ts');
  const {default: manifest} = await import('../src/places/manifest.json', {with: {type: 'json'}});
  const store = new MemoryStore();
  const source = createMapPlaceSearchSource(manifest, {store});
  const data = new TextEncoder().encode(JSON.stringify({
    kind: 'iris-maps-street-address-sidecar', points: [{n: '17', lat: 60.1, lng: 24.9}],
  }));
  for (const mode of ['legacy-chk', undefined, 'rnd-v1']) {
    const writer = new HashTree({store, encryptionMode: mode});
    const {cid} = await writer.putFile(data);
    if (mode === 'legacy-chk') assert.equal(cid.key.length, 32);
    else {
      assert.equal(cid.key.length, 33);
      assert.equal(cid.key[0], mode === 'rnd-v1' ? 2 : 1);
    }
    const street = {name: 'Test Street', lat: 60, lng: 24, addressRef: {
      kind: 'street-address-points-v1', cid: {hash: toHex(cid.hash), key: toHex(cid.key)},
    }};
    const [address] = await source.resolveAddress(street, '17');
    assert.deepEqual([address.name, address.lat, address.lng], ['Test Street 17', 60.1, 24.9]);
  }
});

test('place catalog rejects malformed and unknown object keys', async () => {
  const {deserializeCid} = await import('../src/places/index.ts');
  const hash = 'ab'.repeat(32);
  for (const key of ['ab'.repeat(32) + '0', 'zz'.repeat(32), 'ff' + 'ab'.repeat(32)]) {
    assert.throws(() => deserializeCid({hash, key}));
  }
});

test('a station is found by its kind, in the language people type it, and says that it is one',async()=>{
  const {findPlace}=await import('../src/places/address.ts');
  const at=(name,type,lng,lat,aliases)=>({name,displayName:name,class:'amenity',type,lng,lat,aliases});
  const main=at('Helsinki','station',24.941,60.172,['Helsingfors','Helsinki Central Railway Station']),pasila=at('Pasila','station',24.933,60.198,['Pasila railway station']),tram=at('Takomotie','station',24.87,60.217,['Smedjevägen']);
  const metro=at('Kamppi','subway',24.93,60.168,['Kamppi metro station','Кампи']),quarter={...at('Kamppi','suburb',24.931,60.167),class:'place'};
  const asked=[],places=async(text,limit)=>{asked.push([text,limit]);return text==='station, Helsinki'?[tram,pasila,metro,main]:text==='Kamppi'?[quarter,metro]:[];};
  const names=async text=>(await findPlace(text,{places})).map(place=>place.name);
  for(const text of ['Helsingin rautatieasema','Helsinki central station','päärautatieasema, Helsinki'])assert.deepEqual(await names(text),['Helsinki Central Railway Station'],text);
  assert.deepEqual(await names('Helsinki railway station'),['Helsinki Central Railway Station','Pasila railway station'],'nearest first, and no trams');
  assert.deepEqual(await names('Helsinki metro station'),['Kamppi metro station']);
  assert.deepEqual(await names('Kamppi'),['Kamppi','Kamppi metro station'],'two rows that can be told apart');
  assert.ok(asked.some(([text,limit])=>text==='station, Helsinki'&&limit>=80));
});
test('a place near the other end of the trip comes before better known ones far away',async()=>{
  const {findPlace}=await import('../src/places/address.ts');
  const at=(name,cls,type,lng,lat,aliases)=>({id:name+lng,name,displayName:name,class:cls,type,lng,lat,aliases});
  const tokyo=at('Haneda','place','island',139.78,35.55,['Airport']),vantaa=at('Helsinki-Vantaan lentoasema','aeroway','international',24.95,60.32,['Helsinki Airport']);
  const road=at('Airport Road','highway','minor',24.96,60.31),city=at('Tampere','place','city',23.76,61.5),lane=at('Tampere Street','highway','minor',24.94,60.17);
  const asked=[],places=async text=>{asked.push(text);return {Airport:[tokyo],'Airport, Vantaa':[road,vantaa],Tampere:[city],'Tampere, Vantaa':[lane]}[text]??[];};
  // One map square that names the towns around.
  const n=2**8,towns=[['Vantaa',25.04,60.29],['Espoo',24.65,60.2]],spot=([,lng,lat])=>[(lng+180)/360*n,(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n];
  const readTile=async({x,y})=>({layers:{place:{length:towns.length,feature:i=>({extent:4096,properties:{name:towns[i][0],class:'town'},loadGeometry:()=>[[{x:(spot(towns[i])[0]-x)*4096,y:(spot(towns[i])[1]-y)*4096}]]})}}});
  const names=async(text,near)=>(await findPlace(text,{places,readTile,near})).map(place=>place.name);
  assert.deepEqual(await names('Airport',[24.9,60.2]),['Helsinki-Vantaan lentoasema','Haneda','Airport Road']);
  // The town that was typed says where, although the airport is in the next one.
  assert.deepEqual(await names('Helsinki Airport'),['Helsinki-Vantaan lentoasema','Airport Road']);
  assert.ok(asked.includes('Airport, Espoo'));
  assert.deepEqual(await names('Tampere',[24.9,60.2]),['Tampere'],'a town by its own name is that town');
  assert.deepEqual(await names('Airport'),['Haneda'],'nothing says where');
  // Of what only sounds alike, a town far away is worth a line, and nothing else once there is something here.
  const kobe=at('Kobe','place','island',135.22,34.64),portland=at('Portland','place','city',-122.67,45.52),bay=at('Harbour','natural','bay',24.96,60.16);
  const port=async near=>(await findPlace('Port',{places:async text=>text==='Port'?[kobe,portland,bay]:[],readTile,near})).map(place=>place.name);
  assert.deepEqual(await port([24.9,60.2]),['Harbour','Portland']);assert.deepEqual(await port(),['Portland','Kobe','Harbour']);
  assert.deepEqual((await findPlace('Airport',{places})).map(place=>place.name),['Haneda'],'without a map');
});
