import type {VectorTile} from '@mapbox/vector-tile';
import labels from './labels.json' with {type:'json'};
import {houseNumberMatches,normalizeHouseNumber} from './index.ts';
import {normalizeMapSearchText} from './mapSearchText.ts';
import type {SearchResult} from './types.ts';

// The catalog knows places and larger streets, and the map tiles know every street and house number.
// Reading numbers from the tiles is adapted from Iris Maps (MIT), see SOURCE.md.
export interface TypedAddress {street:string;number:string;town:string;/** The flat or stairs typed after the number. */flat:string}
export interface Tile {z:number;x:number;y:number}
export type TileReader=(tile:Tile)=>Promise<VectorTile|null>;
type Point=[number,number];
type Line={points:Point[];mine:boolean;name:string};
type House={number:string;at:Point};
type Door={number:string;n:number;/** Even or odd: the side of the street. */side:number;at:Point;street:string;/** Metres to the street. */away:number;/** No other street is closer. */own:boolean};

const ZOOM=14,TOWNS_ZOOM=8,JOIN_METERS=45,BATCH=4,
  /** A long street goes through this many more tiles. */
  ALONG_TILES=16,
  /** A house between two others this close is not far off. */
  BETWEEN_KM=.3,LOCAL_KM=30,NEIGHBOUR_KM=2,
  /** How far the middle of a town and of a big city goes. */
  CENTRE_KM=1.5,BIG_CENTRE_KM=3;

/** “Helsinginkatu 12 A 5, 00500 Helsinki” or “12 Baker Street, London”. Null when there is no house number. */
export function parseAddress(text:string):TypedAddress|null {
  const [first,...others]=text.split(',').map(part=>part.trim());
  const before=/^(\d+\p{L}?(?:[-–/]\d+)?)\s+(\p{L}.*)$/u.exec(first),after=/^(\p{L}.*?)\s+(\d+(?:\s?\p{L}(?![\p{L}\p{N}]))?(?:[-–/]\d+)?)(?![\p{L}\p{N}])(.*)$/u.exec(first);
  const [street,number,rest]=after?[after[1],after[2],after[3]]:before?[before[2],before[1],'']:['','',''];
  if(normalizeMapSearchText(street).length<3)return null;
  // Flat numbers, floors and postal codes are not part of a town's name.
  const named=(word:string)=>/^\p{L}[\p{L}'’.-]{2,}$/u.test(word),town=[rest,...others].map(part=>part.split(/\s+/).filter(named).join(' ')).find(Boolean)??'';
  return {street:street.trim(),number:number.replace(/\s+/g,''),town,flat:rest.split(/\s+/).filter(word=>word&&!named(word)).join(' ')};
}

type TownLabel={name:string;kind:string;lat:number;lng:number;population?:number};
let townsCache:TownLabel[]|undefined;
function getTowns():TownLabel[] {
  return townsCache??=(labels as {labels:TownLabel[]}).labels.filter(label=>label.kind==='city');
}
export function townPoint(name:string):Point|null {
  const wanted=normalizeMapSearchText(name);
  if(!wanted)return null;
  const found=getTowns().filter(town=>normalizeMapSearchText(town.name)===wanted).sort((a,b)=>(b.population??0)-(a.population??0))[0];
  return found?[found.lng,found.lat]:null;
}

/** Whether a found place is where the text says, or near the other end of the trip. A street name alone exists in many towns. */
export function expectedPlace(text:string,place:{lng:number;lat:number;context?:string;contextParts?:string[]},near?:Point):boolean {
  const town=parseAddress(text)?.town??'',at:Point=[place.lng,place.lat],center=townPoint(town),wanted=normalizeMapSearchText(town);
  if(center)return km(at,center)<LOCAL_KM;
  return !!wanted&&[place.context,...place.contextParts??[]].some(name=>!!name&&normalizeMapSearchText(name)===wanted)||!!near&&km(at,near)<LOCAL_KM;
}

async function townsAround(at:Point,readTile:TileReader,most=4):Promise<string[]> {
  const [tile]=tilesAround([at],0,TOWNS_ZOOM),layer=(await readTile(tile).catch(()=>null))?.layers.place,found:{name:string;away:number}[]=[];
  for(let i=0;i<(layer?.length??0);i++) {
    const {properties,extent}=layer!.feature(i),[point]=layer!.feature(i).loadGeometry()[0]??[];
    if(point&&typeof properties.name==='string'&&/^(city|town)$/.test(String(properties.class)))found.push({name:properties.name,away:km(at,tilePoint(tile,point.x/extent,point.y/extent))});
  }
  return found.filter(place=>place.away<LOCAL_KM).sort((a,b)=>a.away-b.away).slice(0,most).map(place=>place.name);
}
/** How people name a station without its own name, and which one they mean by that. */
const KINDS:[RegExp,'main'|'rail'|'metro'][]=[
  [/^((central|main) ((railway|train) )?station|(paa)?rautatieasema|paaasema|centralstation(en)?|hauptbahnhof|hbf)$/,'main'],
  [/^(((railway|train|rail) )?station|(juna ?)?asema|(jarnvags|tag)?station(en)?|bahnhof|raudteejaam)$/,'rail'],
  [/^(metro|metroasema|(metro|subway) station|tunnelbanestation(en)?|metroojaam)$/,'metro'],
];
const stationKind=(text:string)=>KINDS.find(([said])=>said.test(normalizeMapSearchText(text)))?.[1];
/** “Helsingin rautatieasema” means the one in Helsinki. */
const cityOf=(word:string)=>{
  const said=normalizeMapSearchText(word),shares=(name:string)=>name.length>4&&said.startsWith(name.slice(0,Math.max(3,name.length-2)))&&said.length<=name.length+2;
  return said.length>4&&said.endsWith('n')?getTowns().filter(town=>shares(normalizeMapSearchText(town.name))).sort((a,b)=>(b.population??0)-(a.population??0))[0]?.name:undefined;
};
const RAILWAY=/railway|rautatie|raudtee|train|jarnvag|bahnhof|haltepunkt/;
/** A station is often named like the town or the quarter around it, so it says that it is a station. */
function sayingStation(place:SearchResult):SearchResult {
  if(!/^(station|halt|subway)$/.test(place.type)||/station|asema|bahnhof|jaam\b/i.test(place.name))return place;
  const known=(place.aliases??[]).find(name=>/^[\p{Script=Latin}\s.'’–-]+ station$/iu.test(name)&&/railway|metro|train/i.test(name));
  return {...place,name:known??`${place.name} ${place.type==='subway'?'metro ':''}station`};
}
/** The stations around, nearest first. The main one of a town is called like the town. */
async function findStations(kind:'main'|'rail'|'metro',around:string[],at:Point,places:(query:string,limit?:number)=>Promise<SearchResult[]>):Promise<SearchResult[]> {
  const seen=new Set<string>(),lists=await Promise.all(around.map(async town=>{
    const found=(await places(`station, ${town}`,80).catch(()=>[])).filter(place=>kind==='metro'?place.type==='subway':/^(station|halt)$/.test(place.type));
    // Trams stop at stations too. Where nothing says which is which, all of them are shown.
    const rail=kind==='metro'?found:found.filter(place=>(place.aliases??[]).some(name=>RAILWAY.test(normalizeMapSearchText(name)))),known=rail.length?rail:found;
    return known.map(place=>({place,main:normalizeMapSearchText(place.name)===normalizeMapSearchText(town)}));
  }));
  const away=(place:SearchResult)=>km([place.lng,place.lat],at),all=lists.flat(),mains=kind==='main'?all.filter(({main})=>main):[];
  return (mains.length?mains:all).map(({place})=>place).filter(place=>{const key=`${place.name}/${place.lat}/${place.lng}`;return away(place)<LOCAL_KM&&!seen.has(key)&&!!seen.add(key);}).sort((a,b)=>away(a)-away(b));
}
/**
 * Any place by its name or its kind. “Airport” or “Helsinki airport” means the one around here, which may be in the next
 * town, and not a better known one far away.
 */
export async function findPlace(query:string,{places,readTile,near}:{places:(query:string,limit?:number)=>Promise<SearchResult[]>;readTile?:TileReader;near?:Point}):Promise<SearchResult[]> {
  const words=query.split(/[\s,]+/).filter(Boolean),city=words.find(word=>townPoint(word)),center=city?townPoint(city)!:near;
  const text=words.filter(word=>word!==city).join(' ');
  // “Railway station” is one nearby, and in the catalog most of them only carry the name of their quarter.
  const owner=city??words.map(cityOf).find(Boolean),kind=stationKind(city?text:words.filter(word=>!owner||cityOf(word)!==owner).join(' '));
  if(kind) {
    const at=owner?townPoint(owner)!:near,around=owner?[owner]:at&&readTile?await townsAround(at,readTile,6):[],found=at?await findStations(kind,around,at,places):[];
    if(found.length)return found.map(sayingStation);
  }
  const [known,around]=await Promise.all([places(query),center&&readTile&&normalizeMapSearchText(text).length>1
    ?townsAround(center,readTile,6).then(towns=>Promise.all(towns.map(town=>places(`${text}, ${town}`).catch(()=>[])))).then(lists=>lists.flat()):[]]);
  const wanted=[query,text].map(normalizeMapSearchText).filter(Boolean),seen=new Set<string>();
  const here=(place:SearchResult)=>!!center&&km([place.lng,place.lat],center)<LOCAL_KM;
  const named=(place:SearchResult)=>[place.name,...place.aliases??[]].some(name=>wanted.includes(normalizeMapSearchText(name)));
  const town=(place:SearchResult)=>/^(city|town)$/.test(place.type),begun=(place:SearchResult)=>town(place)&&wanted.some(text=>normalizeMapSearchText(place.name).startsWith(text));
  const rank=(place:SearchResult)=>here(place)?named(place)||place.class==='aeroway'?0:place.class==='highway'?3:1:named(place)?town(place)?0:2:begun(place)?2:4;
  const ranked=[...around.filter(here),...known].filter(place=>{const key=place.id??`${place.name}/${place.lat}/${place.lng}`;return !seen.has(key)&&!!seen.add(key);})
    .map(place=>({place,rank:rank(place)})).sort((a,b)=>a.rank-b.rank);
  // Something of that kind on another continent is no help once there is one here.
  const local=ranked.some(({place})=>here(place));
  return ranked.filter(({rank})=>rank<4||!local).map(({place})=>sayingStation(place));
}

type Area={centers:Point[];context?:string[];tiles:number;reach:number;name?:string};
/**
 * Finds a typed street address, or at least its street. `streets` searches the catalog and `readTile` reads the map.
 * Half a street name is enough to suggest whole addresses: “13 tap” gives “Tapiolantie 13” in Espoo.
 */
export async function findAddress(address:TypedAddress,{streets,readTile,near,guess,active=()=>true}:{
  streets:(query:string)=>Promise<SearchResult[]>;readTile:TileReader;
  /** Where the street is likely to be when the text names no town. */
  near?:Point;
  /** Roughly where the person is. Streets there come first, and those far away stay in the list. */
  guess?:Point;active?:()=>boolean;
}):Promise<SearchResult[]> {
  const wanted=normalizeMapSearchText(address.street),town=townPoint(address.town);
  const named=(names:string[],street=wanted)=>names.some(name=>normalizeMapSearchText(name)===street);
  const started=(names:string[])=>names.find(name=>` ${normalizeMapSearchText(name)}`.includes(` ${wanted}`));
  const search=async(query:string)=>(await streets(query)).filter(street=>street.class==='highway'&&named([street.name,...street.aliases??[]]));
  const inTown=address.town?await search(`${address.street}, ${address.town}`):[];
  const around=town??(inTown.length?undefined:near),known=inTown.length||town?inTown:await search(address.street);
  // The catalog names only a few streets of many with the same name, so the towns nearby are asked for theirs.
  const about=around??(inTown.length?undefined:guess);
  if(about&&!town&&known.length&&!known.some(street=>km([street.lng,street.lat],about)<LOCAL_KM))
    known.push(...(await Promise.all((await townsAround(about,readTile)).map(place=>search(`${address.street}, ${place}`).catch(()=>[])))).flat());
  const suggested=inTown.length||known.length&&around?[]:await suggestions();
  if(!active())return [];
  // A named town decides. Without one, the other end of the trip is the best hint.
  const far:Area[]=[],close:Area[]=[];
  for(const street of known) {
    const at:Point=[street.lng,street.lat],areas=around&&km(at,around)<LOCAL_KM?close:far,same=areas.find(area=>area.centers.some(center=>km(center,at)<LOCAL_KM/5));
    if(same)same.centers.push(at);else areas.push({centers:[at],context:street.contextParts,tiles:12,reach:1});
  }
  if(about)for(const areas of [close,far])areas.sort((a,b)=>km(a.centers[0],about)-km(b.centers[0],about));
  // The catalog misses many small streets, so look around the town or the other end of the trip too.
  if(around&&!close.length)close.push({centers:[around],context:town?[address.town]:undefined,...(suggested.length?{tiles:9,reach:1}:{tiles:25,reach:2})});
  for(const areas of [close,far]) {
    const found:SearchResult[]=[];
    for(const area of areas.slice(0,3)) {
      const place=await readArea(area);
      if(!active())return [];
      if(place)found.push(place);
    }
    // A door beats a street of the same name somewhere else.
    if(found.length)return doors([...around?[]:suggested,...found]).filter((place,index,all)=>all.findIndex(other=>other.name===place.name&&other.contextParts?.[0]===place.contextParts?.[0])===index);
  }
  return suggested;

  function doors(found:SearchResult[]) {return found.some(place=>place.type==='house')?found.filter(place=>place.type==='house'):found;}
  /** Streets that only start like the text, with this number, closest first. */
  async function suggestions():Promise<SearchResult[]> {
    const at=town??near??guess;
    if(!at&&!address.town)return [];
    const places=address.town?[address.town]:await townsAround(at!,readTile);
    const lists=await Promise.all(places.map(place=>streets(`${address.street}, ${place}`).catch(()=>[])));
    if(!active())return [];
    const areas=new Map<string,Area&{name:string}>(),add=(name:string,center:Point,context?:string[])=>{
      const key=`${normalizeMapSearchText(name)}/${context?.[0]??''}`,area=areas.get(key);
      if(area)area.centers.push(center);else areas.set(key,{name,centers:[center],context,tiles:9,reach:1});
    };
    for(const street of lists.flat()) {
      const name=street.class==='highway'&&started([street.name,...street.aliases??[]]);
      if(name)add(name,[street.lng,street.lat],street.contextParts);
    }
    // The catalog misses many small streets.
    if(!areas.size&&at)for(const {names,points} of await streetsAround(at)){const name=started(names);if(name)add(name,points[points.length>>1]);}
    const away=(area:Area)=>at?Math.min(...area.centers.map(center=>km(center,at))):0;
    const read=await Promise.all([...areas.values()].sort((a,b)=>away(a)-away(b)).slice(0,5).map(readArea));
    return active()?doors(read.filter((place):place is SearchResult=>!!place)).map(place=>({...place,suggested:true})):[];
  }
  /** The town of a street the catalog misses: the one its neighbours are in. The closest town is often the wrong one, unless this is its centre. */
  async function contextAt(at:Point,lines:Line[]):Promise<string[]> {
    const beside=[...new Set(lines.filter(line=>!line.mine).map(line=>({name:line.name,away:metersToLine(at,line.points)})).sort((a,b)=>a.away-b.away).map(line=>line.name))].slice(0,3);
    const places=await townsAround(at,readTile),lists=await Promise.all(places.flatMap(place=>beside.map(name=>streets(`${name}, ${place}`).catch(()=>[]))));
    return lists.flat().filter(street=>street.class==='highway'&&street.contextParts?.length&&km([street.lng,street.lat],at)<NEIGHBOUR_KM)
      .sort((a,b)=>km([a.lng,a.lat],at)-km([b.lng,b.lat],at))[0]?.contextParts??getTowns().filter(town=>km([town.lng,town.lat],at)<((town.population??0)>500_000?BIG_CENTRE_KM:CENTRE_KM)).map(town=>town.name).slice(0,1);
  }
  async function streetsAround(at:Point) {
    const tiles=tilesAround([at],1),read=await Promise.all(tiles.map(tile=>readTile(tile).catch(()=>null)));
    return read.flatMap((tile,index)=>tile?namedLines(tile,tiles[index]):[]);
  }

  async function readArea({centers,context,tiles:limit,reach,name}:Area):Promise<SearchResult|null> {
    const street=name?normalizeMapSearchText(name):wanted;
    const lines:Line[]=[],houses:House[]=[],around=tilesAround(centers,reach).slice(0,limit),read=new Set<string>();
    let house:ReturnType<typeof exact>=null;
    // First where the street is known to be, then along it to both ends, then what lies around.
    for(let next=around.slice(0,Math.min(BATCH,centers.length));next.length;) {
      next.forEach(tile=>read.add(tileKey(tile)));
      const found=await Promise.all(next.map(readTile));
      if(!active())return null;
      found.forEach((tile,index)=>{if(tile)collect(tile,next[index],lines,houses,street);});
      house=exact(doorsOf(lines,houses));
      if(house?.sure)break;
      const unread=(tiles:Tile[])=>tiles.filter(tile=>!read.has(tileKey(tile)));
      const along=read.size<limit+ALONG_TILES?unread(tilesAlong(lines.filter(line=>line.mine))):[];
      if(house&&!along.length)break;
      next=(along.length?along:unread(around)).slice(0,BATCH);
    }
    const guess=house?null:between(doorsOf(lines,houses)),place=house??guess,at=place??middle(lines);
    if(!at)return null;
    const parts=context??await contextAt(at.at,lines);
    return {...(place?{name:writtenAddress(at.street,address.number,parts),displayName:'Address',type:'house',class:'building'}:{name:at.street,displayName:'Street',type:'street',class:'highway'}),lat:at.at[1],lng:at.at[0],...(parts.length?{contextParts:parts}:{}),...(house?{}:{approximate:true})};
  }
  /** Somewhere on the street, for a number the map cannot place. */
  function middle(lines:Line[]):{street:string;at:Point}|null {
    const [longest]=lines.filter(line=>line.mine&&line.points.length).sort((a,b)=>km(b.points[0],b.points.at(-1))-km(a.points[0],a.points.at(-1)));
    return longest?{street:longest.name,at:longest.points[longest.points.length>>1]}:null;
  }
  function namedLines(tile:VectorTile,at:Tile) {
    const streetLayer=tile.layers.transportation_name,found:{names:string[];points:Point[]}[]=[];
    for(let i=0;i<(streetLayer?.length??0);i++) {
      const feature=streetLayer.feature(i),names=Object.entries(feature.properties).filter(([key,value])=>key.startsWith('name')&&typeof value==='string').map(([,value])=>value as string);
      if(!names.length)continue;
      for(const line of feature.loadGeometry())found.push({names,points:line.map(point=>tilePoint(at,point.x/feature.extent,point.y/feature.extent))});
    }
    return found;
  }
  function collect(tile:VectorTile,at:Tile,lines:Line[],houses:House[],street:string) {
    for(const {names,points} of namedLines(tile,at))lines.push({mine:named(names,street),name:names.find(name=>normalizeMapSearchText(name)===street)??names[0],points});
    const houseLayer=tile.layers.housenumber;
    for(let i=0;i<(houseLayer?.length??0);i++) {
      const feature=houseLayer.feature(i),number=String(feature.properties.housenumber??'').trim(),[first]=feature.loadGeometry()[0]??[];
      if(number&&number.length<=32&&first)houses.push({number,at:tilePoint(at,first.x/feature.extent,first.y/feature.extent)});
    }
  }
  /** The houses beside the street. A corner house stands on two streets, and its number is from the closest one. */
  function doorsOf(lines:Line[],houses:House[]):Door[] {
    const doors:Door[]=[];
    for(const {number,at} of houses) {
      let mine=Infinity,other=Infinity,street='';
      for(const line of lines)if(line.mine){const away=metersToLine(at,line.points);if(away<mine){mine=away;street=line.name;}}
      if(mine>JOIN_METERS)continue;
      for(const line of lines)if(!line.mine)other=Math.min(other,metersToLine(at,line.points));
      doors.push({number,n:middleNumber(number),side:parseInt(number,10)%2,at,street,away:mine,own:mine<=other});
    }
    return doors;
  }
  /**
   * The house with this number. Side streets have the same numbers, and the map doesn’t say which street a number is
   * from, so the numbers next to it must fit: a 1 between 96 and 98 is from another street.
   */
  function exact(doors:Door[]) {
    let best:{street:string;at:Point;sure:boolean;score:number}|null=null;
    for(const door of doors) {
      const rank=sameHouse(door.number,address.number);
      if(!rank)continue;
      const others=doors.filter(other=>other.own&&other.n!==door.n),fits=others.some(other=>(door.own||other.side===door.side)&&Math.abs(other.n-door.n)<=10&&fitsAt(other,door.n,door.at));
      if(!fits&&(!door.own||others.filter(other=>km(other.at,door.at)<.25).length>2))continue;
      const score=door.away+rank*JOIN_METERS+(door.own?0:JOIN_METERS)+(fits?0:1000);
      if(!best||score<best.score)best={street:door.street,at:door.at,sure:fits&&door.own,score};
    }
    return best;
  }
  /**
   * The map misses many numbers: then it is between its neighbours, or beside a very close one. The two sides of a
   * street are not in step, so only the house's own side counts, and only where the numbers are close together.
   * A house with the very number that `exact` refused is on another street.
   */
  function between(doors:Door[]) {
    const number=parseInt(address.number,10),side=doors.filter(door=>door.own&&door.n!==number&&Math.abs(door.n-number)<=30&&door.side===number%2).sort((a,b)=>Math.abs(a.n-number)-Math.abs(b.n-number));
    const low=side.find(house=>house.n<=number),high=side.find(house=>house.n>number);
    const inside=low&&high&&km(low.at,high.at)<=BETWEEN_KM,beside=side[0]&&Math.abs(side[0].n-number)<=4?side[0]:null;
    if(!inside&&!beside)return null;
    const part=inside?(number-low.n)/(high.n-low.n):0;
    const at=inside?[0,1].map(i=>Number((low.at[i]+(high.at[i]-low.at[i])*part).toFixed(6))) as Point:beside!.at;
    return side.slice(0,6).every(house=>fitsAt(house,number,at))?{street:(inside?low:beside!).street,at}:null;
  }
}
/** A city block takes up to some 25 metres a number. A neighbour far off that means the numbers here are not understood. */
const fitsAt=(door:Door,number:number,at:Point)=>km(door.at,at)*1000<=80+25*Math.abs(door.n-number);
const NUMBER_FIRST=new Set(['United States','Canada','United Kingdom','Ireland','Australia','New Zealand','France','South Africa','India','Singapore','Philippines']);
/** “Tapiolantie 13” in Espoo, “200 Bedford Avenue” in New York. */
export function writtenAddress(street:string,number:string,context:string[]=[]):string {
  return context.some(part=>NUMBER_FIRST.has(part))?`${number} ${street}`:`${street} ${number}`;
}
/** The same, with the flat number somebody typed after the house number. */
export function suggestedAddress(name:string,{number,flat}:TypedAddress):string {
  return !flat?name:name.endsWith(number)?`${name} ${flat}`:`${name}, ${flat}`;
}
/** “23-27” is one long house: its middle. */
function middleNumber(house:string):number {
  const [,from,to]=/^(\d+)\s*[-–]\s*(\d+)$/.exec(house)??[],first=parseInt(house,10);
  return from&&+to>+from&&+to-+from<20?(+from+ +to)/2:first;
}
/** 1 for the same number, 2 for “12 A” when “12” was typed or the reverse, 3 for a range around it, else 0. */
function sameHouse(candidate:string,wanted:string):number {
  const house=normalizeHouseNumber(candidate),number=normalizeHouseNumber(wanted);
  if(house===number)return 1;
  if(/^\d+[a-z]?$/.test(house)&&/^\d+[a-z]?$/.test(number))return parseInt(house,10)===parseInt(number,10)&&(house.length<number.length||/^\d+$/.test(number))?2:0;
  // One side of a street has the even numbers: 17 is not in “14-20”.
  const [from,to]=house.split('-').map(part=>parseInt(part,10)),odd=(n:number)=>n%2;
  return houseNumberMatches(house,number)&&(!to||odd(from)!==odd(to)||odd(from)===odd(parseInt(number,10)))?3:0;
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
const tileKey=({x,y}:Tile)=>`${x}/${y}`;
/** The tiles a street goes through, with the houses on both sides of it. */
function tilesAlong(lines:Line[]):Tile[] {
  const tiles=new Map<string,Tile>();
  for(const {points} of lines)points.forEach((to,i)=>{
    const from=points[i-1]??to,steps=Math.max(1,Math.ceil(km(from,to)/.3));
    for(let step=1;step<=steps;step++) {
      const lng=from[0]+(to[0]-from[0])*step/steps,lat=from[1]+(to[1]-from[1])*step/steps,dy=JOIN_METERS/111320,dx=dy/Math.cos(lat*rad);
      for(const at of [[lng-dx,lat-dy],[lng+dx,lat-dy],[lng-dx,lat+dy],[lng+dx,lat+dy]] as Point[]){const [tile]=tilesAround([at],0);if(tile)tiles.set(tileKey(tile),tile);}
    }
  });
  return [...tiles.values()];
}
/** The tiles with the points first, then their surroundings. */
function tilesAround(centers:Point[],reach:number,zoom=ZOOM):Tile[] {
  const scale=2**zoom,tiles=new Map<string,Tile&{away:number}>();
  for(const [lng,lat] of centers) {
    const cx=(lng+180)/360*scale,cy=(1-Math.log(Math.tan(lat*rad)+1/Math.cos(lat*rad))/Math.PI)/2*scale;
    for(let dx=-reach;dx<=reach;dx++)for(let dy=-reach;dy<=reach;dy++) {
      const x=Math.floor(cx)+dx,y=Math.floor(cy)+dy,key=`${x}/${y}`,away=Math.hypot(x+.5-cx,y+.5-cy);
      if(x>=0&&y>=0&&x<scale&&y<scale&&!(tiles.get(key)?.away<=away))tiles.set(key,{z:zoom,x,y,away});
    }
  }
  return [...tiles.values()].sort((a,b)=>a.away-b.away).map(({z,x,y})=>({z,x,y}));
}
