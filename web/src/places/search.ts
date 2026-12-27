import {PMTiles} from 'pmtiles';
import {MapBlockCache} from '../map/cache.ts';
import {ArchiveCache,createPatience} from '../map/patience.ts';
import {createPmtilesSource} from '../map/source.ts';
import {findAddress,findPlace,parseAddress,townPoint,type Tile,type TileReader} from './address.ts';
import {createAsyncCache} from './asyncCache.ts';
import {createMapPlaceSearchSource,type MapPlaceSearchManifest} from './index.ts';
import {matchesMapSearchQuery} from './mapSearchText.ts';
import type {SearchResult} from './types.ts';
import manifest from './manifest.json' with {type:'json'};
import labels from './labels.json' with {type:'json'};

/** House numbers come from the same map the order pages show. */
function mapTiles(cache:MapBlockCache,patient:ReturnType<typeof createPatience>):TileReader {
  const archive=new PMTiles(createPmtilesSource(cache,'place-search',patient),new ArchiveCache(32));
  return createAsyncCache(async({z,x,y}:Tile)=>{
    const tile=await archive.getZxy(z,x,y);
    if(!tile?.data)return null;
    const [{VectorTile},{PbfReader}]=await Promise.all([import('@mapbox/vector-tile'),import('pbf')]);
    return new VectorTile(new PbfReader(new Uint8Array(tile.data)));
  },({z,x,y})=>`${z}/${x}/${y}`);
}
/** The city the device's clock is set to. It needs no permission and is only good enough to suggest streets. */
function homeTown() {
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone??'';
  return townPoint(zone.split('/').at(-1)!.replaceAll('_',' '))??undefined;
}
export interface PlaceSearchHint {near?:readonly [number,number];active?:()=>boolean}

/** Search runs locally over verified public catalog and map blocks; no user query or GPS is uploaded. */
export function createPlaceSearch({source,readTile,timeoutMs=15000}:{source?:{search(query:string,limit:number):Promise<SearchResult[]>};readTile?:TileReader;timeoutMs?:number}={}) {
  let cache:MapBlockCache|null=null,closed=false;
  // A short drop in the connection makes a search slower, not wrong: each block is waited for.
  const closing=new AbortController(),patient=createPatience({signal:closing.signal});
  const local=(query:string)=>labels.labels.filter(place=>matchesMapSearchQuery({name:place.name,type:place.kind,displayName:place.name} as SearchResult,query)).slice(0,8).map(place=>({name:place.name,displayName:place.name,lat:place.lat,lng:place.lng,type:place.kind,class:'place'}));
  return {
    async search(input:string,{near,active=()=>true}:PlaceSearchHint={}):Promise<SearchResult[]> {
      const query=input.trim().slice(0,160);if(closed||query.length<2)return[];
      let timer:ReturnType<typeof setTimeout>;
      try {
        if(!source){cache??=new MapBlockCache({cacheMiB:64});const blocks=cache;source=createMapPlaceSearchSource(manifest as MapPlaceSearchManifest,{store:{get:hash=>patient(()=>blocks.get(hash)),has:async()=>false,put:async()=>false,delete:async()=>false}});readTile??=mapTiles(cache,patient);}
        const catalog=source,address=readTile&&parseAddress(query);
        const lookup=async()=>{
          const addresses=address?await findAddress(address,{streets:street=>catalog.search(street,8),readTile,near:near&&[...near],guess:homeTown(),active:()=>!closed&&active()}):[];
          if(addresses.length||!active())return addresses;
          return (await findPlace(query,{places:(text,limit=8)=>catalog.search(text,limit),readTile,near:near?[...near]:homeTown()})).slice(0,8);
        };
        const results=await Promise.race([lookup(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Place search unavailable')),timeoutMs);})]);
        return closed?[]:results.length?results:local(query);
      }catch(error){
        if(closed)return[];
        const fallback=local(query);
        if(fallback.length)return fallback;
        throw error;
      }finally{clearTimeout(timer);}
    },
    async close(){closed=true;closing.abort();await cache?.close();},
  };
}
