import type {Coordinates,DeliveryRequest,Order,Shipment,StopStatus} from './orders.ts'

/** The stop a seller's delivery goes to when the order has no route of its own: the buyer's address. */
export const DELIVER_TO='deliver-to';
export const LOCATION_TTL=120;
export interface LiveStop {id:string;label:string;status:StopStatus;coordinates?:Coordinates}
/** Everything the delivery map may know: no address, person or order. */
export interface LiveMap {/** People go, not a parcel. */ride?:boolean;stops:LiveStop[];location?:{coordinates:Coordinates;at:number}}
export interface Live {map:LiveMap;title?:string;detail?:string}
type LiveOrder=Pick<Order,'status'|'seller'|'shipment'|'deliverTo'|'deliveryRequest'>

/** Two devices rarely agree on the second, so a position may seem to come from a little ahead. */
const CLOCK_DIFFERENCE=120;
/** Whether a position sent at `at` is recent enough to show. */
export const isCurrent=(at:number,now:number)=>at<=now+CLOCK_DIFFERENCE&&now-at<LOCATION_TTL;
const underWay=(order:LiveOrder)=>order.status==='accepted'||order.status==='in-transit';
const shared=(shipment:Shipment|undefined,now:number)=>{
  const here=shipment?.location;
  return here&&isCurrent(here.at,now)?{coordinates:here.coordinates,at:here.at}:undefined;
};

/**
 * What everyone in an order sees while its delivery is under way. The app core follows the
 * same rules, see shared/live-delivery/vectors.json. `job` is the courier's own order when
 * the viewer booked one for these goods.
 */
export function liveDelivery(order:LiveOrder,job:LiveOrder|undefined,viewer:string,now=Math.floor(Date.now()/1000)):Live|null {
  if(order.status==='requested')return order.deliveryRequest?asked(order.deliveryRequest):null;
  if(!underWay(order))return null;
  const route=job&&underWay(job)?job:order;
  const location=shared(route.shipment,now)??shared(order.shipment,now);
  let stops:LiveStop[]=(route.shipment?.stops??[]).map(({id,label,status,coordinates})=>({id,label,status,...(coordinates?{coordinates}:{})}));
  if(!stops.length){
    // The buyer's address is a stop only once someone is on the way to it.
    if(!location)return null;
    const home=order.deliverTo?.coordinates??order.shipment.location?.destination;
    if(order.deliverTo)stops=[{id:DELIVER_TO,label:'Delivery',status:'pending',...(home?{coordinates:home}:{})}];
  }
  if(!location&&!stops.some(stop=>stop.coordinates))return null;
  const driving=!!route.deliveryRequest&&route.seller===viewer||route.shipment?.location?.courierPubkey===viewer;
  return {map:{...ride(route.deliveryRequest),stops,...(location?{location}:{})},...(location?remaining(stops,location.coordinates,driving):{})};
}

const ride=(job:DeliveryRequest|undefined)=>job?.passengers?{ride:true}:{};
/** The trip a courier or driver is asked to take, so they can judge it before accepting. */
function asked(job:DeliveryRequest):Live|null {
  const {pickup,destination}=job;
  if(!pickup.coordinates||!destination.coordinates)return null;
  const trip=meters(pickup.coordinates,destination.coordinates);
  return {title:`${distance(trip)} trip`,detail:about(minutes(trip)),map:{...ride(job),stops:[{id:'pickup',label:'Pickup',status:'pending',coordinates:pickup.coordinates},{id:'destination',label:'Destination',status:'pending',coordinates:destination.coordinates}]}};
}
function remaining(stops:LiveStop[],here:Coordinates,driving:boolean):{title?:string;detail?:string} {
  const arrived=stops.findIndex(stop=>stop.status==='arrived'),next=arrived>=0?arrived:stops.findIndex(stop=>stop.status!=='completed');
  const stop=stops[next],last=next===stops.length-1;
  if(!stop?.coordinates)return {};
  const away=meters(here,stop.coordinates),label=stop.label.trim();
  const name=!label?'the next stop':label.toLowerCase()==='pickup'?'pickup':label;
  if(last&&away<150)return {title:'Arriving now'};
  const time=about(minutes(away));
  return {title:!last&&stop.status==='arrived'?`At ${name}`:last?`${time} ${driving?'to go':'away'}`:`${time} to ${name}`,detail:distance(away)};
}
function meters(from:Coordinates,to:Coordinates):number {
  const rad=Math.PI/180,a=from[1]*rad,b=to[1]*rad,dy=b-a,dx=(to[0]-from[0])*rad;
  return 2*6_371_000*Math.asin(Math.min(1,Math.sqrt(Math.sin(dy/2)**2+Math.cos(a)*Math.cos(b)*Math.sin(dx/2)**2)));
}
/** Streets are longer than the straight line, and long trips use faster roads. */
function minutes(away:number):number {
  const km=away/1000*1.35;
  return Math.max(1,Math.ceil(km/Math.min(18+km,70)*60));
}
const about=(count:number)=>count<=10?`About ${count} min`:count<=60?`About ${Math.ceil(count/5)*5} min`:`About ${Math.ceil(count/60)} h`;
const distance=(away:number)=>away<975?`${Math.max(50,Math.round(away/50)*50)} m`:away<9950?`${(Math.round(away/100)/10).toFixed(1)} km`:`${Math.round(away/1000)} km`;
