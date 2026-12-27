/** Payments for orders that were started here and have not reached the other person yet. Only what they are for is kept, never the money. */
const KEY = 'iris-market:unfinished-payments:v1', LIMIT = 64;
interface PayableOrder {id:string; payment?:{mint:string; amount:string}}
export interface Unfinished {name:string; mint?:string; amount?:string}

/** The same payment keeps its name, so trying again never pays twice. `round` tells a new payment from another try at the same one. */
export const paymentName = (order:PayableOrder, {returning = false, round = 0} = {}) => `${returning ? 'order-return' : 'order-payment'}:${order.id}:${order.payment?.mint}:${order.payment?.amount}${round ? ':' + round : ''}`;

/** The order a payment is for. Its number has a colon in it, too. */
export const orderOf = (name:string) => /^order-(?:payment|return):(.+?):https?:\/\//.exec(name)?.[1] ?? '';

let kept:Unfinished[] = [];
/** On their way right now. A page that closes forgets this, and the payment is unfinished again. */
const moving = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };
/** Older versions kept the name alone. */
const read = (value:any):Unfinished|undefined => typeof value === 'string' ? {name:value} : typeof value?.name === 'string' ? value : undefined;
function all():Unfinished[] {
  try {
    const saved:unknown = JSON.parse(globalThis.localStorage.getItem(KEY) ?? '[]');
    if (Array.isArray(saved)) kept = saved.map(read).filter(entry => !!entry);
  } catch { /* Without storage they last as long as the page. */ }
  return kept;
}
function keep(next:Unfinished[]) {
  kept = next.slice(-LIMIT);
  try { if (kept.length) globalThis.localStorage.setItem(KEY, JSON.stringify(kept)); else globalThis.localStorage.removeItem(KEY); } catch { /* See above. */ }
  changed();
}
/** Money that was taken back in the wallet, before its code reached anybody, still has to be paid. That payment has a name of its own. */
export function openName(name:string, takenBack:(name:string)=>boolean) {
  let open = name;
  for (let next = 1; takenBack(open); next++) open = `${name}:again${next}`;
  return open;
}
/** Whether `name` is that payment, or the one that took its place. */
export const samePayment = (name:string, payment:string) => name === payment || name.startsWith(payment + ':again');
export const unfinishedPayments = () => all();
/** What was started for an order and is neither with the other person nor on its way there. */
export const unfinishedFor = (order:string) => all().filter(({name}) => orderOf(name) === order && !moving.has(name));
export const paymentUnfinished = (name:string) => all().some(entry => samePayment(entry.name, name));
export const paymentMoving = (name:string) => [...moving].some(other => samePayment(other, name));
export const paymentStarted = (name:string, money:{mint?:string; amount?:string} = {}) => { if (!all().some(entry => entry.name === name)) keep([...all(), {name, ...money}]); };
export const paymentOver = (name:string) => { if (all().some(entry => entry.name === name)) keep(all().filter(entry => entry.name !== name)); };
/** Runs what carries a payment to the other person. Until it ends nobody has to finish anything. */
export async function carrying<T>(name:string, task:() => Promise<T>):Promise<T> {
  moving.add(name); changed();
  try { return await task(); } finally { moving.delete(name); changed(); }
}
export function onPaymentsChanged(listener:() => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
