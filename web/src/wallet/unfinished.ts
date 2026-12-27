/** Payments for orders that were started here and have not reached the other person yet. Only their names are kept, never the money. */
const KEY = 'iris-market:unfinished-payments:v1', LIMIT = 64;
interface PayableOrder {id:string; payment?:{mint:string; amount:string}}

/** The same payment keeps its name, so trying again never pays twice. `round` tells a new payment from another try at the same one. */
export const paymentName = (order:PayableOrder, {returning = false, round = 0} = {}) => `${returning ? 'order-return' : 'order-payment'}:${order.id}:${order.payment?.mint}:${order.payment?.amount}${round ? ':' + round : ''}`;

let kept:string[] = [];
function names():string[] {
  try {
    const saved:unknown = JSON.parse(globalThis.localStorage.getItem(KEY) ?? '[]');
    if (Array.isArray(saved)) kept = saved.filter(name => typeof name === 'string');
  } catch { /* Without storage they last as long as the page. */ }
  return kept;
}
function keep(next:string[]) {
  kept = next.slice(-LIMIT);
  try { if (kept.length) globalThis.localStorage.setItem(KEY, JSON.stringify(kept)); else globalThis.localStorage.removeItem(KEY); } catch { /* See above. */ }
}
export const paymentUnfinished = (name:string) => names().includes(name);
export const paymentStarted = (name:string) => { if (!paymentUnfinished(name)) keep([...names(), name]); };
export const paymentOver = (name:string) => { if (paymentUnfinished(name)) keep(names().filter(other => other !== name)); };
