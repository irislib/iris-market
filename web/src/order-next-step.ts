import steps from '../../shared/order-next-step/steps.json' with {type: 'json'};

/** What happens next in an order, for one person in it. The native apps use the same texts and test cases. */
export type NextStepKey = keyof typeof steps;
export interface NextStep {
  key:NextStepKey; yours:boolean; title:string; detail:string
  /** A protected payment's own card already says this. */
  protected?:boolean
}
interface OrderFacts {
  status:string; fulfillment?:string; escrowTradeId?:string;
  /** Something is wrong with a protected payment: tell or wait for help, money back asked, money went back. */
  trouble?:'tell'|'wait'|'return'|'refunded';
  /** The buyer's money for a protected order is locked. */
  locked?:boolean;
  /** Paying and releasing happen on another of this person's devices. */
  elsewhere?:boolean;
  /** The buyer says it is locked, but this seller’s device has not checked it yet. */
  checking?:boolean;
  /** The buyer has released the protected money. */
  released?:boolean; payment?:{status:string}|null;
  /** The buyer's payment for this order is in the messages, and the seller has not confirmed it yet. */
  paymentSent?:boolean;
  deliveryRequest?:{collection?:unknown}; deliveryOrderId?:string;
  /** Status of the courier's own job, known only to the person who booked them. */
  courierStatus?:string;
  /** The last courier asked could not take it, and nobody else has been asked since. */
  courierDeclined?:boolean;
  /** Somebody else in the order cancelled it or turned it down. */
  cancelledByOther?:boolean;
  /** Left out when an acknowledgment has expired. */
  pickupReceipt?:{state:string}; pickupAuthorization?:unknown; shipment?:{stops?:readonly unknown[]; trackingUrl?:string};
}

export function nextStepKey(order:OrderFacts, role:string):NextStepKey|undefined {
  const {fulfillment, payment} = order, buyer = role === 'buyer';
  // Money is locked only after the seller accepted, even when that news has not reached this device.
  const status = order.status === 'requested' && order.escrowTradeId && order.locked ? 'accepted' : order.status;
  const stops = !!order.shipment?.stops?.length, courier = !!order.deliveryOrderId || !!order.pickupAuthorization;
  // Money that goes back closes a protected order too, and nobody cancelled that.
  if (status === 'cancelled') return order.cancelledByOther && !(order.escrowTradeId && order.locked) ? 'cancelled-other' : 'cancelled';
  if (role !== 'buyer' && role !== 'seller') return status === 'accepted' ? 'job-pickup' : status === 'in-transit' ? 'job-deliver' : undefined;
  if (order.trouble === 'refunded') return buyer ? 'refunded-buyer' : 'refunded-seller';
  if (order.trouble === 'return') return buyer ? 'return-wait' : 'return-decide';
  if (order.trouble) return `trouble-${order.trouble}`;
  const escrow = !!order.escrowTradeId, job = !!order.deliveryRequest;
  // Whether it was paid is only known where it was ordered, so never say that no money has moved.
  if (escrow && buyer && order.elsewhere && !order.locked) return 'other-device';
  const sent = payment?.status === 'requested' && !!order.paymentSent;
  // The goods have arrived, but protected money waits until the buyer has checked them.
  const unreleased = escrow && !!order.locked && !order.released;
  if (status === 'delivered' && unreleased) return job ? buyer ? 'job-release' : 'job-wait-release' : buyer ? 'check-arrival' : 'wait-release';
  if (status === 'delivered') {
    // Finished is not the same as paid: a courier is often paid at the end.
    if (!escrow && payment?.status === 'requested') return sent ? buyer ? 'wait-collect' : 'collect-payment' : buyer ? 'pay' : 'wait-late-payment';
    if (job && !escrow && !payment) return buyer ? 'wait-late-request' : 'ask-late-payment';
    return buyer ? 'done-buyer' : job && (!escrow || order.released) ? 'job-paid' : 'done-seller';
  }
  if (order.deliveryRequest) {
    if (status === 'requested') return buyer ? 'job-wait-accept' : escrow ? 'job-decide-protected' : 'job-decide';
    // Nobody sets off before the money is locked.
    if (escrow && !order.locked) return buyer ? 'job-lock' : 'job-check-lock';
    if (escrow && order.checking && !buyer) return 'job-verify';
    if (sent) return buyer ? 'wait-collect' : 'collect-payment';
    if (buyer) return payment?.status === 'requested' ? 'pay' : status !== 'accepted' ? 'job-moving' : order.deliveryRequest.collection ? 'job-wait-collect' : 'job-wait-pickup';
    return status === 'in-transit' ? 'job-deliver' : !stops ? 'job-route' : order.deliveryRequest.collection ? 'job-collect' : 'job-pickup';
  }
  if (status === 'requested') return buyer ? 'wait-accept' : 'decide';
  if (!buyer && order.pickupReceipt?.state === 'awaiting-confirmation') return 'confirm-handover';
  if (buyer && fulfillment === 'pickup' && order.pickupReceipt) return 'wait-handover';
  if (buyer && fulfillment === 'buyer-courier' && order.courierStatus === 'delivered' && (unreleased || !escrow)) return escrow ? 'check-arrival' : 'confirm-arrival';
  if (status === 'in-transit') return buyer ? 'receive' : courier || fulfillment === 'buyer-courier' ? 'wait-delivery' : 'deliver';
  if (escrow && !order.locked) return buyer ? 'protected-pay' : 'protected-check';
  if (escrow && order.checking && !buyer) return 'protected-verify';
  if (sent) return buyer ? 'wait-collect' : 'collect-payment';
  if (payment?.status === 'requested') return buyer ? 'pay' : 'wait-payment';
  if (courier && order.courierStatus === 'requested') return 'wait-courier-accept';
  // Only the person who booked the courier hears whether they accepted.
  if (courier) return buyer ? order.deliveryOrderId || order.courierStatus ? 'wait-courier' : 'wait-courier-asked' : 'hand-to-courier';
  if (fulfillment === 'buyer-courier' && !stops) return buyer ? 'wait-pickup-address' : 'add-pickup-address';
  if (!payment && !order.locked) return buyer ? 'wait-payment-request' : 'ask-payment';
  if (fulfillment === 'buyer-courier') return !buyer ? 'wait-courier-booking' : order.courierDeclined ? 'rebook-courier' : 'book-courier';
  if (fulfillment === 'pickup') return buyer ? 'pickup-go' : stops ? 'wait-pickup' : 'pickup-ready';
  return buyer ? 'wait-send' : order.courierDeclined ? 'rebook-courier' : 'send';
}

/** Nothing is left to do or wait for. */
export const nothingLeft = (key?:string) => ['done-buyer', 'done-seller', 'job-paid', 'wait-late-request', 'cancelled'].includes(key ?? '');

/** Protected money is still locked, so the order must not be put away. */
export const moneyWaits = (key?:string) => ['check-arrival', 'wait-release', 'job-release', 'job-wait-release', 'trouble-tell', 'trouble-wait', 'return-decide', 'return-wait', 'other-device'].includes(key ?? '');

export function orderNextStep(order:OrderFacts, role:string, other:string):NextStep|undefined {
  const key = nextStepKey(order, role);
  if (!key) return;
  const {yours, title, detail, protected:covered} = steps[key] as Omit<NextStep, 'key'>, named = (text:string) => text.replaceAll('{other}', () => other);
  return {key, yours, title:named(title), detail:named(detail), ...(covered ? {protected:true} : {})};
}
