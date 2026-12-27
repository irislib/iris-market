import { element as node } from '../dom.ts';
import { nextTransportStop, transportProgress } from '../transport-job.ts';
import { nothingLeft } from '../order-next-step.ts';
import { dateTime, orderStatusLabel } from './format.ts';
import { orderPrice } from './summary.ts';
import { createUserName, warmProfiles } from '../people.ts';
import { createStaticImage } from '../media.ts';

/** An order row. Built as a plain element because the courier workspace also lists it. */
export function createOrderCard(order, {owner, deliveries, step, trip, unread, price, onOpen, image}:{owner?:string;/** A courier's job in one line: how far, from where and to where. */trip?:string;deliveries:boolean;step?:{yours:boolean;title:string;key:string};unread:boolean;price:(item:any)=>string;onOpen:()=>void;image?:string}):HTMLElement {
  const card = node('button', undefined, 'order-card'); card.type = 'button'; card.onclick = onOpen;
  const text = node('div', undefined, 'order-card-copy'), amount = node('div', undefined, 'order-card-aside');
  const items = order.items?.map(item => item.title).join(', ') || 'Order';
  // Name the other person, so two orders for the same item can be told apart.
  const other = owner && order.seller === owner ? order.buyer : owner && order.buyer === owner ? order.seller : '', named = /^[0-9a-f]{64}$/.test(other);
  // Every job has the same service, so the customer comes first.
  const customer = named && !!order.deliveryRequest && order.seller === owner;
  const title = node('span', customer ? undefined : items, 'order-card-title');
  if (customer) title.append(createUserName(other));
  if (unread) { const dot = node('span', undefined, 'unread-dot'); dot.setAttribute('aria-hidden', 'true'); title.append(dot, node('span', 'Unread update', 'unread-label')); }
  text.append(title);
  if (deliveries) {
    const stop = nextTransportStop(order, owner), progress = transportProgress(order);
    if (stop && !order.deliveryRequest) text.append(node('span', `${stop.status === 'arrived' ? 'At' : 'Next'}: ${stop.label || 'Stop'}${stop.address ? ` · ${stop.address}` : ''}`, 'order-next-label'));
    if (progress.total && !order.deliveryRequest) text.append(node('span', `${progress.completed} of ${progress.total} stops completed`, 'small muted'));
  }
  if (trip) text.append(node('span', trip, 'order-next-label'));
  // Whose move it is, without opening the order.
  if (step && !nothingLeft(step.key)) text.append(node('span', step.title, `order-card-step${step.yours ? ' yours' : ''}`));
  const meta = node('span', `${dateTime(order.createdAt)}${order.escrowTradeId ? ' · Protected' : ''}${order.items?.[0]?.quantity > 1 ? ` · ${order.items[0].quantity} items` : ''}`, 'small muted');
  if (customer) meta.prepend(items, ' · '); else if (named) meta.prepend(createUserName(other), ' · ');
  if (named) warmProfiles([other]);
  text.append(meta);
  amount.append(node('span', orderPrice(order, price), 'order-card-price'), node('span', orderStatusLabel(order, step?.key), `order-status order-status-${order.status}`));
  if (image) { const thumb = node('div', undefined, 'order-card-thumb'); thumb.append(createStaticImage(image, {width: 128, height: 128, square: true, alt: '', fallback: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'})); card.append(thumb); }
  card.append(text, amount); return card;
}
