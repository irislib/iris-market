import test from 'node:test';
import assert from 'node:assert/strict';
import {findAddress,parseAddress,suggestedAddress,writtenAddress} from '../src/places/address.ts';
import {createPlaceSearch} from '../src/places/search.ts';

const Z=14,scale=2**Z,rad=Math.PI/180,extent=4096;
const project=(lng,lat,size=scale)=>[(lng+180)/360*size,(1-Math.log(Math.tan(lat*rad)+1/Math.cos(lat*rad))/Math.PI)/2*size];
/** A map with straight streets and numbered houses, served tile by tile. */
function town({streets=[],houses=[],towns=[]}) {
  const read=[];
  const layer=(rows,x,y,size)=>{
    const features=rows.map(({properties,points})=>({extent,properties,loadGeometry:()=>[points.map(([lng,lat])=>{const [px,py]=project(lng,lat,size);return {x:(px-x)*extent,y:(py-y)*extent};})]}))
      .filter(feature=>feature.loadGeometry()[0].some(point=>point.x>=0&&point.x<extent&&point.y>=0&&point.y<extent));
    return {length:features.length,feature:i=>features[i]};
  };
  return {read,readTile:async({z,x,y})=>{read.push(`${z}/${x}/${y}`);return {layers:{
    place:layer(z===Z?[]:towns.map(([name,point])=>({properties:{name,class:'city'},points:[point]})),x,y,2**z),
    transportation_name:layer(streets.map(([name,points])=>({properties:typeof name==='string'?{name}:name,points})),x,y),
    housenumber:layer(houses.map(([housenumber,at])=>({properties:{housenumber},points:[at]})),x,y),
  }};}};
}
const none=async()=>[];
const near=[24.95,60.18];
const street=(name,lng,lat,area)=>({name,displayName:'Street',type:'minor',class:'highway',lat,lng,contextParts:[area]});

test('a typed address is split into street, number and town, without flat numbers or door codes',()=>{
  const cases={
    'Helsinginkatu 12':['Helsinginkatu','12','',''],
    'Fleminginkatu 20 B 14':['Fleminginkatu','20B','','14'],
    'Hämeentie 11, 00530 Helsinki':['Hämeentie','11','Helsinki',''],
    'Mannerheimintie 5 A 3 Helsinki':['Mannerheimintie','5A','Helsinki','3'],
    '221B Baker Street, London':['Baker Street','221B','London',''],
    'Lönnrotinkatu 4-6':['Lönnrotinkatu','4-6','',''],
  };
  for(const [text,[name,number,area,flat]] of Object.entries(cases))assert.deepEqual(parseAddress(text),{street:name,number,town:area,flat},text);
  assert.equal(suggestedAddress('Kalevankatu 40B',parseAddress('Kalevan 40 B 12')),'Kalevankatu 40B 12');
  assert.equal(suggestedAddress('200 Bedford Avenue',parseAddress('Bedford Av 200 5C')),'200 Bedford Avenue, 5C');
  for(const text of ['','Kamppi','by the big clock','12','00530 Helsinki 3x'.slice(0,5)])assert.equal(parseAddress(text),null,text);
});

test('a house is found on the right street, also at a corner and for another spelling of the number',async()=>{
  const {readTile}=town({
    streets:[['Main Street',[[24.948,60.18],[24.952,60.18]]],['Side Street',[[24.95,60.179],[24.95,60.182]]]],
    // Two houses number 5: one on the side street just around the corner, one on the main street.
    houses:[['5',[24.95005,60.1803]],['5',[24.9512,60.1801]],['7 a',[24.9516,60.1801]],['9-13',[24.9519,60.1801]]],
  });
  const find=async text=>(await findAddress(parseAddress(text),{streets:none,readTile,near}))[0];
  const main=await find('Main Street 5');
  assert.equal(main.name,'Main Street 5');assert.equal(main.type,'house');assert.equal(main.approximate,undefined);
  assert.ok(Math.abs(main.lng-24.9512)<1e-4);
  assert.ok(Math.abs((await find('Side Street 5')).lng-24.95005)<1e-4);
  assert.ok(Math.abs((await find('main street 7')).lng-24.9516)<1e-4);
  assert.ok(Math.abs((await find('Main Street 11')).lng-24.9519)<1e-4);
});

test('an unknown number is placed between neighbours only when they agree',async()=>{
  const line=[['Main Street',[[24.94,60.18],[24.96,60.18]]]];
  const orderly=town({streets:line,houses:[['1',[24.9500,60.1801]],['3',[24.9504,60.1801]],['7',[24.9512,60.1801]],['9',[24.9516,60.1801]]]});
  const [five]=await findAddress(parseAddress('Main Street 5'),{streets:none,readTile:orderly.readTile,near});
  assert.equal(five.type,'house');assert.equal(five.approximate,true);assert.ok(Math.abs(five.lng-24.9508)<2e-4);
  // The map misses most numbers of some streets. The next door is close enough, one far along the street is not.
  const sparse=town({streets:line,houses:[['2-4',[24.9500,60.1801]],['23-27',[24.9560,60.1801]]]});
  const at=async number=>(await findAddress(parseAddress('Main Street '+number),{streets:none,readTile:sparse.readTile,near}))[0];
  const six=await at(6);assert.equal(six.type,'house');assert.equal(six.approximate,true);assert.ok(Math.abs(six.lng-24.9500)<1e-4);
  assert.equal((await at(12)).type,'street');
  // Numbers that jump around say nothing about where number 5 is: offer the street, never a wrong door.
  const messy=town({streets:line,houses:[['1',[24.9410,60.1801]],['3',[24.9590,60.1801]],['7',[24.9420,60.1801]],['9',[24.9580,60.1801]]]});
  const [onStreet]=await findAddress(parseAddress('Main Street 5'),{streets:none,readTile:messy.readTile,near});
  assert.equal(onStreet.type,'street');assert.equal(onStreet.name,'Main Street');assert.equal(onStreet.approximate,true);
});

test('a number from a side street is not a house on this street, and a long street is followed to its end',async()=>{
  // The middle of the street has 90 to 98, and an unnamed lane with its own number 1. The real 1 is three kilometres on.
  const far=[24.9,60.18],end=[24.955,60.18],{readTile}=town({
    streets:[['Main Street',[far,[24.93,60.18],end]]],
    houses:[['94',[24.8992,60.1801]],['96',[24.8996,60.1801]],['1',[24.9,60.1802]],['98',[24.9004,60.1801]],['5',[24.9540,60.1801]],['3',[24.9544,60.1801]],['1',[24.9548,60.1801]]],
  });
  const find=async(text,houses=readTile)=>(await findAddress(parseAddress(text),{streets:async()=>[street('Main Street',...far,'Helsinki')],readTile:houses}))[0];
  const one=await find('Main Street 1, Helsinki');
  assert.equal(one.type,'house');assert.ok(Math.abs(one.lng-24.9548)<1e-4,`${one.lng}`);
  const alone=town({streets:[['Main Street',[[24.898,60.18],[24.902,60.18]]]],houses:[['94',[24.8992,60.1801]],['96',[24.8996,60.1801]],['1',[24.9,60.1802]],['98',[24.9004,60.1801]]]});
  assert.equal((await find('Main Street 1, Helsinki',alone.readTile)).type,'street');
});

test('the two sides of a street are not in step: only its own side tells where a missing number is',async()=>{
  const {readTile}=town({streets:[['Main Street',[[24.94,60.18],[24.96,60.18]]]],houses:[['14-20',[24.9410,60.1801]],['24',[24.9420,60.1801]],['15',[24.9500,60.1799]],['19',[24.9508,60.1799]]]});
  const at=async number=>(await findAddress(parseAddress('Main Street '+number),{streets:none,readTile,near}))[0];
  assert.ok(Math.abs((await at(17)).lng-24.9504)<2e-4);assert.ok(Math.abs((await at(18)).lng-24.9410)<1e-4);
  assert.ok(Math.abs((await at(22)).lng-24.9415)<5e-4);
});

test('a street in several towns gives one result a town, the nearest first, and a named town only itself',async()=>{
  const {readTile}=town({
    streets:[['Station Road',[[25.05,60.40],[25.054,60.40]]],['Station Road',[[24.95,60.18],[24.954,60.18]]]],
    houses:[['4',[25.051,60.4001]],['4',[24.951,60.1801]]],
  });
  const all=[street('Station Road',25.051,60.40,'Kerava'),street('Station Road',24.951,60.18,'Helsinki')];
  const streets=async query=>query.includes(',')?all.filter(item=>query.endsWith(item.contextParts[0])):all;
  const both=await findAddress(parseAddress('Station Road 4'),{streets,readTile,near});
  assert.deepEqual(both.map(place=>place.contextParts[0]),['Helsinki','Kerava']);
  const one=await findAddress(parseAddress('Station Road 4, Kerava'),{streets,readTile});
  assert.deepEqual(one.map(place=>place.contextParts[0]),['Kerava']);
});

test('a hint is only a hint: a named town wins, and a street far away is still found',async()=>{
  const {readTile}=town({streets:[['Harbour Road',[[23.00,62.96],[23.004,62.96]]]],houses:[['5',[23.001,62.9601]]]});
  const streets=async query=>!query.includes(',')||query.endsWith('Lapua')?[street('Harbour Road',23.001,62.96,'Lapua')]:[];
  for(const text of ['Harbour Road 5','Harbour Road 5, Lapua','Harbour Road 5, back door'])assert.equal((await findAddress(parseAddress(text),{streets,readTile,near}))[0]?.contextParts[0],'Lapua',text);
});

test('the map is read around the street only, and stops when the text has changed',async()=>{
  const map=town({streets:[['Main Street',[[24.948,60.18],[24.952,60.18]]]],houses:[['5',[24.951,60.1801]]]});
  await findAddress(parseAddress('Main Street 5'),{streets:async()=>[street('Main Street',24.95,60.18,'Helsinki')],readTile:map.readTile,near});
  assert.ok(map.read.length<=4,`${map.read.length} tiles`);
  const stopped=town({});
  assert.deepEqual(await findAddress(parseAddress('Nowhere 5'),{streets:none,readTile:stopped.readTile,near,active:()=>false}),[]);
  assert.ok(stopped.read.length<=4);
});

test('place search looks up a typed address, and falls back to the catalog',async()=>{
  const {readTile}=town({streets:[['Main Street',[[24.948,60.18],[24.952,60.18]]]],houses:[['5',[24.951,60.1801]]]});
  const asked=[],place={name:'Main Square',displayName:'Square',type:'square',class:'place',lat:60,lng:24};
  const search=createPlaceSearch({source:{search:async query=>{asked.push(query);return query.startsWith('Main Street')?[]:[place];}},readTile});
  assert.equal((await search.search('Main Street 5 A 12',{near}))[0].type,'house');
  assert.deepEqual(await search.search('Main Square'),[place]);
  assert.deepEqual(await search.search('Elsewhere 3',{near}),[place]);
  assert.equal(asked.at(-1),'Elsewhere 3');
});

const greater={towns:[['Helsinki',[24.94,60.17]],['Espoo',[24.66,60.21]],['Tallinn',[24.75,59.44]]],
  streets:[['Tapiolantie',[[24.810,60.176],[24.818,60.176]]],['Tapionraitti',[[24.804,60.178],[24.806,60.178]]],['Tapaninkatu',[[25.004,60.25],[25.008,60.25]]],['Pikkukuja',[[24.812,60.1775],[24.814,60.1775]]]],
  houses:[['13 C',[24.814,60.1761]],['13',[25.006,60.2501]],['4',[24.813,60.1776]]]};
const catalog=[street('Tapiolantie',24.814,60.176,'Espoo'),street('Tapionraitti',24.805,60.178,'Espoo'),street('Tapaninkatu',25.006,60.25,'Helsinki')];
const inTowns=async query=>{const [text,place]=query.split(', ');return catalog.filter(item=>item.name.toLowerCase().startsWith(text.toLowerCase())&&(!place||item.contextParts[0]===place));};
const said=places=>places.map(place=>[place.name,place.contextParts?.[0]].filter(Boolean).join(', '));

test('half a street name, before or after its number, suggests whole addresses nearby',async()=>{
  const {readTile}=town(greater),near=[24.805,60.176],find=(text,hint={near})=>findAddress(parseAddress(text),{streets:inTowns,readTile,...hint});
  for(const text of ['13 tap','tap 13'])assert.deepEqual(said(await find(text)),['Tapiolantie 13, Espoo','Tapaninkatu 13, Helsinki'],text);
  assert.ok((await find('13 tap')).every(place=>place.suggested),'a suggestion is never taken by itself');
  // Where the device is set to be is enough to suggest, and a named town beats both.
  assert.deepEqual(said(await find('13 tap',{guess:near})),['Tapiolantie 13, Espoo','Tapaninkatu 13, Helsinki']);
  assert.deepEqual(said(await find('13 tap, Helsinki')),['Tapaninkatu 13, Helsinki']);
  assert.deepEqual(await find('13 tap',{}),[]);
  // Without the number the streets are still a start.
  assert.deepEqual((await find('99 tapio')).map(place=>[place.name,place.type]),[['Tapionraitti','street'],['Tapiolantie','street']]);
});

test('a street that many towns have is found in the towns around, also when the catalog names only distant ones',async()=>{
  const {readTile}=town(greater),helsinki=[24.94,60.17],distant=[street('Tapiolantie',27.12,62.62,'Suonenjoki'),street('Tapiolantie',28.19,61.06,'Lappeenranta')];
  const streets=async query=>query.includes(',')?inTowns(query):distant;
  assert.deepEqual(said(await findAddress(parseAddress('Tapiolantie 13'),{streets,readTile,near:helsinki})),['Tapiolantie 13, Espoo']);
});

test('without another hint, a street near home comes before the same street far away',async()=>{
  const {readTile}=town({...greater,streets:[...greater.streets,['Tapiolantie',[[27.118,62.62],[27.122,62.62]]]],houses:[...greater.houses,['13',[27.12,62.6201]]]}),helsinki=[24.94,60.17];
  const distant=[street('Tapiolantie',27.12,62.62,'Suonenjoki')],streets=async query=>query.includes(',')?inTowns(query):distant;
  assert.deepEqual(said(await findAddress(parseAddress('Tapiolantie 13'),{streets,readTile})),['Tapiolantie 13, Suonenjoki']);
  assert.deepEqual(said(await findAddress(parseAddress('Tapiolantie 13'),{streets,readTile,guess:helsinki})),['Tapiolantie 13, Espoo','Tapiolantie 13, Suonenjoki']);
});

test('a small street the catalog misses is suggested too, in the town its neighbours are in',async()=>{
  const {readTile}=town(greater),near=[24.805,60.176];
  // Helsinki is closer than Espoo as the crow flies.
  assert.deepEqual(said(await findAddress(parseAddress('4 pikku'),{streets:inTowns,readTile,near})),['Pikkukuja 4, Espoo']);
  assert.deepEqual(said(await findAddress(parseAddress('Pikkukuja 4'),{streets:inTowns,readTile,near})),['Pikkukuja 4, Espoo']);
  assert.deepEqual(said(await findAddress(parseAddress('4 pikku'),{streets:none,readTile,near})),['Pikkukuja 4'],'an unknown town is left out');
  // In the middle of a town there is no doubt, also when the catalog knows none of the streets around.
  const centre=town({streets:[['Aleksanterinkatu',[[24.944,60.169],[24.955,60.169]]]],houses:[['5',[24.9535,60.1691]]]});
  assert.deepEqual(said(await findAddress(parseAddress('Aleksanterinkatu 5'),{streets:none,readTile:centre.readTile,near:[24.94,60.17]})),['Aleksanterinkatu 5, Helsinki']);
});

test('addresses are written the way the country does',()=>{
  assert.equal(writtenAddress('Tapiolantie','13',['Espoo','Uusimaa','Finland']),'Tapiolantie 13');
  assert.equal(writtenAddress('Bedford Avenue','200',['New York','United States']),'200 Bedford Avenue');
});
