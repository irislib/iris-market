import {containsCashu} from './cashu-content.ts';
import type {Money} from './order-next-step.ts';
import type {MoneyFound} from './wallet/gone.ts';

export interface MoneyMessage {
  id:string; text:string; mine:boolean; system?:boolean; context?:{order_id?:string};
  /** What became of the money in it, once this device has found out. */
  money?:MoneyFound;
}
/** Mints keep a small fee from each payment, so somebody who has only the money they were paid
 * cannot send all of it back. This much is still the whole refund. */
export const leastRefund = (amount:number) => Math.max(1, amount - Math.min(200, Math.max(12, Math.ceil(amount / 50))));

interface MoneyOrder {id:string; status:string; escrowTradeId?:string; payment?:{status:string}|null}

/** Where a direct payment is now, the message whose money this person can still move, and the one that sent it back.
 * The phones follow the same rules. `whole` tells whether a payment code covers what was asked for, or what is sent back of it. */
export function directMoney<T extends MoneyMessage>(order:MoneyOrder, buyer:boolean, messages:readonly T[], whole:(text:string, refund:boolean)=>boolean):{money?:Money; message?:T; refund?:T} {
  if (!order.payment || order.escrowTradeId) return {};
  // Newest first, from the person who sent it.
  const about = messages.filter(message => !message.system && message.context?.order_id === order.id).reverse();
  const sent = (mine:boolean) => about.filter(message => message.mine === mine && containsCashu(message.text) && whole(message.text, mine !== buyer));
  if (order.status === 'cancelled') for (const message of sent(!buyer)) {
    if (!message.money) return buyer ? {money:'returning', message, refund:message} : {money:'returning', refund:message};
    if (message.money === (buyer ? 'kept' : 'gone')) return {money:'returned', refund:message};
    // Otherwise the seller took it back, so it was never returned.
  }
  const payments = sent(buyer), waiting = payments.find(message => !message.money);
  if (waiting) return {money:'sent', message:waiting};
  for (const {money} of payments) {
    if (money === 'kept') return {money:buyer ? 'back' : 'taken'};
    if (buyer) return {money:'taken'};
    // There is nothing in it for the seller.
  }
  // Another device of this person got the message without the code in it.
  return buyer && about.some(message => message.mine && message.text === 'Cashu payment') ? {money:'elsewhere'} : {};
}

/** How often this person took back money they sent for this order. Paying again is then a new payment. */
export const takenBack = (order:MoneyOrder, messages:readonly MoneyMessage[]) => messages.filter(message => message.mine && message.money === 'kept' && message.context?.order_id === order.id).length;
