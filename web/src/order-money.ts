import {cashuTokens, containsCashu, PAYMENT_COPY} from './cashu-content.ts';
import {moneyNames, sameMoney} from './cashu-coins.ts';
import type {Money} from './order-next-step.ts';
import type {MoneyFound} from './wallet/gone.ts';
import {orderLines, type DeliveryCost} from './delivery-cost.ts';
import type {TookBack} from './order-types.ts';

export interface MoneyMessage {
  id:string; text:string; mine:boolean; createdAt?:number; system?:boolean; context?:{order_id?:string};
  /** What became of the money in it, once this device has found out. */
  money?:MoneyFound;
  /** How much of it reached this person's wallet, after fees. */
  came?:string;
  /** Its sender said that they took the money back. */
  tookBack?:true;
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

/** What people said about money they took back, for the chat with each of them. A message is named with who sent it. */
export function toldTakenBack(orders:readonly {buyer:string; seller:string; tookBack?:TookBack}[], owner?:string):Map<string, Set<string>> {
  const told = new Map<string, Set<string>>();
  for (const {buyer, seller, tookBack} of orders) if (tookBack) {
    const mine = buyer === owner, peer = mine ? seller : buyer;
    if (!mine && seller !== owner) continue;
    const names = [...(tookBack.buyer ?? []).map(id => `${mine}${id}`), ...(tookBack.seller ?? []).map(id => `${!mine}${id}`)];
    told.set(peer, new Set([...(told.get(peer) ?? []), ...names]));
  }
  return told;
}
/** The word of whoever sent it counts more than a guess at what became of it, but not more than money that is here. */
export const afterTakingBack = <T extends MoneyMessage>(message:T, told?:ReadonlySet<string>):T =>
  told?.has(`${message.mine}${message.id}`) && !(message.money === 'kept' && !message.mine) ? {...message, tookBack:true, money:message.mine ? 'kept' : 'gone'} : message;

interface MoneyOrder {id:string; status:string; escrowTradeId?:string; payment?:{status:string; missing?:readonly string[]}|null}

/** Which of a buyer's payment messages pay something else. A code sent for several orders pays one of them: the one whose
 * seller says that the money came, else the first that is still open. The others still have to be paid. Whoever got the
 * code in another chat before (`given`) has that money, too. The messages come oldest first. */
export function paysOther(messages:readonly (MoneyMessage & {given?:boolean})[], orders:readonly MoneyOrder[]):Set<string> {
  const nameOf = moneyNames(), pays = new Map<string, {rank:number; order:string}>(), codes = new Map<string, {code:string; order:string}>();
  const orderById = new Map<string, MoneyOrder>();
  for (const order of orders) orderById.set(order.id, order);
  for (const message of messages) {
    if (!message.mine || message.money === 'kept' || message.delivery === 'failed') continue;
    const orderId = message.context?.order_id;
    const order = orderId ? orderById.get(orderId) : undefined;
    const sent = order || message.given ? cashuTokens(message.text)[0] : undefined;
    if (!sent) continue;
    const code = nameOf(sent);
    const rank = order?.payment?.status === 'received' ? 0 : order?.status === 'cancelled' ? 2 : 1, best = pays.get(code), to = order?.id ?? '';
    codes.set(message.id, {code, order:to});
    if (!best || rank < best.rank) pays.set(code, {rank, order:to});
  }
  return new Set([...codes].filter(([, {code, order}]) => pays.get(code)!.order !== order).map(([id]) => id));
}

/** Two devices that send at the same moment don't know of each other yet, in seconds. */
const AT_ONCE = 120;
/** Of payments that went out at once, whoever collects takes the oldest and whoever takes one back the newest, so both
 * can move at the same time. The messages come newest first. */
const toCollect = <T extends MoneyMessage>(waiting:readonly T[]):T|undefined =>
  waiting.filter(message => (waiting[0].createdAt ?? 0) - (message.createdAt ?? 0) <= AT_ONCE).at(-1);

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
    const back = about.filter(message => message.mine !== buyer);
    // Whoever has the money back already is done, also when the seller sent it twice.
    const here = buyer ? back.find(message => message.money === 'kept' && containsCashu(message.text) && whole(message.text, true)) : undefined;
    for (const message of here ? [here] : back) {
      // Whoever took it back never returned it.
      if (message.tookBack) continue;
      if (copied(message)) { if (!buyer) return {money:'returning'}; elsewhere = true; continue; }
      if (!containsCashu(message.text) || !whole(message.text, true)) continue;
      if (!message.money) {
        if (!buyer) return {money:'returning', refund:message};
        const one = toCollect(back.filter(other => !other.tookBack && !other.money && containsCashu(other.text) && whole(other.text, true)))!;
        return {money:'returning', message:one, refund:one};
      }
      if (message.money === (buyer ? 'kept' : 'gone')) return {money:'returned', refund:message, ...(buyer && message.came ? {came:message.came} : {})};
      // Another device of the buyer's collected it, unless the seller took it back. The seller knows which.
      if (buyer) elsewhere = true;
    }
    if (elsewhere) return {money:'returned-elsewhere'};
  }
  // Whatever the buyer sent waits to be collected, also when the seller asks for another amount now.
  // Once the seller has said that it arrived, another code is not this order's payment.
  const payments = sent(buyer).filter(message => open ? !lost(message) : buyer || !message.tookBack), still = order.payment.status === 'received' ? [] : (buyer ? about.filter(message => message.mine && containsCashu(message.text)) : payments).filter(message => !message.money && !lost(message));
  const waiting = buyer ? still[0] : toCollect(still);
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
    const other = messages.some(message => !message.mine && message.money === 'kept' && at(message) && at(message) !== order.id && cashuTokens(message.text).slice(0, 1).some(paid => sameMoney(paid, code)));
    return {money: other ? 'other-order' : 'gone', lost:gone};
  }
  const copy = buyer ? about.find(message => message.mine && copied(message)) : undefined;
  return copy ? {money: copy.tookBack ? 'back' : lost(copy) ? 'taken' : 'elsewhere'} : {};
}

/** Whether the money a seller got for this order is what another order was paid with. `received` are the orders whose money came. */
export function paidAnother(order:MoneyOrder, messages:readonly MoneyMessage[], received:ReadonlySet<string>):boolean {
  const codes = (of:(id?:string)=>boolean) => messages.filter(message => !message.mine && of(message.context?.order_id)).flatMap(message => cashuTokens(message.text).slice(0, 1));
  const there = codes(id => !!id && id !== order.id && received.has(id));
  return there.length > 0 && codes(id => id === order.id).some(code => there.some(paid => sameMoney(paid, code)));
}

/** Money that went out more than once for an order: what the buyer paid, or with `back` what the seller sent back.
 * `open` are the payments that nobody has collected yet, newest first, so that both devices offer to take back the same
 * one. `both` when none is left to take back, `one` when another one is gone, and nobody has said why. Empty when it went out once. */
export function sentTwice<T extends MoneyMessage>(order:MoneyOrder, buyer:boolean, messages:readonly T[], whole:(text:string, refund?:boolean)=>boolean, back = false):{open:T[]; both?:boolean; one?:boolean} {
  const due = order.payment, received = due?.status === 'received', mine = buyer !== back;
  if (!due || order.escrowTradeId || (back ? order.status !== 'cancelled' : order.status === 'cancelled' && !received)) return {open:[]};
  const nameOf = moneyNames(), paid = new Map<string, T>();
  for (const message of messages) {
    if (message.mine !== mine || message.system || message.context?.order_id !== order.id || message.delivery === 'failed' || due.missing?.includes(message.id)) continue;
    // This person took it back, or the other one did.
    if (message.tookBack || (message.money === 'kept' ? mine : message.money === 'gone' && !mine && !back)) continue;
    // Another device's payment can come here without the code in it.
    const name = message.text === PAYMENT_COPY ? message.id : containsCashu(message.text) && whole(message.text, back) ? nameOf(cashuTokens(message.text)[0]) : '';
    if (name && !paid.has(name)) paid.set(name, message);
  }
  const all = [...paid.values()], untouched = (message:T) => !message.money && message.text !== PAYMENT_COPY;
  const near = (one:T, other:T) => one !== other && Math.abs((one.createdAt ?? 0) - (other.createdAt ?? 0)) <= AT_ONCE;
  const open = all.filter(untouched).reverse(), first = open[0], gone = all.filter(message => message.money === 'gone');
  if (!first) return {open, both: mine ? gone.some(one => gone.some(other => near(one, other))) : all.filter(message => message.money === 'kept').length > 1};
  // One that is gone may have been taken back on another device before this one went out.
  const counts = (message:T) => untouched(message) || near(message, first) || (mine ? received && !back : message.money === 'kept');
  // The seller confirmed the one that is gone.
  return all.some(message => message !== first && counts(message)) ? {open, one: mine && gone.length > 0 && (back || !received)} : {open:[]};
}

/** How often money that this person sent for this order came back or got lost. Paying again is then a new payment. */
export const takenBack = (order:MoneyOrder, messages:readonly MoneyMessage[], reused?:ReadonlySet<string>) => messages.filter(message => message.mine && message.context?.order_id === order.id && (message.money === 'kept' || order.payment?.missing?.includes(message.id) || reused?.has(message.id))).length;
/** The buyer's payments that never reached this seller. Asking for the money again names them, so that the buyer's app lets them pay. */
export function missingMoney(order:MoneyOrder, messages:readonly MoneyMessage[]):string[] {
  const gone = messages.filter(message => !message.mine && !message.system && message.money === 'gone' && message.context?.order_id === order.id && containsCashu(message.text)).map(message => message.id);
  return [...new Set([...(order.payment?.missing ?? []), ...gone])].slice(-20);
}
