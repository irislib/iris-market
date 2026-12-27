import steps from '../../shared/order-next-step/steps.json' with {type: 'json'};

/** What happens next in an order, for one person in it. The native apps use the same texts and test cases. */
type StepKey = keyof typeof steps;
/** Questions before cancelling share the texts, but are never a step of their own. */
type QuestionKey = Extract<StepKey, `cancel-${string}` | `archive-${string}` | `finish-${string}`>;
/** Added to whatever else is said, while the goods of an order that is over are still out there. */
type NoteKey = Extract<StepKey, `${string}-out-${string}` | `job-sale-over${string}` | 'courier-asks' | 'courier-owes' | 'courier-take-back' | 'courier-sent-back' | 'courier-sent' | 'courier-paid' | 'courier-twice' | 'job-money-first' | 'courier-gone' | 'courier-dropped' | `paid-twice${string}` | `returned-twice${string}` | 'paid-other' | 'pay-finish' | 'pay-moving' | 'return-finish' | 'return-moving' | 'unsent'>;
/** Where the money is that somebody paid a courier who cancelled: the courier has it, never collected it, or sent it back. */
/** `asked`: the courier waits for payment. The others are about one who cancelled. */
export type CourierMoney = 'asked'|'owed'|'take-back'|'sent-back'|'twice'|'sent'|'paid';
export type NextStepKey = Exclude<StepKey, QuestionKey | NoteKey>;
/** Where money sent straight to the seller is now, as far as this device knows:
 * sent and not collected, the same but its code is on another of the buyer's devices, collected though not confirmed (the
 * seller knows that they have it, the buyer only that somebody does), collected by somebody and asked for again by the seller,
 * taken back by the buyer, sent back by the seller, sent back and collected, or sent back though this device of the buyer’s has nothing to collect. */
export type Money = 'sent'|'elsewhere'|'taken'|'again'|'back'|'returning'|'returned'|'returned-elsewhere'|'gone'|'other-order';
export interface NextStep {
  key:NextStepKey; yours:boolean; title:string; detail:string
  /** A protected payment's own card already says this. */
  protected?:boolean
  /** Shown next to a protected payment too, whose card doesn’t say it. */
  apart?:boolean
}
/** Whether an order says what it costs: a line without a price is still open, and one where all of it costs nothing is free. */
export function openOrFree({items, deliveryCost}:{items:readonly {price?:string}[]; deliveryCost?:{price?:string}|null}):'open'|'free'|undefined {
  const prices = [...items, ...(deliveryCost ? [deliveryCost] : [])].map(line => /^\d+(\.\d+)?$/.test(line.price?.trim() ?? '') ? Number(line.price) : undefined);
  return prices.includes(undefined) ? 'open' : prices.length && prices.every(price => price === 0) ? 'free' : undefined;
}
export type Twice = 'paid'|'paid-one'|'paid-both'|'returned'|'returned-one'|'returned-both';
export interface OrderFacts {
  status:string; fulfillment?:string; escrowTradeId?:string;
  /** Something is wrong with a protected payment: tell or wait for help, money back asked, money on its way back or there,
   * or the escrow provider decided that the seller gets it. */
  trouble?:'tell'|'wait'|'return'|'returning'|'refunded'|'decided';
  /** A payment was started on this device and has not reached the other person: the one that is due now, which may be on
   * its way at this moment, or another. */
  unsent?:'due'|'moving'|'other';
  /** Two devices paid for it, or sent the money back, at the same moment. One of the payments can still be taken back,
   * unless both were collected. With `-one`, one of them is gone, and nobody has said why. */
  twice?:Twice;
  /** A payment for this order used money that had gone to another one. */
  reused?:boolean;
  /** The buyer who cancelled it has ordered the same again, such as with another escrow provider. */
  replaced?:boolean;
  /** The seller gave protected money back though nobody had asked for it: they cancelled. */
  givenBack?:boolean;
  /** The escrow provider decided that the money goes back. */
  decidedBack?:boolean;
  /** The escrow provider of a protected payment has not accepted yet, or said no. */
  helper?:'awaited'|'declined';
  /** The buyer's money for a protected order is locked. */
  locked?:boolean;
  /** Paying and releasing happen on another of this person's devices. */
  elsewhere?:boolean;
  /** The buyer says it is locked, but this seller’s device has not checked it yet. */
  checking?:boolean;
  /** The buyer has released the protected money. */
  released?:boolean; payment?:{status:string}|null;
  /** A direct payment, which the seller confirms in the order. */
  money?:Money;
  /** Nobody has said what it costs, or it costs nothing. */
  cost?:'open'|'free';
  /** The seller asks for more than the order comes to. */
  asksMore?:boolean;
  /** `ride`: people are going. The booking says how many; older apps leave it out, so a listing that takes only people says it too. */
  buyer?:string; deliveryRequest?:{collection?:{merchant?:string}|null;passengers?:number}; ride?:boolean; deliveryOrderId?:string;
  /** The sale that this delivery was booked for is cancelled, or its money went back. */
  saleOver?:boolean;
  /** The cancelled delivery of this order whose courier still has this person's money. */
  courierMoney?:CourierMoney;
  /** Status of the courier's own job, known only to the person who booked them. */
  courierStatus?:string;
  /** The last courier asked could not take it, and nobody else has been asked since. */
  courierDeclined?:boolean;
  /** It had left with a courier who then cancelled, and nobody else has it since. */
  stranded?:boolean;
  /** Somebody else in the order cancelled it or turned it down. */
  cancelledByOther?:boolean;
  /** The seller said no before accepting it. */
  declined?:boolean;
  /** It was on its way when it was cancelled. */
  left?:boolean;
  /** Somebody else than the buyer said that it has arrived. */
  reported?:boolean;
  /** Left out when an acknowledgment has expired. */
  pickupReceipt?:{state:string}; pickupAuthorization?:unknown; shipment?:{stops?:readonly unknown[]; trackingUrl?:string};
}

/** A courier who was booked for this person's own sale collects the parcel from them. */
const fromHere = ({buyer, deliveryRequest:job}:OrderFacts) => !!buyer && job?.collection?.merchant === buyer;
const isParcel = (order:OrderFacts) => !!order.deliveryRequest && !order.ride && !order.deliveryRequest.passengers;
/** It is over, and the courier dropped out on the way. Nobody set off with it since. */
function dropped(order:OrderFacts, role:string):NoteKey|undefined {
  const over = order.status === 'cancelled' || order.status === 'accepted' && ['returning', 'refunded'].includes(order.trouble ?? '');
  if (!order.stranded || !over || order.deliveryRequest) return;
  return role === 'seller' && order.fulfillment === 'merchant-delivery' ? 'goods-out-seller-dropped' : role === 'buyer' && order.fulfillment === 'buyer-courier' ? 'goods-out-buyer-dropped' : undefined;
}
/** It is over, but somebody set off with the goods. */
export function goodsOut(order:OrderFacts, role:string):NoteKey|undefined {
  const back = ['returning', 'refunded'].includes(order.trouble ?? '');
  // Whoever booked a courier hears where the goods are, and can tell them what to do.
  const courier = role !== 'seller' || order.deliveryRequest || !order.deliveryOrderId ? undefined
    : order.courierStatus === 'delivered' ? 'arrived' : ['accepted', 'in-transit'].includes(order.courierStatus ?? '') ? 'courier' : undefined;
  const former = dropped(order, role);
  if (former) return former;
  const over = order.status === 'cancelled' ? order.left : back && (order.status === 'in-transit' || order.status === 'delivered' && courier === 'arrived');
  if (!over || role !== 'buyer' && role !== 'seller' || order.deliveryRequest && !isParcel(order)) return;
  // Whoever decided about the money may have said who keeps the goods, too.
  if (order.decidedBack && !order.deliveryRequest && courier !== 'courier') return 'goods-out-decided';
  if (courier) return `goods-out-seller-${courier}`;
  // The seller’s own steps for goods that left say it already.
  if (plainKey(order, role)?.endsWith('-left')) return;
  return `${order.deliveryRequest ? 'parcel' : 'goods'}-out-${role}`;
}
/** Whoever booked the courier hears that there is nothing to deliver any more. */
export function saleOver(order:OrderFacts, role:string):NoteKey|undefined {
  if (role !== 'buyer' || !order.saleOver || !order.deliveryRequest) return;
  if (order.status === 'requested' || order.status === 'accepted') return 'job-sale-over';
  if (order.status === 'in-transit') return 'job-sale-over-out';
}
/** Whoever booked a courier reads on the order too when that courier waits for money, or cancelled and still has some. */
export function courierMoney(job:OrderFacts):CourierMoney|undefined {
  const key = usualKey(job, 'buyer'), twice = job.twice === 'paid' || job.twice === 'paid-one';
  return key === 'pay' || key === 'pay-again' ? 'asked' : key === 'cancelled-owed' || key === 'cancelled-unclear' ? 'owed' : key === 'cancelled-take-back' || key === 'cancelled-unsent' ? 'take-back' : key === 'cancelled-collect' ? 'sent-back'
    : key === 'wait-collect' || key === 'wait-confirm' ? twice ? 'twice' : 'sent' : job.payment?.status === 'received' && job.status !== 'cancelled' ? twice ? 'twice' : 'paid' : undefined;
}
/** What the order says about a payment that was started here and never reached the other person. */
export function unsentNote(order:OrderFacts, step?:NextStepKey):NoteKey|undefined {
  if (!order.unsent || !step || step === 'cancelled-unsent') return;
  if (order.unsent === 'other') return 'unsent';
  const now = order.unsent === 'moving' ? 'moving' : 'finish';
  return /^pay(-|$)/.test(step) ? `pay-${now}` : step.startsWith('cancelled-return') ? `return-${now}` : undefined;
}
/** What the order says when money went out twice, or was money that another order had already, and that a trip goes on once its money is collected. */
export function twiceNote(order:OrderFacts, role:string, step?:NextStepKey):NoteKey|undefined {
  const buyer = role === 'buyer';
  if (!buyer && role !== 'seller') return;
  switch (order.twice) {
    case 'paid': return buyer ? 'paid-twice' : 'paid-twice-seller';
    case 'paid-one': return buyer ? 'paid-twice-one' : 'paid-twice-seller';
    case 'paid-both': return buyer ? 'paid-twice-gone' : 'paid-twice-kept';
    case 'returned': return buyer ? 'returned-twice' : 'returned-twice-seller';
    case 'returned-one': return buyer ? 'returned-twice' : 'returned-twice-one';
    case 'returned-both': return buyer ? 'returned-twice-kept' : 'returned-twice-gone';
  }
  if (buyer && order.reused && !order.unsent && (step === 'pay' || step === 'pay-no-place' || step === 'pay-more')) return 'paid-other';
  if (!buyer && step === 'collect-payment' && order.deliveryRequest && order.status === 'accepted') return 'job-money-first';
}
/** What the order says about a courier's money, or one who cancelled, unless its step says it already. */
export function courierGone(order:OrderFacts, role:string, step?:NextStepKey):NoteKey|undefined {
  const back = ['returning', 'refunded'].includes(order.trouble ?? ''), told = step === 'rebook-courier' || step === 'courier-left' || step === 'courier-left-buyer';
  if (order.courierMoney === 'sent' || order.courierMoney === 'paid') { if (!back && ['accepted', 'in-transit'].includes(order.status)) return `courier-${order.courierMoney}`; }
  else if (order.courierMoney) return order.courierMoney === 'owed' ? 'courier-owes' : order.courierMoney === 'asked' ? 'courier-asks' : `courier-${order.courierMoney}`;
  const books = order.fulfillment === 'merchant-delivery' ? 'seller' : order.fulfillment === 'buyer-courier' ? 'buyer' : undefined;
  if (role !== books || !step || told || back || order.status !== 'accepted') return;
  return order.stranded ? 'courier-dropped' : order.courierDeclined && !order.deliveryOrderId ? 'courier-gone' : undefined;
}
export function nextStepKey(order:OrderFacts, role:string):NextStepKey|undefined {
  const key = plainKey(order, role);
  // Lists show the title, so it says that something is still out there.
  const said = key === 'cancelled' || key === 'cancelled-other' || !order.deliveryRequest && (key === 'refunded-seller' || key === 'refunded-buyer' || key === 'refunded-other');
  return said && goodsOut(order, role) ? `${key}-out` : key;
}
function plainKey(order:OrderFacts, role:string):NextStepKey|undefined {
  // The note about the courier who dropped out says where to look for it.
  const key = usualKey(order, role), left = !!order.left && !order.deliveryRequest && !dropped(order, role);
  if (key === 'pay' && order.asksMore) return 'pay-more';
  if (key === 'check-arrival' && order.fulfillment === 'pickup') return 'check-collected';
  // Nobody pays without a word about where to go, and the seller can say so while the money is not there yet.
  if (order.fulfillment === 'pickup' && order.status === 'accepted' && !order.shipment?.stops?.length) {
    if (key === 'pay') return 'pay-no-place';
    if (key === 'protected-pay') return 'protected-pay-no-place';
    if (key === 'pickup-go') return 'wait-pickup-place';
    if (key === 'wait-payment' || key === 'protected-check') return 'pickup-place';
    // Before anybody asked for money, too: people also pay in cash at the counter.
    if (key === 'ask-payment') return 'pickup-place-ask';
    if (key === 'wait-payment-request') return 'wait-request-no-place';
  }
  // Whoever booked a courier hears that nobody comes for nothing.
  if ((key === 'cancelled' || key === 'cancelled-other') && order.deliveryOrderId && order.courierStatus === 'cancelled') return `${key}-courier`;
  // The buyer hears that it was not them, and that nobody is on the way.
  if (key === 'refunded-buyer' && (order.escrowTradeId ? order.givenBack : order.cancelledByOther)) return order.deliveryRequest ? 'refunded-other-job' : 'refunded-other';
  // The seller hears who cancelled, and that the goods are still out there.
  if (key === 'returning-seller' && !order.deliveryRequest && (left || order.status === 'in-transit')) return 'returning-left';
  if (role === 'seller' && (key === 'cancelled-return' || key === 'cancelled-uncollected')) return left ? `${key}-left` : order.cancelledByOther ? `${key}-other` : key;
  if (role === 'seller' && left && key === 'cancelled-other') return 'cancelled-left';
  if (role === 'seller' && order.replaced && key === 'cancelled-other' && !order.deliveryRequest) return 'cancelled-replaced';
  // A courier who took the job may hold the parcel already.
  return role === 'seller' && (key === 'cancelled' || key === 'cancelled-other') && isParcel(order) && !order.left && order.shipment?.stops?.length ? `${key}-job` : key;
}
function usualKey(order:OrderFacts, role:string):NextStepKey|undefined {
  const {fulfillment, payment} = order, buyer = role === 'buyer';
  // Money is locked only after the seller accepted, even when that news has not reached this device.
  // Somebody who asks for the money has taken the order too.
  const status = order.status === 'requested' && (order.escrowTradeId ? order.locked : buyer && payment) ? 'accepted' : order.status;
  const stops = !!order.shipment?.stops?.length, courier = !!order.deliveryOrderId || !!order.pickupAuthorization;
  const escrow = !!order.escrowTradeId, received = payment?.status === 'received', sent = order.money === 'sent' || order.money === 'elsewhere';
  const free = !escrow && !payment && order.cost === 'free', open = !escrow && !payment && order.cost === 'open';
  // Cancelling does not move money, so whoever has it is told what to do with it.
  if (status === 'cancelled' && !escrow && (buyer || role === 'seller')) {
    if (order.money === 'returning') return buyer ? 'cancelled-collect' : 'refund-sent';
    if (order.money === 'returned-elsewhere') return buyer ? 'cancelled-back-elsewhere' : 'refund-sent';
    if (order.money === 'returned') return buyer ? 'refunded-buyer' : 'refunded-seller';
    if (order.money === 'back' && buyer && !order.unsent) return 'refunded-buyer';
    if (received || order.money === 'taken') return !buyer ? 'cancelled-return' : received ? 'cancelled-owed' : 'cancelled-unclear';
    if (order.money === 'gone' && !buyer && !order.deliveryRequest && !courier) return 'cancelled-gone';
    if (sent) return !buyer ? 'cancelled-uncollected' : order.money === 'sent' ? 'cancelled-take-back' : 'cancelled-elsewhere';
    if (buyer && order.unsent) return 'cancelled-unsent';
  }
  // Money that goes back closes a protected order too, and nobody cancelled that. Money that is
  // still locked when somebody cancels is what has to be settled.
  if (status === 'cancelled' && !(order.trouble && (buyer || role === 'seller'))) return order.cancelledByOther && !(order.escrowTradeId && order.locked) ? buyer && order.declined ? 'declined' : 'cancelled-other' : 'cancelled';
  if (role !== 'buyer' && role !== 'seller') return status === 'accepted' ? 'job-pickup' : status === 'in-transit' ? 'job-deliver' : undefined;
  // Whoever got the money still owes the order.
  if (order.trouble === 'decided' && ['accepted', 'in-transit'].includes(status)) return buyer ? 'goes-on-buyer' : 'goes-on-seller';
  if (order.trouble === 'refunded' || order.trouble === 'returning' || order.trouble === 'decided') return `${order.trouble}-${buyer ? 'buyer' : 'seller'}`;
  if (order.trouble === 'return') return buyer ? 'return-wait' : 'return-decide';
  if (order.trouble) return `trouble-${order.trouble}`;
  const job = !!order.deliveryRequest;
  // Whether it was paid is only known where it was ordered, so never say that no money has moved.
  if (escrow && buyer && order.elsewhere && !order.locked) return 'other-device';
  // Without a provider nothing can be locked, whatever the seller says.
  if (escrow && !order.locked && order.helper === 'declined' && ['requested', 'accepted'].includes(status)) return buyer ? 'protected-declined' : 'protected-declined-wait';
  if (escrow && !order.locked && order.helper === 'awaited' && status === 'accepted') return 'protected-wait';
  const collect = escrow || payment?.status !== 'requested' ? undefined : sent ? buyer ? 'wait-collect' : 'collect-payment' : order.money === 'taken' ? buyer ? 'wait-confirm' : 'confirm-money' : order.money === 'again' && buyer ? 'pay-again' : order.money === 'gone' && !buyer ? 'payment-gone' : order.money === 'other-order' && !buyer ? 'payment-other-order' : undefined;
  // The goods have arrived, but protected money waits until the buyer has checked them.
  const unreleased = escrow && !!order.locked && !order.released;
  if (status === 'delivered' && unreleased) return job ? buyer ? 'job-release' : 'job-wait-release' : buyer ? 'check-arrival' : 'wait-release';
  if (status === 'delivered') {
    // Finished is not the same as paid: a courier is often paid at the end.
    if (!escrow && payment?.status === 'requested') return collect ?? (buyer ? 'pay' : 'wait-late-payment');
    // Nobody asked the buyer yet, and nothing holds the money any more.
    const check = buyer && order.reported && !escrow && !order.pickupReceipt;
    if (!escrow && !payment && !free) return check ? fulfillment === 'pickup' ? 'done-check-pickup-unpaid' : 'done-check-unpaid' : buyer ? 'wait-late-request' : 'ask-late-payment';
    if (check) return fulfillment === 'pickup' ? 'done-check-pickup' : 'done-check';
    return buyer ? 'done-buyer' : job && !free && (!escrow || order.released) ? 'job-paid' : 'done-seller';
  }
  if (order.deliveryRequest) {
    if (status === 'requested') return buyer ? 'job-wait-accept' : escrow ? 'job-decide-protected' : open ? 'job-decide-open' : 'job-decide';
    // Nobody sets off before the money is locked.
    if (escrow && !order.locked) return buyer ? 'job-lock' : 'job-check-lock';
    if (escrow && order.checking && !buyer) return 'job-verify';
    if (collect) return collect;
    // Whoever sets off without a price could ask for anything afterwards.
    if (open && status === 'accepted' && (buyer || stops)) return buyer ? 'job-wait-price' : 'job-ask-price';
    if (buyer) return payment?.status === 'requested' ? 'pay' : status !== 'accepted' ? 'job-moving' : isParcel(order) ? fromHere(order) ? 'job-wait-collect-here' : 'job-wait-collect' : 'job-wait-pickup';
    if (status === 'in-transit') return 'job-deliver';
    if (!stops) return 'job-route';
    // Asked for already, so whoever sets off knows that it hasn't come.
    const unpaid = payment?.status === 'requested';
    return `${order.deliveryRequest.collection ? 'job-collect' : isParcel(order) ? 'job-parcel' : 'job-pickup'}${unpaid ? '-unpaid' : ''}`;
  }
  if (status === 'requested') return buyer ? 'wait-accept' : free ? 'decide-free' : fulfillment === 'pickup' || fulfillment === 'buyer-courier' ? escrow ? 'decide-pickup-protected' : 'decide-pickup' : escrow ? 'decide-protected' : 'decide';
  if (!buyer && order.pickupReceipt?.state === 'awaiting-confirmation') return 'confirm-handover';
  if (buyer && fulfillment === 'pickup' && order.pickupReceipt) return 'wait-handover';
  if (buyer && fulfillment === 'buyer-courier' && order.courierStatus === 'delivered' && (unreleased || !escrow)) return escrow ? 'check-arrival' : 'confirm-arrival';
  // Codes exist only for a delivery agreed at checkout that somebody of theirs brings, not for a parcel service.
  const plain = !fulfillment || !!order.shipment?.trackingUrl;
  if (status === 'in-transit') return buyer ? plain ? 'receive-plain' : 'receive' : courier || fulfillment === 'buyer-courier' ? 'wait-delivery' : plain ? 'deliver-plain' : 'deliver';
  if (order.stranded) return fulfillment === 'buyer-courier' ? buyer ? 'courier-left-buyer' : 'wait-courier-left-seller' : buyer ? 'wait-courier-left' : 'courier-left';
  if (escrow && !order.locked) return buyer ? 'protected-pay' : 'protected-check';
  if (escrow && order.checking && !buyer) return 'protected-verify';
  if (collect) return collect;
  if (payment?.status === 'requested') return buyer ? 'pay' : 'wait-payment';
  if (courier && order.courierStatus === 'requested') return 'wait-courier-accept';
  // Only the person who booked the courier hears whether they accepted.
  if (courier) return buyer ? order.deliveryOrderId || order.courierStatus ? 'wait-courier' : 'wait-courier-asked' : payment || order.locked || free ? 'hand-to-courier' : 'hand-to-courier-unpaid';
  if (fulfillment === 'buyer-courier' && !stops) return buyer ? 'wait-pickup-address' : 'add-pickup-address';
  if (!payment && !order.locked && !free) return buyer ? 'wait-payment-request' : 'ask-payment';
  if (fulfillment === 'buyer-courier') return !buyer ? 'wait-courier-booking' : order.courierDeclined ? 'rebook-courier' : 'book-courier';
  if (fulfillment === 'pickup') return buyer ? 'pickup-go' : stops ? 'wait-pickup' : 'pickup-ready';
  return buyer ? free ? 'wait-send-free' : 'wait-send' : fulfillment !== 'merchant-delivery' ? 'send-agreed' : order.courierDeclined ? 'rebook-courier' : 'send';
}

/** Two orders for the same things belong together when the second came this soon after the first ended, in seconds. */
const RIGHT_AWAY = 600;
interface Again {id:string; buyer:string; seller:string; status:string; createdAt:number; updatedAt:number; items?:readonly {id:string}[]}
/** Whether the buyer cancelled this order and sent it again right away, such as with another escrow provider. */
export function replacedBy(old:Again, orders:readonly Again[]):boolean {
  if (old.status !== 'cancelled' || !old.items?.length) return false;
  const things = (order:Again) => [...new Set(order.items?.map(item => item.id))].sort().join('\n'), wanted = things(old);
  return orders.some(next => next.id !== old.id && next.status !== 'cancelled' && next.buyer === old.buyer && next.seller === old.seller
    && next.createdAt >= old.createdAt && Math.abs(next.createdAt - old.updatedAt) <= RIGHT_AWAY && things(next) === wanted);
}

/** Nothing is left to do or wait for. */
export const nothingLeft = (key?:string) => ['done-buyer', 'done-check', 'done-check-unpaid', 'done-check-pickup', 'done-check-pickup-unpaid', 'done-seller', 'job-paid', 'wait-late-request', 'cancelled', 'cancelled-courier', 'cancelled-job'].includes(key ?? '');

/** This person's money is still locked or waits to be collected, so the order must not be put away. */
export const moneyWaits = (key?:string) => ['check-arrival', 'check-collected', 'wait-release', 'job-release', 'job-wait-release', 'trouble-tell', 'trouble-wait', 'return-decide', 'return-wait', 'returning-buyer', 'other-device', 'cancelled-take-back', 'cancelled-unsent', 'cancelled-elsewhere', 'cancelled-collect'].includes(key ?? '');

function words(key:keyof typeof steps, other:string) {
  const {yours, title, detail, protected:covered, apart} = steps[key] as Omit<NextStep, 'key'>, named = (text:string) => text.replaceAll('{other}', () => other);
  return {yours, title:named(title), detail:named(detail), ...(covered ? {protected:true} : {}), ...(apart ? {apart:true} : {})};
}

/** What cancelling means for money that was already sent, or for a parcel somebody carries. */
export function cancelQuestionKey(order:OrderFacts, role:string):QuestionKey|undefined {
  if (['delivered', 'cancelled'].includes(order.status) || !['buyer', 'seller'].includes(role)) return;
  const who = role as 'buyer'|'seller', moving = order.status === 'in-transit', received = order.payment?.status === 'received', paid = !!order.payment && !order.escrowTradeId && (received || order.money === 'taken' && who === 'seller');
  // What somebody carries comes first: money can be sent back from anywhere.
  if (moving && isParcel(order)) return `cancel-job-${role === 'seller' ? 'holding' : 'moving'}${paid ? '-paid' : ''}`;
  // A payment that was cut off may still go through.
  if (role === 'buyer' && order.escrowTradeId && order.status === 'accepted' && !order.locked && !order.helper) return 'cancel-unlocked';
  if (order.payment && !order.escrowTradeId) {
    if (paid) return `cancel-paid-${who}`;
    if (order.money === 'taken' || order.money === 'again') return 'cancel-unclear-buyer';
    if (order.money === 'sent' || order.money === 'elsewhere') return `cancel-uncollected-${who}`;
    if (order.unsent && who === 'buyer') return 'cancel-unsent-buyer';
  }
  if (moving) return order.deliveryRequest ? 'cancel-trip' : 'cancel-left';
  if (order.status === 'accepted' && role === 'seller' && isParcel(order)) return 'cancel-job';
}
export function cancelQuestion(order:OrderFacts, role:string, other:string):{title:string;detail:string}|undefined {
  const key = cancelQuestionKey(order, role);
  return key && words(key, other);
}

/**
 * Whoever booked a courier or a driver can finish the job when the other person never does. One wrong press would end it
 * for everyone, so they are asked, unless the parcel is on its way to them.
 */
export function finishQuestionKey(order:OrderFacts, role:string):QuestionKey|undefined {
  if (role !== 'buyer' || !order.deliveryRequest) return;
  if (order.status === 'accepted') return isParcel(order) ? 'finish-early' : 'finish-early-trip';
  if (order.status !== 'in-transit') return;
  if (!isParcel(order)) return 'finish-trip';
  // Whoever booked a courier for something they bought is where it arrives.
  return order.deliveryRequest.collection && !fromHere(order) ? undefined : 'finish-sent';
}
export function finishQuestion(order:OrderFacts, role:string, other:string):{title:string;detail:string}|undefined {
  const key = finishQuestionKey(order, role);
  return key && words(key, other);
}

type Asked = {payment?:{amount?:string}};
/** The question before putting away an order while somebody still has the other person’s money. */
export function archiveQuestionKey(order:Asked, key?:string):QuestionKey|undefined {
  if (key?.startsWith('cancelled-return')) return 'archive-owing';
  if (key === 'cancelled-owed' || key === 'cancelled-unclear') return 'archive-owed';
  // The service’s fee can take all of a single sat, which would keep the order here for good.
  if (key === 'cancelled-take-back' && order.payment?.amount === '1') return 'archive-tiny';
}
export function archiveQuestion(order:Asked, step:string|undefined, other:string):{title:string;detail:string}|undefined {
  const key = archiveQuestionKey(order, step);
  return key && words(key, other);
}

/** An earlier payment that the buyer took back says nothing about a later one that was cut off and still waits. */
export const tookBackBefore = (order:OrderFacts, buyer:boolean) => buyer && order.status === 'cancelled' && order.money === 'back' && !!order.unsent;
/** The heading above the amount of a direct payment. */
export function paymentTitle(order:OrderFacts, role:string):string {
  const buyer = role === 'buyer', cancelled = order.status === 'cancelled', money = tookBackBefore(order, buyer) ? undefined : order.money;
  if (cancelled && (money === 'back' || money === 'returned')) return 'Money back';
  if (cancelled && money === 'returning') return 'Sent back';
  // How much came back is known only where it was collected.
  if (cancelled && money === 'returned-elsewhere') return 'Paid';
  if (order.payment?.status === 'received') return buyer ? 'Paid' : 'Payment received';
  if (money === 'taken') return buyer ? 'Collected, not confirmed' : 'Payment received';
  if (money === 'sent' || money === 'elsewhere') return buyer ? 'Sent, not collected yet' : 'Not collected yet';
  return cancelled ? order.unsent && buyer ? 'Never arrived' : 'Not paid' : 'Payment requested';
}

export function orderNextStep(order:OrderFacts, role:string, other:string):NextStep|undefined {
  const key = nextStepKey(order, role);
  if (!key) return;
  const step = words(key, other), note = goodsOut(order, role), courier = courierGone(order, role, key);
  if (courier) step.detail = [step.detail, words(courier, other).detail].filter(Boolean).join(' ');
  const unsent = unsentNote(order, key), cut = unsent && words(unsent, other);
  if (cut?.title) Object.assign(step, cut);
  else if (cut) step.detail = [step.detail, cut.detail].filter(Boolean).join(' ');
  const twice = twiceNote(order, role, key);
  if (twice) step.detail = [step.detail, words(twice, other).detail].filter(Boolean).join(' ');
  const over = saleOver(order, role);
  if (over) return {key, ...step, detail:[words(over, other).detail, step.detail].filter(Boolean).join(' ')};
  if (!note) return {key, ...step};
  const {detail} = words(note, other);
  return {key, yours:step.yours, title:step.title, detail:[step.detail, detail].filter(Boolean).join(' '), apart:true};
}
