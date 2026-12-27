import {cashuTokens, containsCashu, PAYMENT_COPY} from './cashu-content.ts';
import type {Money} from './order-next-step.ts';
import type {MoneyFound} from './wallet/gone.ts';
import {orderLines, type DeliveryCost} from './delivery-cost.ts';

export interface MoneyMessage {
  id:string; text:string; mine:boolean; system?:boolean; context?:{order_id?:string};
  /** What became of the money in it, once this device has found out. */
  money?:MoneyFound;
  /** How much of it reached this person's wallet, after fees. */
  came?:string;
  delivery?:string;
}
/** Mints keep a small fee from each payment, so somebody who has only the money they were paid
 * cannot send all of it back. This much is still the whole refund. */
export const leastRefund = (amount:number) => Math.max(1, amount - Math.min(200, Math.max(12, Math.ceil(amount / 50))));

type Line = {price:string; currency:string; quantity:number};
type SatsFor = (line:Line)=>number|null|undefined;
/** What an order comes to in sats now, when every price in it is known and can be converted. */
export function orderSats(order:{items:readonly Line[];deliveryCost?:DeliveryCost}, satsFor:SatsFor):number|undefined {
  const parts = orderLines(order).filter((line, index) => index < order.items.length || Number(line.price) > 0).map(line => satsFor(line));
  return parts.length && parts.every(value => value) ? parts.reduce<number>((sum, value) => sum + value!, 0) : undefined;
}
/** How far from that a request may be. Exchange rates move a little between asking and paying, so only a price in sats is exact. */
const room = (order:{items:readonly Line[]}, agreed:number) => order.items.every(item => /^(TEST)?SATS?$/i.test(item.currency)) ? 0 : Math.ceil(agreed / 10);
/** The same, when much more than that is asked for. */
export function askedMore(order:{items:readonly Line[];deliveryCost?:DeliveryCost}, asked:number, satsFor:SatsFor):number|undefined {
  const agreed = orderSats(order, satsFor);
  return agreed && asked > agreed + room(order, agreed) ? agreed : undefined;
}
/** The same, when much less than that is asked for. The rest is not owed. */
export function askedLess(order:{items:readonly Line[];deliveryCost?:DeliveryCost}, asked:number, satsFor:SatsFor):number|undefined {
  const agreed = orderSats(order, satsFor);
  return agreed && asked > 0 && asked < agreed - room(order, agreed) ? agreed : undefined;
}

interface MoneyOrder {id:string; status:string; escrowTradeId?:string; payment?:{status:string; missing?:readonly string[]}|null}

/** Which of a buyer's payment messages pay something else. A code sent for several orders pays one of them: the one whose
 * seller says that the money came, else the first that is still open. The others still have to be paid. Whoever got the
 * code in another chat before (`given`) has that money, too. The messages come oldest first. */
export function paysOther(messages:readonly (MoneyMessage & {given?:boolean})[], orders:readonly MoneyOrder[]):Set<string> {
  const pays = new Map<string, {rank:number; order:string}>(), codes = new Map<string, {code:string; order:string}>();
  for (const message of messages) {
    if (!message.mine || message.money === 'kept' || message.delivery === 'failed') continue;
    const order = orders.find(order => order.id === message.context?.order_id);
    const code = order || message.given ? cashuTokens(message.text)[0] : undefined;
    if (!code) continue;
    const rank = order?.payment?.status === 'received' ? 0 : order?.status === 'cancelled' ? 2 : 1, best = pays.get(code), to = order?.id ?? '';
    codes.set(message.id, {code, order:to});
    if (!best || rank < best.rank) pays.set(code, {rank, order:to});
  }
  return new Set([...codes].filter(([, {code, order}]) => pays.get(code)!.order !== order).map(([id]) => id));
}

/** Where a direct payment is now, the message whose money this person can still move, and the one that sent it back.
 * The phones follow the same rules. `whole` tells whether a payment code covers what was asked for, or what is sent back of it. */
export function directMoney<T extends MoneyMessage>(order:MoneyOrder, buyer:boolean, messages:readonly T[], whole:(text:string, refund:boolean)=>boolean):{money?:Money; message?:T; refund?:T; came?:string; lost?:T} {
  if (!order.payment || order.escrowTradeId) return {};
  // Newest first, from the person who sent it.
  const about = messages.filter(message => !message.system && message.context?.order_id === order.id).reverse();
  const sent = (mine:boolean) => about.filter(message => message.mine === mine && containsCashu(message.text) && whole(message.text, false));
  // Another device of this person got or sent the message without the code in it.
  const copied = (message:T) => message.text === PAYMENT_COPY;
  // The seller has said that this never reached them, so it pays nothing. The buyer may know better: they took it back.
  const lost = (message:T) => message.money !== 'kept' && !!order.payment?.missing?.includes(message.id), open = order.status !== 'cancelled';
  if (order.status === 'cancelled') {
    let elsewhere = false;
    for (const message of about.filter(message => message.mine !== buyer)) {
      if (copied(message)) { if (!buyer) return {money:'returning'}; elsewhere = true; continue; }
      if (!containsCashu(message.text) || !whole(message.text, true)) continue;
      if (!message.money) return buyer ? {money:'returning', message, refund:message} : {money:'returning', refund:message};
      if (message.money === (buyer ? 'kept' : 'gone')) return {money:'returned', refund:message, ...(buyer && message.came ? {came:message.came} : {})};
      // Another device of the buyer's collected it, unless the seller took it back. The seller knows which.
      if (buyer) elsewhere = true;
    }
    if (elsewhere) return {money:'returned-elsewhere'};
  }
  // Whatever the buyer sent waits to be collected, also when the seller asks for another amount now.
  // Once the seller has said that it arrived, another code is not this order's payment.
  const payments = sent(buyer).filter(message => !open || !lost(message)), waiting = order.payment.status === 'received' ? undefined : (buyer ? about.filter(message => message.mine && containsCashu(message.text)) : payments).find(message => !message.money && !lost(message));
  if (waiting) return {money:'sent', message:waiting};
  const newest = buyer && open ? about.find(message => message.mine && (containsCashu(message.text) || copied(message))) : undefined;
  if (newest && lost(newest)) return {money:'again'};
  let gone:T|undefined;
  for (const message of payments) {
    const {money, came} = message;
    // An open order can still be paid, so there the price stays the amount.
    if (money === 'kept') return buyer ? {money:'back', ...(came && order.status === 'cancelled' ? {came} : {})} : {money:'taken'};
    if (buyer) return {money:'taken'};
    // There is nothing in it for the seller.
    gone ??= message;
  }
  if (gone && order.payment.status !== 'received') {
    const code = cashuTokens(gone.text)[0], at = (message:T) => message.context?.order_id;
    const other = messages.some(message => !message.mine && message.money === 'kept' && at(message) && at(message) !== order.id && cashuTokens(message.text)[0] === code);
    return {money: other ? 'other-order' : 'gone', lost:gone};
  }
  const copy = buyer ? about.find(message => message.mine && copied(message)) : undefined;
  return copy ? {money: lost(copy) ? 'taken' : 'elsewhere'} : {};
}

/** How often money that this person sent for this order came back or got lost. Paying again is then a new payment. */
export const takenBack = (order:MoneyOrder, messages:readonly MoneyMessage[]) => messages.filter(message => message.mine && message.context?.order_id === order.id && (message.money === 'kept' || order.payment?.missing?.includes(message.id))).length;
/** The buyer's payments that never reached this seller. Asking for the money again names them, so that the buyer's app lets them pay. */
export function missingMoney(order:MoneyOrder, messages:readonly MoneyMessage[]):string[] {
  const gone = messages.filter(message => !message.mine && !message.system && message.money === 'gone' && message.context?.order_id === order.id && containsCashu(message.text)).map(message => message.id);
  return [...new Set([...(order.payment?.missing ?? []), ...gone])].slice(-20);
}
