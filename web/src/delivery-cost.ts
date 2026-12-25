/** What a seller charges to bring an order: published with the listing and fixed in the order.
 * The phones follow the same rules. */
export interface DeliveryCost {price:string;currency:string}
type Tags=readonly (readonly string[])[];

const validPrice=(price:unknown):price is string=>typeof price==='string'&&/^\d+(?:\.\d{1,8})?$/.test(price)&&price.length<=24;
export const validDeliveryCost=(value:unknown):value is DeliveryCost=>validPrice((value as DeliveryCost)?.price)&&typeof (value as DeliveryCost).currency==='string'&&/^[A-Z]{3,12}$/.test((value as DeliveryCost).currency);

/** Other shops write the same tag: `shipping`, `Free` or `Added Cost`, amount, currency. */
export function deliveryCostFromTags(tags:Tags,listingCurrency:string):DeliveryCost|undefined {
  const found=tags.filter(tag=>tag[0]==='shipping');
  // Two different answers are no answer.
  if(found.length!==1)return undefined;
  const kind=String(found[0][1]??'').trim().toLowerCase();
  const price=['free','free/pickup'].includes(kind)?'0':kind==='added cost'?String(found[0][2]??'').trim():undefined;
  const cost={price,currency:(found[0][3]?.trim()||listingCurrency).toUpperCase()};
  // One order has one total, so both prices share a currency.
  return validDeliveryCost(cost)&&cost.currency===listingCurrency.toUpperCase()?cost:undefined;
}
export const deliveryCostTag=(price:string,currency:string)=>['shipping',Number(price)===0?'Free':'Added Cost',price,currency.toUpperCase()];

/** One order is one delivery, so a basket costs its dearest one. Nothing when the seller has not
 * named every price: then the two of them agree on it. */
export function deliveryCostOf(listings:readonly {deliveryCost?:DeliveryCost}[]):DeliveryCost|undefined {
  const costs=listings.map(listing=>listing.deliveryCost);
  if(!costs.length||costs.some(cost=>!cost||cost.currency!==costs[0]?.currency))return undefined;
  return costs.reduce((most,cost)=>Number(cost.price)>Number(most.price)?cost:most);
}

type Line={title?:string;price:string|number;currency:string;quantity:number};
/** Everything there is to pay for: each item, and the delivery. */
export function orderLines<T extends Line>(order:{items?:readonly T[];deliveryCost?:DeliveryCost}):T[] {
  const items=[...(order.items??[])];
  return order.deliveryCost?[...items,{title:'Delivery',...order.deliveryCost,quantity:1} as unknown as T]:items;
}
/** "Free delivery", or what it costs. */
export const deliveryLabel=(cost:DeliveryCost,price:(value:any)=>string)=>Number(cost.price)>0?`Delivery · ${price({...cost,quantity:1})}`:'Free delivery';
