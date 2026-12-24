import type {VectorTile} from '@mapbox/vector-tile';
import labels from './labels.json' with {type:'json'};
import {areaName} from './area-name.ts';
import {houseNumberMatches,normalizeHouseNumber} from './index.ts';
import {normalizeMapSearchText} from './mapSearchText.ts';
import type {SearchResult} from './types.ts';

// The catalog knows places and larger streets, and the map tiles know every street and house number.
// Reading numbers from the tiles is adapted from Iris Maps (MIT), see SOURCE.md.
export interface TypedAddress {street:string;number:string;town:string}
export interface Tile {z:number;x:number;y:number}
export type TileReader=(tile:Tile)=>Promise<VectorTile|null>;
type Point=[number,number];
type Line={points:Point[];mine:boolean;name:string};
type House={number:string;at:Point};

const ZOOM=14,JOIN_METERS=45,BATCH=4,LOCAL_KM=30;

/** “Helsinginkatu 12 A 5, 00500 Helsinki” or “12 Baker Street, London”. Null when there is no house number. */
export function parseAddress(text:string):TypedAddress|null {
  const [first,...others]=text.split(',').map(part=>part.trim());
  const before=/^(\d+\p{L}?(?:[-–/]\d+)?)\s+(\p{L}.*)$/u.exec(first),after=/^(\p{L}.*?)\s+(\d+(?:\s?\p{L}(?![\p{L}\p{N}]))?(?:[-–/]\d+)?)(?![\p{L}\p{N}])(.*)$/u.exec(first);
  const [street,number,rest]=after?[after[1],after[2],after[3]]:before?[before[2],before[1],'']:['','',''];
  if(normalizeMapSearchText(street).length<3)return null;
  // Flat numbers, floors and postal codes are not part of a town's name.
  const town=[rest,...others].map(part=>part.split(/\s+/).filter(word=>/^\p{L}[\p{L}'’.-]{2,}$/u.test(word)).join(' ')).find(Boolean)??'';
  return {street:street.trim(),number:number.replace(/\s+/g,''),town};
}

const towns=(labels as {labels:{name:string;kind:string;lat:number;lng:number;population?:number}[]}).labels.filter(label=>label.kind==='city');
function townPoint(name:string):Point|null {
  const wanted=normalizeMapSearchText(name);
  if(!wanted)return null;
  const found=towns.filter(town=>normalizeMapSearchText(town.name)===wanted).sort((a,b)=>(b.population??0)-(a.population??0))[0];
  return found?[found.lng,found.lat]:null;
}

type Area={centers:Point[];context?:string[];tiles:number;reach:number};
/** Finds a typed street address, or at least its street. `streets` searches the catalog and `readTile` reads the map. */
export async function findAddress(address:TypedAddress,{streets,readTile,near,active=()=>true}:{
  streets:(query:string)=>Promise<SearchResult[]>;readTile:TileReader;
  /** Where the street is likely to be when the text names no town. */
  near?:Point;active?:()=>boolean;
}):Promise<SearchResult[]> {
  const wanted=normalizeMapSearchText(address.street),town=townPoint(address.town);
  const named=(names:string[])=>names.some(name=>normalizeMapSearchText(name)===wanted);
  const search=async(query:string)=>(await streets(query)).filter(street=>street.class==='highway'&&named([street.name,...street.aliases??[]]));
  const inTown=address.town?await search(`${address.street}, ${address.town}`):[];
  const known=inTown.length||town?inTown:await search(address.street);
  // A named town decides. Without one, the other end of the trip is the best hint.
  const around=town??(inTown.length?undefined:near),far:Area[]=[],close:Area[]=[];
  for(const street of known) {
    const at:Point=[street.lng,street.lat],areas=around&&km(at,around)<LOCAL_KM?close:far,same=areas.find(area=>area.centers.some(center=>km(center,at)<LOCAL_KM/5));
    if(same)same.centers.push(at);else areas.push({centers:[at],context:street.contextParts,tiles:12,reach:1});
  }
  if(around)close.sort((a,b)=>km(a.centers[0],around)-km(b.centers[0],around));
  // The catalog misses many small streets, so look around the town or the other end of the trip too.
  if(around&&!close.length)close.push({centers:[around],context:town?[address.town]:undefined,tiles:25,reach:2});
  for(const areas of [close,far]) {
    const found:SearchResult[]=[];
    for(const area of areas.slice(0,3)) {
      const place=await readArea(area);
      if(!active())return [];
      if(place)found.push(place);
    }
    // A door beats a street of the same name somewhere else.
    if(found.length)return found.some(place=>place.type==='house')?found.filter(place=>place.type==='house'):found;
  }
  return [];

  async function readArea({centers,context,tiles:limit,reach}:Area):Promise<SearchResult|null> {
    const lines:Line[]=[],houses:House[]=[],tiles=tilesAround(centers,reach).slice(0,limit);
    let place:ReturnType<typeof exact>=null;
    for(let start=0;start<tiles.length&&!place;start+=BATCH) {
      const batch=tiles.slice(start,start+BATCH),read=await Promise.all(batch.map(readTile));
      if(!active())return null;
      read.forEach((tile,index)=>{if(tile)collect(tile,batch[index],lines,houses);});
      place=exact(lines,houses);
    }
    const guess=place?null:between(lines,houses),house=place??guess,at=house??middle(lines);
    if(!at)return null;
    const parts=context??[areaName([...at.at,...at.at])].filter((name):name is string=>!!name);
    return {...(house?{name:`${at.street} ${place?.number??address.number}`,displayName:'Address',type:'house',class:'building'}:{name:at.street,displayName:'Street',type:'street',class:'highway'}),lat:at.at[1],lng:at.at[0],...(parts.length?{contextParts:parts}:{}),...(place?{}:{approximate:true})};
  }
  /** Somewhere on the street, for a number the map cannot place. */
  function middle(lines:Line[]):{street:string;at:Point}|null {
    const [longest]=lines.filter(line=>line.mine&&line.points.length).sort((a,b)=>km(b.points[0],b.points.at(-1))-km(a.points[0],a.points.at(-1)));
    return longest?{street:longest.name,at:longest.points[longest.points.length>>1]}:null;
  }
  function collect(tile:VectorTile,at:Tile,lines:Line[],houses:House[]) {
    const streetLayer=tile.layers.transportation_name,houseLayer=tile.layers.housenumber;
    for(let i=0;i<(streetLayer?.length??0);i++) {
      const feature=streetLayer.feature(i),names=Object.entries(feature.properties).filter(([key,value])=>key.startsWith('name')&&typeof value==='string').map(([,value])=>value as string);
      if(!names.length)continue;
      const mine=named(names),name=names.find(value=>normalizeMapSearchText(value)===wanted)??names[0];
      for(const line of feature.loadGeometry())lines.push({mine,name,points:line.map(point=>tilePoint(at,point.x/feature.extent,point.y/feature.extent))});
    }
    for(let i=0;i<(houseLayer?.length??0);i++) {
      const feature=houseLayer.feature(i),number=String(feature.properties.housenumber??'').trim(),[first]=feature.loadGeometry()[0]??[];
      if(number&&number.length<=32&&first)houses.push({number,at:tilePoint(at,first.x/feature.extent,first.y/feature.extent)});
    }
  }
  /** How well a house belongs to the street. A corner house stands on two: the right one is closest. */
  function belongs(house:House,lines:Line[]):{street:string;score:number}|null {
    let mine=Infinity,other=Infinity,street='';
    for(const line of lines)if(line.mine){const away=metersToLine(house.at,line.points);if(away<mine){mine=away;street=line.name;}}
    if(mine>JOIN_METERS)return null;
    for(const line of lines)if(!line.mine)other=Math.min(other,metersToLine(house.at,line.points));
    return {street,score:mine+(other<mine?JOIN_METERS:0)};
  }
  function exact(lines:Line[],houses:House[]) {
    let best:{street:string;number:string;at:Point;score:number}|null=null;
    for(const house of houses) {
      const rank=sameHouse(house.number,address.number),fit=rank?belongs(house,lines):null;
      if(fit&&(!best||fit.score+rank*JOIN_METERS<best.score))best={street:fit.street,number:rank===2?house.number:address.number,at:house.at,score:fit.score+rank*JOIN_METERS};
    }
    return best;
  }
  /** The map does not know every number: then it is between its neighbours, when enough of them agree. */
  function between(lines:Line[],houses:House[]) {
    const number=parseInt(address.number,10),neighbours:{n:number;at:Point;street:string}[]=[];
    for(const house of houses) {
      const n=parseInt(house.number,10);
      if(!(Math.abs(n-number)<=30))continue;
      const fit=belongs(house,lines);
      if(fit&&fit.score<=JOIN_METERS)neighbours.push({n,at:house.at,street:fit.street});
    }
    neighbours.sort((a,b)=>Math.abs(a.n-number)-Math.abs(b.n-number));
    const low=neighbours.find(house=>house.n<=number),high=neighbours.find(house=>house.n>number);
    if(!low||!high)return null;
    const part=(number-low.n)/(high.n-low.n),at=[0,1].map(i=>Number((low.at[i]+(high.at[i]-low.at[i])*part).toFixed(6))) as Point;
    // Plots are some ten metres a number. A neighbour far off that means the numbers here are not understood.
    const agree=neighbours.slice(0,6).every(house=>km(house.at,at)*1000<=80+15*Math.abs(house.n-number));
    return agree&&neighbours.length>2?{street:low.street,at}:null;
  }
}
/** 1 for the same number, 2 for “12 A” when “12” was typed or the reverse, 3 for a range around it, else 0. */
function sameHouse(candidate:string,wanted:string):number {
  const house=normalizeHouseNumber(candidate),number=normalizeHouseNumber(wanted);
  if(house===number)return 1;
  if(/^\d+[a-z]?$/.test(house)&&/^\d+[a-z]?$/.test(number))return parseInt(house,10)===parseInt(number,10)&&(house.length<number.length||/^\d+$/.test(number))?2:0;
  return houseNumberMatches(house,number)?3:0;
}

const rad=Math.PI/180;
function flat(from:Point,to:Point):Point {return [(to[0]-from[0])*111.32*Math.cos(from[1]*rad),(to[1]-from[1])*111.32];}
function km(a:Point,b:Point):number {const [x,y]=flat(a,b);return Math.hypot(x,y);}
function metersToLine(at:Point,line:Point[]):number {
  let best=Infinity;
  const points=line.map(point=>flat(at,point));
  points.forEach(([x,y],i)=>{
    const [px,py]=points[i-1]??[x,y],dx=x-px,dy=y-py,length=dx*dx+dy*dy,t=length?Math.max(0,Math.min(1,-(px*dx+py*dy)/length)):0;
    best=Math.min(best,Math.hypot(px+t*dx,py+t*dy));
  });
  return best*1000;
}
function tilePoint({z,x,y}:Tile,dx:number,dy:number):Point {
  const scale=2**z;
  return [Number(((x+dx)/scale*360-180).toFixed(6)),Number((Math.atan(Math.sinh(Math.PI*(1-2*(y+dy)/scale)))/rad).toFixed(6))];
}
/** The tiles with the points first, then their surroundings. */
function tilesAround(centers:Point[],reach:number):Tile[] {
  const scale=2**ZOOM,tiles=new Map<string,Tile&{away:number}>();
  for(const [lng,lat] of centers) {
    const cx=(lng+180)/360*scale,cy=(1-Math.log(Math.tan(lat*rad)+1/Math.cos(lat*rad))/Math.PI)/2*scale;
    for(let dx=-reach;dx<=reach;dx++)for(let dy=-reach;dy<=reach;dy++) {
      const x=Math.floor(cx)+dx,y=Math.floor(cy)+dy,key=`${x}/${y}`,away=Math.hypot(x+.5-cx,y+.5-cy);
      if(x>=0&&y>=0&&x<scale&&y<scale&&!(tiles.get(key)?.away<=away))tiles.set(key,{z:ZOOM,x,y,away});
    }
  }
  return [...tiles.values()].sort((a,b)=>a.away-b.away).map(({z,x,y})=>({z,x,y}));
}
