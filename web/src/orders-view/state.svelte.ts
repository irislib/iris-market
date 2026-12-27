import { flushSync } from 'svelte';
import {keep, unavailable, type Basket, type BasketItem} from '../basket.ts';
import {filterOrders, ordersCsv, type OrderPeriod, type OrderStatusFilter} from './summary.ts';
import {nameFor} from '../people.ts';
import {onPaymentsChanged, paymentMoving, paymentName, paymentUnfinished, samePayment, unfinishedFor} from '../wallet/unfinished.ts';
import { createSurface, type Surface } from '../surface.ts';
import { createUnreadTracker, orderNotifications, readingSurface } from '../notifications.ts';
import { element as node } from '../dom.ts';
import { courierJobs, setupCourierWorkspace, type CourierFeedOptions } from '../courier-ui.ts';
import { nextTransportStop } from '../transport-job.ts';
import { courierListingType, isTransportService } from '../transport-type.ts';
import { createDeliveryPlaceInput } from '../delivery-place-ui.ts';
import type { DeliveryPlaceInputOptions } from '../service-area-view/place-state.svelte.ts';
import { peopleLabel, type Coordinates, type DeliveryPlace, type OrderListing, type OrderView } from '../orders.ts';
import { serviceAreaCenter, type ServiceAreas } from '../service-area.ts';
import { orderArrival } from '../order-arrival.ts';

let townPointFn: ((name: string) => Coordinates | null) | undefined;
let townPointPromise: Promise<void> | undefined;
function preloadTownPoint() {
  if (townPointFn || townPointPromise) return;
  townPointPromise = import('../places/address.ts').then(mod => { townPointFn = mod.townPoint; }).catch(() => { townPointPromise = undefined; });
}
import { DELIVER_TO, liveDelivery, type Live } from '../live-delivery.ts';
import { droppedTrips } from '../dropped-trips.ts';
import { typedOrders, type TypedOrder } from './typed-order.ts';
import { cancelQuestion, courierGone, courierMoney, finishQuestion, goodsOut, nextStepKey, nothingLeft, openOrFree, orderNextStep, paymentTitle, replacedBy, tookBackBefore, type CourierMoney, type OrderFacts, type Twice } from '../order-next-step.ts';
import { askedLess, askedMore, directMoney, leastRefund, missingMoney, orderSats, paidAnother, paysOther, sentTwice, takenBack } from '../order-money.ts';
import { cashuParts, containsCashu, sentBefore } from '../cashu-content.ts';
import { messageMilliseconds } from '../message-timestamp.ts';
import { MONEY_GONE, SENT_GONE } from '../wallet/gone.ts';
import { cashuTokens } from '../cashu-content.ts';
import { mintUnitLabel } from '../wallet/mints.ts';
import { openMint } from '../wallet/usual-mint.ts';
import { createOrderCard } from './card.ts';
import { dark, terminal } from './format.ts';

export interface OrdersOptions {
  escrow?:ReturnType<typeof import('../escrow-trade-ui.ts').setupEscrowTrade>;
  /** Pays the seller, or sends the money for a cancelled order back. `round` tells a new payment from another try at the same one. */
  onPay?:(order:OrderView, options?:{returning?:boolean;round?:number;finish?:boolean;warning?:(order:OrderView)=>string})=>unknown;
  onReceiveToken?:(token:string,orderId:string)=>unknown;
  /** Puts the buyer's payment into this person's wallet; fails when it does not match what they asked for. */
  /** Collects the money and tells how much it was. */
  onCollect?:(token:string,order:OrderView)=>Promise<string>;
  /** Brings back money the buyer sent, while nobody has collected it. */
  onTakeBack?:(token:string,order:OrderView)=>Promise<void>;
  /** Brings payments for an order that never reached the other person back into the wallet, and says how that went. */
  onBringBack?:(orderId:string)=>Promise<string>;
  /** Finds out whether money that waits here is still there. */
  onLookFor?:(token:string,orderId?:string)=>Promise<void>;
  /** Shows who else offers this, after the one they booked cancelled. */
  onFindOther?:(words:string)=>void;
  onListing?:(id:string)=>void;
  /** What others say about somebody, in one line. Empty when nobody wrote anything. */
  ratingOf?:(pubkey:string)=>Promise<string>;
  account:ReturnType<typeof import('../account-ui.ts').setupAccount>;
  isPreview?:()=>boolean;
  onProfile?:(key:string)=>void;
  onReview?:(key:string)=>void;
  courier?:CourierFeedOptions;
  searchPlaces?:DeliveryPlaceInputOptions['searchPlaces'];
  onUnread?:(count:number)=>void; onOrderShown?:(id:string)=>void;
  page?:HTMLElement;
  onNavigate?:(id?:string,tab?:string)=>void;
  onClose?:()=>void;
  formatPrice?:(item:any)=>string;
  /** The order total in whole sats, when the listing price can be converted. */
  satsFor?:(item:any)=>number|null;
  /** The listing as its seller has it now, when this device knows it. */
  current?:(id:string)=>OrderListing|undefined;
  /** This person has something for sale, or did. */
  hasListings?:()=>boolean;
  /** People can still order this listing. */
  onSale?:(id:string)=>boolean;
  /** Marks this person's own listing as no longer for sale. */
  onTakeDown?:(id:string)=>Promise<void>;
  /** This browser's basket, grouped by seller; each group becomes one order. */
  basket?:Basket;
  /** The photo of a listing this device knows, for orders made before photos were recorded. */
  imageFor?:(item:any)=>string|undefined;
}

const tabStorage = () => { try { return globalThis.sessionStorage; } catch { return undefined; } };
type View = 'history'|'detail'|'review'|'route'|'delivery'|'payment'|'pickup-place';
interface Sharing {orderId:string;stopId:string;owner:string;until:number;awake?:WakeLockSentinel;lastAt:number;sending:boolean;send:()=>void;latest?:{coordinates:[number,number];at:number};watch?:number;repeat?:ReturnType<typeof setInterval>;timeout?:ReturnType<typeof setTimeout>}
const formViews = ['route', 'delivery', 'payment'];
const numberFormat = new Intl.NumberFormat();
const LOOKED_FOR_TTL_MS = 30_000;
const MAX_PAYMENT_CACHE = 256;

/** Order history, the open order and its forms. Account data lives outside Svelte; `renders` re-reads it. */
const NOT_HERE = 'This order is not available on this device yet.';
export class OrdersState {
  view = $state<View>('history');
  tab = $state('purchases');
  period = $state<OrderPeriod>('all');
  statusFilter = $state<OrderStatusFilter>('all');
  selected = $state<string|undefined>();
  listing = $state.raw<any>();
  basketSelection = $state.raw<{items: BasketItem[]; owner: string}>();
  withEscrow = false;
  ownCarrier = false;
  busy = $state(false);
  error = $state('');
  private errorStage?:string;
  announcement = $state('');
  sharing = $state.raw<Sharing|undefined>();
  paused?: Pick<Sharing, 'orderId'|'stopId'|'until'>;
  /** Bumped whenever the original page would have been rebuilt. */
  renders = $state(0);
  /** Bumped when the delivery service list should be re-read. */
  providers = $state(0);
  /** Bumped when tool settings (escrow) change under an open order form. */
  tools = $state(0);
  /** Bumped by the arrival countdown timer. */
  clock = $state(0);

  options:OrdersOptions;
  account:OrdersOptions['account'];
  escrow:OrdersOptions['escrow'];
  courier:CourierFeedOptions|undefined;
  isPreview:()=>boolean;
  formatPrice:(item:any)=>string;
  satsFor:(item:any)=>number|null;
  basket:Basket|undefined;
  basketVersion = $state(0);
  imageFor:(item:any)=>string|undefined;
  onProfile:(key:string)=>void;
  onReview:(key:string)=>void;
  onNavigate:(id?:string,tab?:string)=>void;
  dialog:Surface;
  unread:ReturnType<typeof createUnreadTracker>;
  waiting = 0;
  courierUI:ReturnType<typeof setupCourierWorkspace>|undefined;
  data:any;
  pending:any;
  restoring = true;
  /** True while Orders was opened without a tab and the reader has not picked one. */
  autoTab = false;
  map:any;
  mapLoading:Promise<unknown>|undefined;
  mapHost:HTMLElement|undefined;
  mapOrderId:string|undefined;
  mapGeneration = 0;
  destroyed = false;
  /** Guards async renderers (Cashu tokens) against stale pages. */
  renderVersion = 0;
  /** Place editors for the form being rendered; they mount their own components, so are built before a flush. */
  editors:ReturnType<typeof createDeliveryPlaceInput>[] = [];
  private arrivalTimer: ReturnType<typeof setInterval> | undefined;
  #cleanup:(()=>void)[] = [];
  #snap?: {
    data: any;
    orders: OrderView[];
    ordersLen: number;
    convs: any;
    convsLen: number;
    owner: string;
    ordersById: Map<string, OrderView>;
    receivedOrderIds: Set<string>;
    jobsBySourceId: Map<string, OrderView[]>;
    messagesByPeer: Map<string, any[]>;
    myCashuSorted: Array<{ msg: any; peer: string }> | null;
    reusedBySeller: Map<string, Set<string>>;
    moneyCache: Map<string, ReturnType<typeof directMoney> & { money?: any }>;
    factsCache: Map<string, OrderFacts>;
    nextStepCache: Map<string, ReturnType<typeof orderNextStep>>;
  };

  private invalidateSnapshot() { this.#snap = undefined; }

  private snapshot() {
    const data = this.data;
    const orders: OrderView[] = Array.isArray(data?.orders) ? data.orders : [];
    const convs = data?.conversations;
    const convsLen = Array.isArray(convs) ? convs.length : 0;
    const owner = data?.ownerPubkey ?? '';
    const prev = this.#snap;
    if (prev && prev.data === data && prev.orders === orders && prev.ordersLen === orders.length && prev.convs === convs && prev.convsLen === convsLen && prev.owner === owner) {
      return prev;
    }
    const ordersById = new Map<string, OrderView>();
    const receivedOrderIds = new Set<string>();
    const jobsBySourceId = new Map<string, OrderView[]>();
    for (const order of orders) {
      ordersById.set(order.id, order);
      if (order.payment?.status === 'received') receivedOrderIds.add(order.id);
      if (order.sourceOrderId) {
        let list = jobsBySourceId.get(order.sourceOrderId);
        if (!list) { list = []; jobsBySourceId.set(order.sourceOrderId, list); }
        list.push(order);
      }
    }
    const messagesByPeer = new Map<string, any[]>();
    if (Array.isArray(convs)) {
      for (const thread of convs) {
        if (thread?.pubkey && Array.isArray(thread.messages)) messagesByPeer.set(thread.pubkey, thread.messages);
      }
    }
    this.#snap = {
      data, orders, ordersLen: orders.length, convs, convsLen, owner,
      ordersById, receivedOrderIds, jobsBySourceId, messagesByPeer,
      myCashuSorted: null,
      reusedBySeller: new Map(),
      moneyCache: new Map(),
      factsCache: new Map(),
      nextStepCache: new Map(),
    };
    return this.#snap;
  }

  constructor(options:OrdersOptions) {
    const {account, page, onClose = () => {}} = options;
    this.options = options;
    this.account = account;
    // Until the saved profile has been restored, a signed-out state is not yet an answer.
    void Promise.resolve((account as {restored?:Promise<unknown>}).restored).finally(() => { this.restoring = false; if (this.pending && this.account.state().status !== 'ready') this.account.showAccount(); });
    this.escrow = options.escrow;
    this.courier = options.courier;
    this.isPreview = options.isPreview ?? (() => false);
    this.onProfile = options.onProfile ?? (() => {});
    this.onReview = options.onReview ?? this.onProfile;
    this.onNavigate = options.onNavigate ?? ((_id?:string,_tab?:string) => {});
    this.formatPrice = options.formatPrice ?? (item => `${item.price || ''} ${item.currency || ''}`.trim());
    this.imageFor = options.imageFor ?? (() => undefined);
    this.basket = options.basket;
    this.satsFor = options.satsFor ?? (item => ['SATS', 'TESTSAT'].includes(String(item?.currency).toUpperCase()) && Number(item.price) > 0 ? Math.ceil(Number(item.price) * (item.quantity || 1)) : null);
    this.unread = createUnreadTracker({kind:'orders'});
    this.data = account.state();
    this.dialog = createSurface({className:'orders-dialog', label:'Orders', pageHost:page, onOpen:() => this.onNavigate(this.view === 'detail' ? this.selected : undefined, this.tab), onClose});
    this.dialog.id = 'orders-dialog'; this.dialog.setAttribute('aria-labelledby', 'orders-title');
    const courier = this.courier;
    this.courierUI = courier ? setupCourierWorkspace({...courier, getOwner:() => this.data.status === 'ready' ? this.owner() : undefined, getOrders:() => this.orders(), isOpen:order => this.isOpen(order), renderOrder:order => this.card(order),
      onReviews:key => { this.dialog.hide(); this.onReview(key); }, onSignIn:() => { this.pending = {type:'history', section:'deliveries'}; account.showAccount(); }, isPreview:this.isPreview}) : undefined;
    this.#listen();
  }

  orders():OrderView[] { return this.snapshot().orders; }
  current():OrderView|undefined { return this.selected ? this.snapshot().ordersById.get(this.selected) : undefined; }
  owner():string { return this.data.ownerPubkey; }
  role(order) { return order.buyer === this.owner() ? 'buyer' : order.seller === this.owner() ? 'seller' : 'courier'; }
  ownStop(order) { return nextTransportStop(order, this.owner()); }
  price(item) { return this.formatPrice(item); }
  /** What stands beside an order's item. A price that was open is what they agreed on, once that is known. */
  shownPrice(order:OrderView, item:OrderView['items'][number]) {
    if (item.price !== '' || order.items.length > 1 || item.quantity > 1 || Number(order.deliveryCost?.price) > 0) return this.price(item);
    if (order.payment) return `${numberFormat.format(BigInt(order.payment.amount))} ${mintUnitLabel(order.payment.mint, order.payment.amount)}`;
    return order.escrowTradeId ? this.escrow?.amount?.(order) ?? '' : this.price(item);
  }
  /** The job of the courier who dropped out last. */
  formerCourier(order:OrderView) {
    const jobs = this.snapshot().jobsBySourceId.get(order.id);
    if (!jobs) return undefined;
    let latest: OrderView | undefined;
    for (const job of jobs) if (job.status === 'cancelled' && (!latest || job.createdAt > latest.createdAt)) latest = job;
    return latest;
  }
  /** The courier who still has the goods of an order that is over. */
  carrying(order:OrderView) { const out = goodsOut(this.facts(order), this.role(order)); return out === 'goods-out-seller-courier' ? this.courierJob(order) : out?.endsWith('-dropped') ? this.formerCourier(order) : undefined; }
  courierNote(order:OrderView) { return courierGone(this.facts(order), this.role(order), this.nextStep(order)?.key); }
  courierJob(order:OrderView) { return order.deliveryOrderId ? this.snapshot().ordersById.get(order.deliveryOrderId) : undefined; }
  /** Whether each payment code read so far covers what was asked for. */
  private whole = new Map<string, boolean>();
  private worth = new Map<string, string>();
  private peer(order:OrderView) { return this.role(order) === 'buyer' ? order.seller : order.buyer; }
  private messages(order:OrderView) { return this.snapshot().messagesByPeer.get(this.peer(order)) ?? []; }
  /** Where a direct payment is now, and the message whose money this person can still move. */
  money(order:OrderView) {
    const snap = this.snapshot();
    const cached = snap.moneyCache.get(order.id);
    if (cached) return cached;
    const role = this.role(order), due = order.payment;
    let found = due && role !== 'courier' ? directMoney(order, role === 'buyer', this.payments(order), (text, refund) => this.pays(text, due, refund)) : {};
    // Another device of this seller may have collected it, for the other order.
    if (found.money === 'gone' && paidAnother(order, this.messages(order), snap.receivedOrderIds)) found = {...found, money: 'other-order' as const};
    snap.moneyCache.set(order.id, found);
    return found;
  }
  private usedTwice(order:OrderView) { const other = this.reused(order); return other.size > 0 && this.messages(order).some(message => other.has(message.id) && message.context?.order_id === order.id); }
  /** Money that went out twice, from two devices: `mine` when this person can take one payment back. */
  twice(order:OrderView):{kind?:Twice; open:{id:string; text:string}[]; mine?:boolean} {
    const role = this.role(order), buyer = role === 'buyer';
    if (!buyer && role !== 'seller') return {open:[]};
    for (const back of [true, false]) {
      const {open, both, one} = sentTwice(order, buyer, this.payments(order), (text, refund) => this.pays(text, order.payment!, refund), back);
      if (open.length || both) return {kind: `${back ? 'returned' : 'paid'}${both ? '-both' : one ? '-one' : ''}` as Twice, open, mine: buyer !== back};
    }
    return {open:[]};
  }
  /** The money is out already, maybe from another of this person's devices, so it does not go out again. */
  paidAlready(order:OrderView) {
    const {money} = this.money(order);
    return this.role(order) === 'buyer' ? !!money && money !== 'back' && money !== 'again' : order.status === 'cancelled' && (money === 'returning' || money === 'returned');
  }
  /** A code that pays another of this buyer's orders says nothing about this one. */
  private payments(order:OrderView) {
    const messages = this.messages(order), other = this.reused(order);
    return other.size ? messages.filter(message => !other.has(message.id)) : messages;
  }
  private static readonly EMPTY_SET = new Set<string>();
  /** This buyer's messages whose money pays another order, or went to somebody else before. */
  private reused(order:OrderView):Set<string> {
    if (this.role(order) !== 'buyer') return OrdersState.EMPTY_SET;
    const snap = this.snapshot();
    const existing = snap.reusedBySeller.get(order.seller);
    if (existing) return existing;
    const messages = this.messages(order);
    if (!messages.some((item:{mine:boolean; text:string; context?:{order_id?:string}}) => item.mine && containsCashu(item.text) && !!item.context?.order_id)) {
      snap.reusedBySeller.set(order.seller, OrdersState.EMPTY_SET);
      return OrdersState.EMPTY_SET;
    }
    if (!snap.myCashuSorted) {
      const list: Array<{ msg: any; peer: string }> = [];
      for (const [peer, threadMessages] of snap.messagesByPeer) {
        for (const item of threadMessages) {
          if (item.mine && containsCashu(item.text)) list.push({ msg: item, peer });
        }
      }
      list.sort((a, b) => messageMilliseconds(a.msg) - messageMilliseconds(b.msg));
      snap.myCashuSorted = list;
    }
    const sent = snap.myCashuSorted.map(({ msg, peer }) => ({ ...msg, given: peer !== order.seller }));
    const result = paysOther(sent, snap.orders);
    snap.reusedBySeller.set(order.seller, result);
    return result;
  }
  /** Messages in which the buyer sent money for this order, whatever it is worth. */
  moneyMessages(order:OrderView) {
    const buyer = this.role(order) === 'buyer';
    return order.escrowTradeId || !order.payment ? [] : this.messages(order).filter(message => message.mine === buyer && message.context?.order_id === order.id && containsCashu(message.text));
  }
  again(message:{id:string;mine:boolean;text:string}) { return sentBefore(message, this.data.conversations ?? []); }
  /** What a code that was sent for this order is worth. */
  worthOf(order:OrderView, text:string, refund:boolean) { this.pays(text, order.payment!, refund); return this.worth.get(text) ?? order.payment!.amount; }
  /** The sum this order is about now: what was asked for, what of it was sent back after fees, or what the buyer sent before another amount was asked for. */
  amount(order:OrderView) {
    if (tookBackBefore({...order, money:this.money(order).money, unsent:this.unsent(order).length ? 'other' : undefined}, this.role(order) === 'buyer')) return order.payment!.amount;
    const {message, refund, came} = this.money(order), text = (refund ?? message)?.text ?? '';
    if (text && order.payment) this.pays(text, order.payment, !!refund);
    return came ?? this.worth.get(text) ?? order.payment?.amount ?? '0';
  }
  /** What the order comes to in sats, when this buyer is asked for more than that. */
  agreedSats(order:OrderView) {
    return order.payment?.status === 'requested' && !order.escrowTradeId && this.role(order) === 'buyer' ? askedMore(order, Number(order.payment.amount), line => this.satsFor(line)) : undefined;
  }
  /** The same, when the seller asks for less. */
  wholeSats(order:OrderView) {
    return order.payment?.status === 'requested' && !order.escrowTradeId && order.status !== 'cancelled' ? askedLess(order, Number(order.payment.amount), line => this.satsFor(line)) : undefined;
  }
  /** What this seller asks for with one press: the agreed price, when it is known in sats. */
  asking(order:OrderView) {
    return !order.escrowTradeId && !order.payment && this.role(order) === 'seller' ? orderSats(order, line => this.satsFor(line)) : undefined;
  }
  /** Asks for the agreed price where payments usually arrive, after accepting the order when that is still to do. */
  ask(order:OrderView, amount:number) {
    const page = this.view;
    void this.perform(async () => {
      const found = openMint(order);
      if (order.status === 'requested') await this.account.messaging.updateOrder(order.id, {status:'accepted'});
      const mint = await found;
      // The seller chooses when the usual service takes no new money.
      if (!mint) { if (this.view === page && this.selected === order.id) this.changeView('payment'); return; }
      await this.request(order, String(amount), mint);
      this.announce(order.status === 'requested' ? 'Order accepted and payment requested' : 'Payment requested');
    });
  }
  /** Asks the buyer for money. What never reached this seller is named, so that the buyer can pay again. */
  async request(order:OrderView, amount:string, mint:string) {
    const missing = missingMoney(order, this.messages(order));
    await this.account.messaging.updateOrder(order.id, {payment:{amount, mint, unit:'sat', status:'requested', ...(missing.length ? {missing} : {})}});
  }
  askedTooMuch = (order:OrderView) => {
    const agreed = this.agreedSats(order);
    return agreed ? `This order comes to ${numberFormat.format(agreed)} ${mintUnitLabel(order.payment!.mint, agreed)}. You are asked for more than that.` : '';
  };
  takenBack(order:OrderView) { return takenBack(order, this.messages(order), this.reused(order)); }
  paymentTitle(order:OrderView) { return paymentTitle({...order, money:this.money(order).money, unsent:this.unsent(order).length ? 'other' : undefined}, this.role(order)); }
  /** What to ask before cancelling an order that was paid, or that somebody carries. */
  cancelQuestion(order:OrderView) { return cancelQuestion(this.facts(order), this.role(order), nameFor(this.peer(order))); }
  finishQuestion(order:OrderView) { return finishQuestion(this.facts(order), this.role(order), nameFor(this.peer(order))); }
  /** The payment code in a message that is money at this mint. */
  private async payment(text:string, mint:string) {
    return (await cashuParts(text)).find(part => part.type === 'cashu' && part.mint === mint.replace(/\/+$/, '') && part.unit === 'sat');
  }
  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_PAYMENT_CACHE) {
    if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, value);
  }
  /** Reading a payment code takes a moment; until then it counts, so nobody is invited to pay twice. */
  private pays(text:string, due:{mint:string;amount:string}, refund = false) {
    const mint = due.mint.replace(/\/+$/, ''), least = refund ? String(leastRefund(Number(due.amount))) : due.amount, key = [mint, least, text].join(' '), known = this.whole.get(key);
    if (known !== undefined) return known;
    this.setBounded(this.whole, key, true);
    void this.payment(text, mint).then(sent => {
      if (sent?.amount === due.amount) return;
      if (sent) this.setBounded(this.worth, text, sent.amount);
      if (!sent || BigInt(sent.amount) < BigInt(least)) this.setBounded(this.whole, key, false);
      this.invalidateSnapshot();
      this.syncUnread(); if (this.dialog.open) this.render();
    }).catch(() => {});
    return true;
  }
  /** What this person does or waits for next. */
  nextStep(order:OrderView) {
    const unconfirmedPickup = order.pickupReceipt && order.pickupReceipt.confirmedAt == null;
    if (unconfirmedPickup) return orderNextStep(this.facts(order), this.role(order), nameFor(this.peer(order)));
    const snap = this.snapshot();
    if (snap.nextStepCache.has(order.id)) return snap.nextStepCache.get(order.id);
    const step = orderNextStep(this.facts(order), this.role(order), nameFor(this.peer(order)));
    snap.nextStepCache.set(order.id, step);
    return step;
  }
  /** What this person sends for the order now: the payment, or money of a cancelled order that goes back. */
  private due(order:OrderView):string|undefined {
    const role = this.role(order), round = this.takenBack(order);
    if (!order.payment || order.escrowTradeId) return;
    if (role === 'buyer' && order.payment.status === 'requested' && order.status !== 'cancelled') return paymentName(order, {round});
    if (role === 'seller' && order.status === 'cancelled') return paymentName(order, {returning:true, round});
  }
  /** Whether it is on its way at this moment. */
  sending(order:OrderView) { const due = this.due(order); return !!due && paymentMoving(due); }
  /** Whether this browser started it and it has not reached the other person. */
  cutOff(order:OrderView) { const due = this.due(order); return !!due && !paymentMoving(due) && paymentUnfinished(due); }
  /** Other payments for the order that never reached anybody: it was cancelled first, or another amount was asked for. */
  unsent(order:OrderView) { const due = this.due(order); return unfinishedFor(order.id).filter(({name}) => !due || !samePayment(name, due)); }
  /** People are going, not a parcel. Older apps don't say how many, but the listing may take only people. */
  rides(order:OrderView) {
    const job = order.deliveryRequest;
    return !!job && (!!job.passengers || !job.collection && courierListingType(this.options.current?.(order.items?.[0]?.id ?? '') ?? {}) === 'passenger');
  }
  private saleOver(job:OrderView) {
    const sale = job.sourceOrderId ? this.snapshot().ordersById.get(job.sourceOrderId) : undefined;
    return !!sale && (sale.status === 'cancelled' || !!sale.escrowTradeId && ['returning', 'refunded'].includes(this.escrow?.trouble?.(sale) ?? ''));
  }
  /** The delivery of this order whose courier waits for money, else a cancelled one that this person's money is still tied up in. */
  courierMoney(order:OrderView):{job:OrderView; money:CourierMoney}|undefined {
    const jobs = this.snapshot().jobsBySourceId.get(order.id);
    if (!jobs) return undefined;
    let found:{job:OrderView; money:CourierMoney}|undefined, paid = found;
    for (const job of jobs) {
      if (this.role(job) !== 'buyer') continue;
      const money = courierMoney({...job, money: this.money(job).money, twice: this.twice(job).kind});
      if (money === 'asked') return {job, money};
      if (money === 'sent' || money === 'paid') paid ??= {job, money};
      else if (money) found ??= {job, money};
    }
    return found ?? paid;
  }
  private facts(order:OrderView):OrderFacts {
    const receipt = order.pickupReceipt;
    const unconfirmedPickup = !!receipt && receipt.confirmedAt == null;
    const snap = this.snapshot();
    if (!unconfirmedPickup) {
      const cached = snap.factsCache.get(order.id);
      if (cached) return cached;
    }
    const fresh = receipt && (receipt.confirmedAt != null || receipt.collectedAt + 120 > Date.now() / 1000);
    const jobs = snap.jobsBySourceId.get(order.id);
    const computed: OrderFacts = {...order, twice: this.twice(order).kind, reused: this.usedTwice(order), replaced: replacedBy(order, this.orders()), unsent: this.sending(order) ? 'moving' : this.cutOff(order) ? 'due' : this.unsent(order).length ? 'other' : undefined, ride: this.rides(order), cancelledByOther: order.role !== 'courier' && !!order.cancelledBy && order.cancelledBy !== this.owner(), trouble: order.escrowTradeId ? this.escrow?.trouble?.(order) : undefined, givenBack: !!order.escrowTradeId && !!this.escrow?.givenBack?.(order), decidedBack: !!order.escrowTradeId && !!this.escrow?.decidedBack?.(order), helper: order.escrowTradeId ? this.escrow?.helper?.(order) : undefined, pickupReceipt: fresh ? receipt : undefined, saleOver: this.saleOver(order), courierMoney: this.courierMoney(order)?.money, courierStatus: this.courierJob(order)?.status, courierDeclined: !!jobs?.some(job => job.status === 'cancelled'), money: this.money(order).money, asksMore: this.agreedSats(order) !== undefined, cost: openOrFree(order), locked: !!order.escrowTradeId && !!this.escrow?.locked?.(order), elsewhere: !!order.escrowTradeId && !!this.escrow?.elsewhere?.(order), checking: !!order.escrowTradeId && !!this.escrow?.checking?.(order), released: !!order.escrowTradeId && !!this.escrow?.released?.(order)};
    if (!unconfirmedPickup) snap.factsCache.set(order.id, computed);
    return computed;
  }
  announce(text:string) { this.announcement = text; }

  card(order):HTMLElement {
    return createOrderCard(order, {owner:this.owner(), deliveries:this.tab === 'deliveries', step:this.openStep(order), trip:this.trip(order), unread:!!this.unread.unread(order.id), price:item => this.shownPrice(order, item), onOpen:() => this.showDetail(order), image:order.items?.[0]?.image ?? this.imageFor(order.items?.[0])});
  }
  openProfile(pubkey:string) { this.dialog.hide(); this.onProfile(pubkey); }
  clearEditors() { for (const editor of this.editors) editor.destroy(); this.editors = []; }

  syncUnread() {
    const visible = this.view === 'detail' && readingSurface(this.dialog);
    this.unread.update(this.data.status === 'ready' && !this.isPreview() ? this.data.ownerPubkey : null, orderNotifications(this.data.conversations, this.data.orders || []), visible ? this.selected : null);
    if (visible && this.selected) this.options.onOrderShown?.(this.selected);
    const waiting = this.isPreview() ? 0 : (this.data.orders || []).filter(order => this.unread.unread(order.id) || this.waitsForMe(order)).length;
    if (waiting !== this.waiting) { this.waiting = waiting; this.options.onUnread?.(waiting); }
  }
  /** A finished order's status already says so. */
  openStep(order:OrderView) { const step = this.nextStep(order); return nothingLeft(step?.key) ? undefined : step; }
  /** A job that was cancelled or paid back is history, unless this person still has something to do. */
  private isOpen(order:OrderView) {
    const step = this.openStep(order);
    return !!step?.yours || !/^(cancelled|refund|decided|declined)/.test(step?.key ?? '') && (!terminal(order) || !!step);
  }
  /** The next move is this person's, so Orders says so until they make it. */
  waitsForMe(order:OrderView) { return !order.archived && this.openStep(order)?.yours === true; }
  async perform(task:() => unknown) {
    if (this.busy) return;
    this.error = ''; this.busy = true;
    try { await task(); this.data = this.account.state(); }
    catch (cause) { this.error = cause?.message || 'Could not save this update. Try again.'; }
    finally { this.busy = false; if (!(this.view === 'review' || (this.error && formViews.includes(this.view)))) this.render(); }
  }
  /** Collects what waits for this person. When the sender took one of two payments back, the other one is as good. */
  async collect(token:string, from:OrderView) {
    const collect = this.options.onCollect!;
    try { return await collect(token, from); }
    catch (cause) {
      this.data = this.account.state();
      const order = this.orders().find(item => item.id === from.id), next = order && cashuTokens(this.money(order).message?.text ?? '')[0];
      if (cause?.message !== MONEY_GONE || !next || next === token) throw cause;
      return await collect(next, from);
    }
  }
  /** Brings back money that nobody has collected. What another device of theirs may have done is never done twice. */
  async takeBack(token:string, order:OrderView) {
    try { await this.options.onTakeBack!(token, order); }
    catch (cause) { throw cause?.message === MONEY_GONE ? new Error(SENT_GONE) : cause; }
  }
  update(order, patch, announcement?:string) { void this.perform(async () => { await this.account.messaging.updateOrder(order.id, patch); this.announce(announcement || 'Order updated'); }); }
  dropMap() {
    this.mapGeneration++; this.map?.destroy().catch(() => {}); this.map = this.mapLoading = this.mapHost = this.mapOrderId = undefined;
  }
  stopLocation({ publish = true } = {}) {
    this.paused = undefined;
    if (!this.sharing) return;
    const stopped = this.sharing; this.sharing = undefined;
    if (stopped.watch !== undefined) navigator.geolocation?.clearWatch(stopped.watch);
    clearTimeout(stopped.timeout); clearInterval(stopped.repeat); void stopped.awake?.release().catch(() => {});
    if (publish && this.data.status === 'ready' && this.data.ownerPubkey === stopped.owner) void this.account.messaging.updateOrder(stopped.orderId, { location: null }).catch(() => {});
  }
  changeView(next:View) { this.clearEditors(); if (next !== 'history') this.courierUI?.hide(); if (['history', 'review'].includes(next)) this.stopLocation(); this.view = next; this.error = ''; if (next !== 'detail') this.dropMap(); }
  openRoute(ownCarrier = false) { this.changeView('route'); this.ownCarrier = ownCarrier; this.render(); }
  showHistory() { this.changeView('history'); this.selected = undefined; this.render(); if (this.dialog.open) this.onNavigate(undefined, this.tab); }
  showDetail(order) {
    this.clearEditors();
    if (this.selected !== order.id) { this.stopLocation(); this.dropMap(); }
    this.lookedFor.clear();
    this.selected = order.id; this.view = 'detail'; this.error = ''; this.render(); if (this.dialog.open) this.onNavigate(order.id);
  }
  showTab(key:string) { this.autoTab = false; this.tab = key; this.error = ''; this.render(); if (this.dialog.open) this.onNavigate(undefined, this.tab); }
  /** An empty tab nobody picked gives way to one that has something in it, news first. */
  private leaveEmptyTab() {
    if (!this.autoTab || this.data.status !== 'ready' || this.filteredOrders(this.tab).length || this.tab === 'purchases' && this.basket?.count()) return;
    const tabs = ['purchases', 'sales', 'deliveries', ...(this.escrow?.showJobs() ? ['escrow'] : [])];
    this.tab = tabs.find(tab => this.tabUnread(tab)) ?? tabs.find(tab => tab !== 'escrow' && this.filteredOrders(tab).length) ?? this.tab;
  }
  /** Buying goes on by itself once the seller has a name to answer to. */
  private askWho(intent) { this.account.showAccount(intent?.type === 'buy' ? {reason:'Your order comes next. The seller sees this name and answers you here.'} : undefined); }
  requestReady(intent) {
    if (this.isPreview()) { this.pending = undefined; this.error = 'Switch to the live market to place an order.'; this.view = 'history'; this.render(); if (!this.dialog.open) this.dialog.showModal(); return false; }
    if (this.data.status !== 'ready') { this.pending = intent; if (!this.restoring) this.askWho(intent); return false; }
    return true;
  }
  /** An order that somebody opened before it reached this device. */
  private awaited?:string;
  open(id?:string, section?:string) {
    if (['purchases', 'sales', 'deliveries', 'archived', 'escrow'].includes(section)) this.tab = section;
    this.autoTab = !id && (!section || section === 'purchases');
    this.data = this.account.state();
    // Opening Orders from its badge shows what waits for this person first, then the unread order, rather than an empty tab.
    const tabs = ['purchases', 'sales', 'deliveries', ...(this.escrow?.showJobs() ? ['escrow'] : [])], waits = (tab:string) => tab !== 'escrow' && this.filteredOrders(tab).some(order => this.waitsForMe(order));
    const waiting = section || id || waits(this.tab) ? undefined : tabs.find(waits);
    if (waiting) this.tab = waiting;
    else if (!section && !id && !this.tabUnread(this.tab)) this.tab = tabs.find(tab => this.tabUnread(tab)) ?? (['purchases', 'sales'].includes(this.tab) ? this.tab : 'purchases');
    this.leaveEmptyTab();
    const guestBasket = !this.isPreview() && !id && this.tab === 'purchases' && this.data.status === 'signed-out' && this.basket?.count();
    if (!guestBasket && !(this.courierUI && this.tab === 'deliveries' && !id) && !this.requestReady({ type: 'history', id, section })) return;
    const order = id && this.orders().find(item => item.id === id);
    if (order) this.showDetail(order); else { this.showHistory(); if (id) { this.error = NOT_HERE; this.awaited = id; this.render(); } }
    if (!this.dialog.open) this.dialog.showModal();
    this.syncUnread();
    this.syncArrivalTimer();
  }
  buy(value, basketSelection?: {items: BasketItem[]; owner: string}, withEscrow = false) {
    this.data = this.account.state();
    if (!this.requestReady({ type: 'buy', listing: value, basketSelection, withEscrow })) return;
    this.basketSelection = basketSelection; this.withEscrow = withEscrow;
    this.stopLocation(); this.dropMap(); this.listing = value; this.view = 'review'; this.selected = undefined; this.error = ''; this.render(); if (!this.dialog.open) this.dialog.showModal();
  }
  private placeValue(place?:Partial<DeliveryPlace>) { return place?.address ? {value:{label:place.label ?? '', address:place.address, ...(place.coordinates ? {coordinates:place.coordinates} : {})}} : {}; }
  /** The address this person used last, from their own orders on this device. */
  usedPlace(kind:'delivery'|'pickup'):Partial<DeliveryPlace>|undefined {
    const owner = this.owner(), orders = [...this.orders()].sort((a, b) => b.createdAt - a.createdAt);
    if (kind === 'delivery') return orders.find(order => order.buyer === owner && order.deliverTo)?.deliverTo;
    for (const order of orders) {
      if (order.buyer === owner && order.deliveryRequest?.collection?.merchant === owner) return order.deliveryRequest.pickup;
      if (order.seller === owner && ['pickup', 'buyer-courier'].includes(order.fulfillment ?? '') && order.shipment.stops[0]?.address) return order.shipment.stops[0];
    }
  }
  /** What was typed for this order before, by this person. */
  private readonly typedOrders = typedOrders(tabStorage());
  get typedForm() { return JSON.stringify([this.owner() ?? '', ...(this.basketSelection?.items.map(item => item.listing.id) ?? [this.listing?.id])]); }
  typed():TypedOrder|undefined { return this.view === 'review' && this.listing ? this.typedOrders.read(this.typedForm) : undefined; }
  keepTyped(change:TypedOrder) { if (this.view === 'review' && this.listing) this.typedOrders.write(this.typedForm, change); }
  forgetTyped(form = this.typedForm) { this.typedOrders.forget(form); this.rebooked = undefined; }
  private keepPlace = (index:number) => (value:DeliveryPlace) => { const places = [...this.typed()?.places ?? []]; places[index] = value; this.keepTyped({places:Array.from(places, place => place)}); };
  /** One address field. A street that several towns have is looked for near the other end of the trip, or where orders usually go. */
  private placeInput(label:string, value?:Partial<DeliveryPlace>, options:Partial<DeliveryPlaceInputOptions> = {}) {
    const near = () => this.editors.find(editor => editor !== input)?.point() ?? (label === 'Destination' ? this.current()?.shipment.stops[0]?.coordinates : undefined) ?? this.usualArea();
    const input = createDeliveryPlaceInput({label, near, ...(this.options.searchPlaces ? {searchPlaces:this.options.searchPlaces} : {}), ...options, ...this.placeValue(value)});
    return input;
  }
  private usualArea():Coordinates|undefined {
    const listing = this.listing as {coordinates?:Coordinates|null; serviceAreas?:ServiceAreas|null; location?:string}|null;
    if (listing && !listing.serviceAreas?.pickup && !listing.coordinates && listing.location) preloadTownPoint();
    const listed = listing ? listing.serviceAreas?.pickup ? serviceAreaCenter(listing.serviceAreas.pickup) : listing.coordinates ?? townPointFn?.((listing.location ?? '').split(',')[0]) ?? undefined : undefined;
    // A driver goes where they work, which says more than where earlier orders went.
    if (listed && this.view === 'review' && isTransportService(this.listing!)) return listed;
    const places = [...this.orders()].sort((a, b) => b.createdAt - a.createdAt).flatMap(order => [order.deliverTo, ...order.shipment.stops]);
    const area = this.courier?.getListings().find(item => item.serviceAreas)?.serviceAreas.pickup;
    return places.find(place => place?.coordinates)?.coordinates ?? listed ?? (area && serviceAreaCenter(area));
  }
  /** This courier already finished a delivery for this person. */
  usedCourier(pubkey:string) { const owner = this.owner(); return this.orders().some(order => order.buyer === owner && order.seller === pubkey && !!order.deliveryRequest && !order.deliveryRequest.passengers && order.status === 'delivered'); }
  /** What was last arranged for this order, so nobody types it again for the next courier. */
  lastDelivery(order:OrderView) {
    const jobs = this.snapshot().jobsBySourceId.get(order.id);
    if (!jobs) return undefined;
    let latest: OrderView | undefined;
    for (const job of jobs) if (job.deliveryRequest && this.role(job) === 'buyer' && (!latest || job.createdAt > latest.createdAt)) latest = job;
    return latest;
  }
  /** Somebody was asked for a trip before, whatever became of it. */
  askedCourier(pubkey:string) { const owner = this.owner(); return this.orders().some(order => order.buyer === owner && order.seller === pubkey && !!order.deliveryRequest); }
  dropped() { return droppedTrips(this.orders(), this.owner()); }
  /** The finished trip that somebody books once more. */
  private rebooked?:OrderView;
  /** Opens the same driver's or courier's listing again, or a search when they stopped offering it. */
  bookAgain(order:OrderView, words:string) {
    const id = order.items[0]?.id, {current, onSale, onListing, onFindOther} = this.options;
    if (!id || !onListing || current?.(id) && !onSale?.(id)) return onFindOther?.(words);
    this.rebooked = order;
    onListing(id);
  }
  /** What is known of the trip that this form is for. */
  tripBefore():{trip?:OrderView['deliveryRequest']; note?:string} {
    const again = this.rebooked?.items[0]?.id === this.listing?.id && this.rebooked?.buyer === this.owner() ? this.rebooked : undefined;
    return again ? {trip:again.deliveryRequest} : this.dropped();
  }
  /** The tabs shown; also falls back from Escrow jobs once they are unavailable. */
  sections():[string,string][] {
    if (this.data.status === 'signed-out') return [];
    const sections:[string,string][] = [['purchases', 'Purchases'], ['sales', 'Sales'], ['deliveries', 'Transport']];
    if (this.escrow?.showJobs()) sections.push(['escrow', 'Escrow jobs']);
    sections.push(['archived', 'Archived']);
    return sections;
  }
  /** Opens the order review for one seller's basket group. */
  /** A basket can be days old, so it shows what the sellers ask now. */
  basketGroups() { return this.basketNow().map(group => ({...group, items: group.items.filter(item => !unavailable(item.listing))})).filter(group => group.items.length) }
  /** What left the market while it was in the basket. */
  basketGone() { return this.basketNow().flatMap(group => group.items.map(item => item.listing)).filter(unavailable) }
  private basketNow() { return (this.basket?.groups() ?? []).map(group => ({...group, items: group.items.map(item => ({...item, listing: this.latest(item.listing)}))})) }
  latest<T extends OrderListing>(listing: T): T { const now = this.options.current?.(listing.id); return now && now.eventId !== listing.eventId ? {...listing, ...keep(now)} : listing }
  checkoutBasket(seller: string) {
    const group = this.basketGroups().find(value => value.seller === seller); if (!group?.items.length) return
    this.buy(group.items[0].listing, {items: group.items, owner: this.owner() || ''})
  }
  basketChanged() { this.basketVersion++ }
  /** True when an order on this tab has an update the reader has not opened. */
  tabUnread(tab:string) { return tab === 'escrow' ? (this.escrow?.attention?.() ?? 0) > 0 : ['purchases', 'sales', 'deliveries'].includes(tab) && this.filteredOrders(tab).some(order => !!this.unread.unread(order.id) || this.waitsForMe(order)) }
  /** The current tab after the history filters; unread dots and tab choice ignore these filters. */
  /** Agreed, and the money did not go back, so its price belongs in the totals. */
  counts(order:OrderView) { return !['requested', 'cancelled'].includes(order.status) && !this.refunded(order); }
  private refunded(order:OrderView) { return /^(?:refunded|returning)-/.test(this.nextStep(order)?.key ?? ''); }
  visibleOrders() { return ['purchases', 'sales', 'archived'].includes(this.tab) ? filterOrders(this.filteredOrders(), {period: this.period, status: this.statusFilter}) : this.filteredOrders() }
  exportCsv() {
    const csv = ordersCsv(this.visibleOrders().map(order => this.refunded(order) ? {...order, status:'refunded'} : order), this.owner() ?? '', nameFor)
    const link = document.createElement('a'), url = URL.createObjectURL(new Blob([csv], {type: 'text/csv'}))
    link.href = url; link.download = `iris-market-${this.tab}-${new Date().toISOString().slice(0, 10)}.csv`; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  filteredOrders(tab = this.tab) {
    const owner = this.owner();
    // What waits for this person comes first.
    const first = (list:OrderView[]) => tab === 'archived' ? list : [...list].sort((a, b) => Number(this.waitsForMe(b)) - Number(this.waitsForMe(a)));
    if (tab === 'deliveries') return first(courierJobs(this.orders(), owner));
    // A courier's jobs are under Transport, not among the things they sell.
    return first(this.orders().filter(order => tab === 'archived' ? order.archived : !order.archived && (tab === 'purchases' ? order.buyer === owner : order.seller === owner && !order.deliveryRequest))
      .sort((a, b) => b.updatedAt - a.updatedAt));
  }
  /** The delivery while it is under way. A courier I booked for these goods has the route in their own order. */
  trip(order:OrderView):string|undefined {
    const route = this.route(order);
    if (!route || terminal(order)) return;
    return [order.status === 'requested' ? this.live(order)?.title : undefined, order.deliveryRequest!.passengers && peopleLabel(order.deliveryRequest!.passengers), route].filter(Boolean).join(' · ');
  }
  /** From where to where a job goes. */
  route(order:OrderView):string|undefined {
    const from = order.shipment?.stops?.[0]?.address ?? order.deliveryRequest?.pickup.address, to = order.shipment?.stops?.at(-1)?.address ?? order.deliveryRequest?.destination.address;
    return order.deliveryRequest && from && to ? `${from} → ${to}` : undefined;
  }
  live(order = this.current()):Live|null { return order ? liveDelivery(order, this.courierJob(order), this.owner()) : null; }
  shipmentMap(order):HTMLElement|null {
    const live = this.live(order);
    if (!live) return null;
    if (!this.mapHost || this.mapOrderId !== order.id) {
      this.dropMap(); this.mapOrderId = order.id; const host = this.mapHost = node('div', undefined, 'order-map-section');
      const canvas = node('div', undefined, 'order-map'); canvas.setAttribute('aria-label', 'Route map');
      const status = node('p', '', 'small muted'); status.setAttribute('role', 'status');
      host.append(canvas, status);
      const generation = this.mapGeneration;
      this.mapLoading = import('../map/shipment.ts').then(({ setupShipmentMap }) => setupShipmentMap(canvas, { dark: dark(), onError: cause => { if (generation === this.mapGeneration) status.textContent = cause.message || 'Map unavailable'; } })).then(async instance => {
        if (this.destroyed || generation !== this.mapGeneration || !this.dialog.open || this.view !== 'detail') { await instance.destroy(); return; }
        this.map = instance; this.map.setShipment((this.live() ?? live).map); this.map.resize();
      }).catch(() => { if (generation === this.mapGeneration) status.textContent = 'Map unavailable. See the delivery details below.'; });
    } else if (this.map) this.map.setShipment(live.map);
    return this.mapHost;
  }
  /** A seller on the way to the buyer's address, without a route or a courier. */
  deliversSelf(order:OrderView) { return order.seller === this.owner() && order.status === 'in-transit' && !!order.deliverTo && !order.shipment.stops.length && !order.deliveryOrderId && !order.pickupAuthorization; }
  /** The own stop to share the way to: the given one while it is open, or else the next. */
  sharedStop(order:OrderView|undefined, stopId:string) {
    if (!order || terminal(order) || order.archived) return;
    const open = this.deliversSelf(order) ? [{ id: DELIVER_TO }] : order.shipment?.stops?.filter(stop => stop.status !== 'completed' && (order.seller === this.owner() || stop.courierPubkey === this.owner())) ?? [];
    return open.find(stop => stop.id === stopId) ?? open[0];
  }
  /** Browsers give no position to a hidden page. Sharing goes on when the person comes back, such as from a map app. */
  pauseLocation() {
    const session = this.sharing; if (!session) return;
    this.stopLocation({ publish: false }); this.paused = { orderId: session.orderId, stopId: session.stopId, until: session.until };
  }
  resumeLocation() {
    const paused = this.paused; this.paused = undefined;
    if (!paused || paused.until <= Date.now() || !this.dialog.open || this.selected !== paused.orderId) return;
    const order = this.current(), stop = this.sharedStop(order, paused.stopId);
    if (stop) this.startLocation(order, stop, paused.until);
  }
  startLocation(order, stop, until = Date.now() + 60 * 60 * 1000) {
    if (!navigator.geolocation) { this.error = 'Location sharing is unavailable in this browser.'; this.render(); return; }
    this.stopLocation();
    const session:Sharing = { orderId: order.id, stopId: stop.id, owner: this.owner(), until, lastAt: 0, sending: false, send: () => send(), watch: undefined, timeout: undefined }; this.sharing = session;
    // A tunnel or a lift is no reason to stop once there has been a position.
    const failed = cause => { if (this.sharing !== session || session.latest && cause?.code !== 1) return; this.stopLocation(); this.error = cause?.code === 1 ? 'Location permission was not granted.' : 'Could not get your location. Try again.'; this.render(); };
    const send = () => {
        if (this.sharing !== session || !session.latest || document.visibilityState === 'hidden' || !this.dialog.open || this.selected !== session.orderId) return;
        const at = Date.now(); if (session.sending || at - session.lastAt < 15000) return;
        session.lastAt = at; session.sending = true;
        void this.account.messaging.updateOrder(order.id, { location: { coordinates: session.latest.coordinates, stopId: session.stopId } }).catch(cause => { if (this.sharing === session) { this.stopLocation(); this.error = cause.message || 'Could not share location.'; this.render(); } }).finally(() => { session.sending = false; });
    };
    try {
      session.watch = navigator.geolocation.watchPosition(position => {
        const coordinates = [position.coords.longitude, position.coords.latitude].map(value => Math.round(value * 100000) / 100000);
        if (!coordinates.every(Number.isFinite) || Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) return;
        session.latest = { coordinates: coordinates as [number, number], at: Date.now() }; send();
      }, failed, { enableHighAccuracy: false, maximumAge: 10000, timeout: 15000 });
      // Browsers report movement only. Someone waiting at a counter is still there.
      session.repeat = setInterval(() => { if (session.latest && Date.now() - session.latest.at < 10 * 60 * 1000) send(); }, 30000);
      session.timeout = setTimeout(() => { if (this.sharing === session) { this.stopLocation(); this.render(); } }, until - Date.now());
      // A dark screen would end it.
      void navigator.wakeLock?.request('screen').then(lock => { if (this.sharing === session) session.awake = lock; else void lock.release(); }).catch(() => {});
      this.error = ''; this.render();
    } catch (cause) { failed(cause); }
  }
  toggleLocation(order, leg) { if (this.sharing) { this.stopLocation(); this.render(); } else this.startLocation(order, leg); }
  /** Rebuild the page from account data, keeping the scroll position. */
  /** Payment codes already looked for recently (30s TTL) while this order is open. */
  private lookedFor = new Map<string, number>();
  private lookAgain?: ReturnType<typeof setTimeout>;
  /** Asks only the mint the seller chose. A code can name any server, which would learn who opened the order. */
  private lookForMoney() {
    clearTimeout(this.lookAgain);
    const open = this.view === 'detail' ? this.current() : undefined, look = this.options.onLookFor, now = Date.now();
    if (!open || !look) return;
    let again = false;
    // The courier's money can move on another device, too.
    for (const order of [open, this.courierMoney(open)?.job]) {
      const due = order?.payment, key = order && this.nextStep(order)?.key || '', twice = order ? this.twice(order).open : [];
      if (!order || !due || !twice.length && !/^(collect-payment|wait-collect|cancelled-uncollected(-.*)?|cancelled-take-back|cancelled-collect|refund-sent|payment-gone|cancelled-gone)$/.test(key)) continue;
      const {message, lost, refund} = this.money(order), texts = new Set([(message ?? lost ?? refund)?.text ?? '', ...twice.map(sent => sent.text)].filter(Boolean));
      // They can take it back, or collect it, while this page stays open.
      again ||= texts.size > 0 && (twice.length > 0 || /^(collect-payment|wait-collect|cancelled-collect|refund-sent)$/.test(key));
      for (const text of texts) {
        if ((now - (this.lookedFor.get(text) ?? 0)) < LOOKED_FOR_TTL_MS) continue;
        // Money that is gone may have come in here after all, which one look tells.
        this.setBounded(this.lookedFor, text, key.endsWith('-gone') ? Infinity : now, 64);
        void this.payment(text, due.mint).then(sent => { if (sent) void look(sent.token, order.id); }).catch(() => {});
      }
    }
    if (again) this.lookAgain = setTimeout(() => { if (document.visibilityState !== 'hidden') this.lookForMoney(); }, LOOKED_FOR_TTL_MS + 1000);
  }
  /** What went wrong was about the order as it was then. */
  private forgetOldError() {
    const order = this.view === 'detail' && this.error ? this.current() : undefined;
    const news = order && this.messages(order).filter(message => message.context?.order_id === order.id && containsCashu(message.text)).at(-1)?.id;
    const stage = order && JSON.stringify([order.id, order.status, order.payment?.status, order.payment?.amount, news]);
    // The next step says it already.
    const gone = [MONEY_GONE, SENT_GONE].includes(this.error), key = order && gone ? this.nextStep(order)?.key ?? '' : '', twice = order && gone ? this.twice(order) : undefined;
    // Another device of theirs was a moment quicker when the money is with them all the same.
    // While another payment can still come back, the page would only look as if nothing had happened.
    const told = !!order && gone && !(twice?.mine && twice.open.length && !/-one$/.test(twice.kind ?? '')) && (order.payment?.status === 'received' || /^refunded/.test(key) || ['payment-gone', 'payment-other-order', 'wait-confirm', 'pay-again', 'cancelled-unclear'].includes(key) || /-one$/.test(twice?.kind ?? ''));
    if (told || stage && this.errorStage && stage !== this.errorStage) { this.error = ''; this.errorStage = undefined; }
    else this.errorStage = stage;
  }
  render() {
    if (this.destroyed) return;
    this.invalidateSnapshot();
    this.syncUnread();
    if (this.view !== 'history' || this.tab !== 'deliveries') this.courierUI?.hide();
    if (!this.escrow?.showJobs() && this.tab === 'escrow') this.tab = 'purchases';
    if (this.view === 'route' || this.view === 'pickup-place') { const order = this.current(); if (!order || order.seller !== this.owner() || terminal(order)) this.view = 'detail'; }
    if (this.view === 'detail' && !this.current()) { this.showHistory(); return; }
    this.forgetOldError();
    const scrollTop = this.dialog.scrollTop;
    this.renderVersion++; this.clearEditors();
    if (this.view === 'review' && this.listing && isTransportService(this.listing)) { preloadTownPoint(); const last = this.tripBefore().trip, typed = this.typed()?.places; this.editors = [this.placeInput('Pickup', typed?.[0] ?? last?.pickup, {onDraftChange:this.keepPlace(0)}), this.placeInput('Destination', typed?.[1] ?? last?.destination, {onDraftChange:this.keepPlace(1)})]; }
    // Typed home addresses stay on this device until the order is sent, so nothing is looked up until asked.
    else if (this.view === 'review' && this.listing) this.editors = [this.placeInput('Delivery', this.typed()?.places?.[0] ?? this.usedPlace('delivery'), {title:'Delivery address', plain:true, optional:true, onDraftChange:this.keepPlace(0)})];
    if (this.view === 'pickup-place') this.editors = [this.placeInput('Pickup', this.current()?.shipment.stops[0] ?? this.usedPlace('pickup'), {title:'Pickup address', plain:true})];
    if (this.view === 'delivery' && this.current() && this.courier) {
      const order = this.current(), stops = order.shipment.stops, last = this.lastDelivery(order)?.deliveryRequest;
      const place = (label:string, value?:Partial<DeliveryPlace>) => this.placeInput(label, value && {...value, label});
      this.editors = [...(order.seller === this.owner() ? [place('Pickup', last?.pickup ?? stops[0] ?? this.usedPlace('pickup'))] : []), place('Destination', last?.destination ?? (stops.length > 1 ? stops.at(-1) : order.deliverTo))];
      // The courier needs both ends on the map to see the trip.
      for (const editor of this.editors) if (!editor.point()) editor.searchAddress();
    }
    this.renders++;
    flushSync();
    this.dialog.scrollTop = scrollTop;
    this.lookForMoney();
    this.syncArrivalTimer();
  }
  refresh(value = this.account.state()) {
    const previousOwner = this.data.ownerPubkey; this.data = value; this.invalidateSnapshot();
    if (previousOwner && (previousOwner !== this.data.ownerPubkey || this.data.status !== 'ready')) { this.whole.clear(); this.worth.clear(); this.lookedFor.clear(); this.stopLocation({ publish: false }); this.dropMap(); if (this.dialog.open) this.dialog.close(); }
    this.courierUI?.refresh();
    this.syncUnread();
    const order = this.current(), sharing = this.sharing;
    if (sharing) {
      // Sharing goes on to the next stop, so the customer can follow the whole trip.
      const stop = this.sharedStop(order, sharing.stopId);
      if (!stop) this.stopLocation();
      else if (document.visibilityState === 'hidden') this.pauseLocation();
      else if (stop.id !== sharing.stopId) { sharing.stopId = stop.id; sharing.lastAt = 0; queueMicrotask(sharing.send); }
    }
    if (this.pending && this.data.status === 'ready') { const intent = this.pending; this.pending = undefined; this.account.closeAccount?.(); if (intent.type === 'buy') this.buy(intent.listing, intent.basketSelection, intent.withEscrow); else this.open(intent.id, intent.section); return; }
    // It opens once it is here, unless they went on to something else.
    const arrived = this.dialog.open && this.view === 'history' && this.error === NOT_HERE ? this.orders().find(item => item.id === this.awaited) : undefined;
    if (arrived) { this.showDetail(arrived); this.syncUnread(); return; }
    if (this.dialog.open && this.view === 'history') this.leaveEmptyTab();
    // Preserve typing while private updates arrive in the background.
    if (this.dialog.open && !['review', 'route', 'delivery', 'payment', 'pickup-place'].includes(this.view)) this.render();
  }
  refreshCourier() {
    if (this.dialog.open && this.view === 'delivery') { this.providers++; flushSync(); return; }
    if (this.dialog.open && this.view === 'history' && this.tab === 'deliveries') this.courierUI?.refresh();
  }
  private needsArrivalTimer(): boolean {
    if (this.destroyed || !this.dialog.open || this.view !== 'detail' || document.visibilityState === 'hidden') return false;
    const order = this.current();
    return Boolean(order && (orderArrival(order) || this.live(order)?.map.location));
  }
  private syncArrivalTimer() {
    if (this.needsArrivalTimer()) {
      if (!this.arrivalTimer) {
        this.arrivalTimer = setInterval(() => this.refreshArrival(), 15000);
        (this.arrivalTimer as unknown as { unref?: () => void }).unref?.();
      }
    } else if (this.arrivalTimer) {
      clearInterval(this.arrivalTimer);
      this.arrivalTimer = undefined;
    }
  }
  refreshArrival() {
    if (!this.needsArrivalTimer()) { this.syncArrivalTimer(); return; }
    this.clock++; flushSync();
  }
  #listen() {
    const {dialog} = this;
    dialog.addEventListener('close', () => { this.clearEditors(); this.renderVersion++; this.courierUI?.hide(); this.stopLocation(); this.dropMap(); this.syncArrivalTimer(); this.syncUnread(); });
    const hidden = () => { this.syncUnread(); if (document.visibilityState === 'hidden') { this.pauseLocation(); this.syncArrivalTimer(); } else { this.lookForMoney(); this.resumeLocation(); this.syncArrivalTimer(); this.refreshArrival(); } };
    const focused = () => { this.syncUnread(); this.refreshArrival(); if (dialog.open && this.view === 'history') this.render(); };
    const uncovered = (event: Event) => { if (dialog.open && event.target !== dialog) queueMicrotask(focused); };
    const theme = () => { this.map?.setDark(dark()).catch(() => {}); };
    const appearance = matchMedia('(prefers-color-scheme: dark)');
    const settingsChanged = () => { if (!dialog.open) return; if (this.view === 'review') { this.tools++; flushSync(); } else if (this.view === 'history' || this.view === 'detail') this.render(); };
    document.addEventListener('visibilitychange', hidden); document.addEventListener('close', uncovered, true); window.addEventListener('focus', focused); window.addEventListener('market-themechange', theme);
    appearance.addEventListener('change', theme);
    window.addEventListener('market-tools-change', settingsChanged);
    const unsubscribe = this.account.onState?.(value => this.refresh(value)); this.syncUnread();
    // The wallet finishes or gives up a payment by itself, also after its page was left.
    this.#cleanup.push(onPaymentsChanged(() => { this.invalidateSnapshot(); this.syncUnread(); if (dialog.open && ['history', 'detail'].includes(this.view)) this.render(); }));
    this.#cleanup.push(() => { window.removeEventListener('market-tools-change', settingsChanged); clearInterval(this.arrivalTimer); clearTimeout(this.lookAgain); this.arrivalTimer = undefined; this.whole.clear(); this.worth.clear(); this.lookedFor.clear(); this.stopLocation(); this.dropMap(); this.courierUI?.destroy(); this.destroyed = true; unsubscribe?.(); window.removeEventListener('focus', focused); document.removeEventListener('visibilitychange', hidden); document.removeEventListener('close', uncovered, true); window.removeEventListener('market-themechange', theme); appearance.removeEventListener('change', theme); });
  }
  destroy() { for (const stop of this.#cleanup.splice(0)) stop(); }
}
