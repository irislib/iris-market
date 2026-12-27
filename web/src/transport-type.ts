export type CourierType='parcel'|'passenger'|'both';
const clean=(value:string)=>value.normalize('NFKC').trim().toLowerCase();
const known=new Set(['courier','parcel','parcels','delivery','deliveries','passenger','passengers','ride','rides']);
export const isTransportTag=(value:string)=>known.has(clean(value));
/** Explicit service tags only: buying a car is not a driving gig. */
export function courierListingType(listing:{tags?:readonly string[]}):CourierType|null {
  const tags=new Set((listing.tags??[]).slice(0,64).map(clean));
  const passenger=['passenger','passengers','ride','rides'].some(tag=>tags.has(tag));
  const parcel=['parcel','parcels','delivery','deliveries'].some(tag=>tags.has(tag))||!passenger&&tags.has('courier');
  return passenger&&parcel?'both':passenger?'passenger':parcel?'parcel':null;
}
/** What people type when they look for one of these, whatever the listing calls itself. */
export const TRANSPORT_WORDS={passenger:'ride rides taxi lift driver',parcel:'courier couriers delivery deliveries parcel'} as const;
export function transportWords(listing:{tags?:readonly string[]}):string {
  const type=courierListingType(listing);
  return type==='both'?`${TRANSPORT_WORDS.passenger} ${TRANSPORT_WORDS.parcel}`:type?TRANSPORT_WORDS[type]:'';
}
/** The tags to ask servers for when somebody types one of those words. */
export function transportSearchTags(words:readonly string[]):string[] {
  return (['passenger','parcel'] as const).filter(type=>TRANSPORT_WORDS[type].split(' ').some(word=>words.includes(word)));
}
/** Phone apps post the category as "Transport", the web as "transport". */
export const isTransportCategory=(listing:{category?:string})=>clean(String(listing.category??''))==='transport';
/** A delivery or ride to book, rather than something to buy. */
export const isTransportService=(listing:{category?:string;tags?:readonly string[]})=>isTransportCategory(listing)||courierListingType(listing)!==null;
export function transportRequestLabel(listing:{tags?:readonly string[]}):string {
  const type=courierListingType(listing);
  return type==='parcel'?'Request delivery':type==='passenger'?'Request ride':'Request transport';
}
export function transportTypeTags(type:unknown):string[] {
  if(type===undefined||type===null||type===''||type==='none')return [];
  if(!['parcel','passenger','both'].includes(String(type)))throw Error('Choose a transport type.');
  return ['courier',...(type!=='passenger'?['parcel']:[]),...(type!=='parcel'?['passenger']:[])];
}
/** What a listing for this service says until somebody writes their own. */
export function serviceWords(type:CourierType,location=''):{title:string;description:string} {
  const title=type==='parcel'?'Deliveries':type==='passenger'?'Rides':'Deliveries and rides';
  return {title,description:`${title}${location.trim()?` in ${location.trim()}`:''}.`};
}
