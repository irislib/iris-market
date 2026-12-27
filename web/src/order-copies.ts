/**
 * One order as a person's devices hand it to each other. The apps write the same record,
 * see `crates/market-core/src/orders/device_sync.rs`.
 */
import type {Order, OrderRecord} from './orders.ts';

export type Clocks = Record<string, number>;
const HEX = /^[a-f0-9]{64}$/, CLOCK = /^[a-f0-9]{64}:[a-f0-9]{64}$/;
const MAX_CLOCKS = 64;
export const MAX_TOOK_BACK = 20;
const RANK = ['requested', 'accepted', 'in-transit', 'delivered', 'cancelled'];

/** Taking money back can't be undone, so what any device knows about it stays. */
export function addTookBack(order:Order, role:'buyer' | 'seller', ids:readonly string[] = []) {
  if (ids.length) order.tookBack = {...order.tookBack, [role]:[...new Set([...(order.tookBack?.[role] ?? []), ...ids])].slice(-MAX_TOOK_BACK)};
}

/** Every step gives an order a new identity, so two devices see which orders differ. */
export const orderKey = (id:string, clocks:Clocks) =>
  `order\n${id}\n${Object.keys(clocks).sort().map(key => `${key}=${clocks[key]}`).join(',')}`;
const behind = (a:Clocks, b:Clocks) => Object.keys(b).some(key => b[key] > (a[key] ?? 0));
const later = (clocks:Clocks, other:Clocks) => {
  const all = {...clocks};
  for (const [key, seq] of Object.entries(other)) all[key] = Math.max(seq, all[key] ?? 0);
  return all;
};

/** Leaves out where somebody is right now: that goes out live or not at all. */
export function shareOrder(record:OrderRecord) {
  const {location:_, ...shipment} = record.order.shipment;
  return {order:{...record.order, shipment}, clocks:record.clocks,
    ...(record.cancelledBy ? {cancelledBy:record.cancelledBy} : {}),
    ...(record.declined ? {declined:true} : {}),
    ...(record.left ? {left:true} : {}),
    ...(record.stranded ? {stranded:true} : {}),
    ...(record.reported ? {reported:true} : {}),
    ...(record.terminalAt != null ? {closedAt:record.terminalAt} : {}),
    ...(record.sourceOrderId ? {sourceOrderId:record.sourceOrderId} : {}),
    ...(record.deliveryOrderId ? {deliveryOrderId:record.deliveryOrderId} : {}),
    ...(record.archived ? {archived:true} : {})};
}
export type SharedOrder = ReturnType<typeof shareOrder>;

/** Reads a copy; `snapshot` checks the order itself. */
export function readOrderCopy(value:unknown, snapshot:(raw:unknown) => Order):OrderRecord | undefined {
  try {
    const raw = value as {order:unknown; clocks:Clocks; cancelledBy?:string; declined?:boolean; left?:boolean; stranded?:boolean; reported?:boolean; closedAt?:number; sourceOrderId?:string; deliveryOrderId?:string; archived?:boolean};
    const order = snapshot(raw.order), clocks = Object.entries(raw.clocks);
    if (!clocks.length || clocks.length > MAX_CLOCKS || clocks.some(([key, seq]) => !CLOCK.test(key) || !Number.isSafeInteger(seq) || seq < 1 || seq > 1e9)) return;
    if (raw.cancelledBy !== undefined && !HEX.test(raw.cancelledBy)) return;
    const {location:_, ...shipment} = order.shipment;
    return {order:{...order, shipment}, clocks:Object.fromEntries(clocks), archived:raw.archived === true,
      ...(raw.cancelledBy ? {cancelledBy:raw.cancelledBy} : {}),
      ...(raw.declined === true ? {declined:true as const} : {}),
      ...(raw.left === true ? {left:true as const} : {}),
      ...(raw.stranded === true ? {stranded:true as const} : {}),
      ...(raw.reported === true ? {reported:true as const} : {}),
      ...(Number.isSafeInteger(raw.closedAt) ? {terminalAt:raw.closedAt} : {}),
      ...(typeof raw.sourceOrderId === 'string' ? {sourceOrderId:raw.sourceOrderId} : {}),
      ...(typeof raw.deliveryOrderId === 'string' ? {deliveryOrderId:raw.deliveryOrderId} : {})};
  } catch { /* An order this version cannot read stays on the other device. */ }
}

/**
 * Both devices took steps the other has not seen. They must agree afterwards, a phone and
 * a browser too, so nothing here may depend on which of the two is asking.
 */
function join(a:OrderRecord, b:OrderRecord):{order:Order; stranded?:true} {
  const newer = a.order.updatedAt - b.order.updatedAt
    || (orderKey(a.order.id, a.clocks) >= orderKey(b.order.id, b.clocks) ? 1 : -1);
  const [first, second, stranded] = newer > 0 ? [a.order, b.order, a.stranded] : [b.order, a.order, b.stranded];
  const order = structuredClone(first);
  // A parcel whose courier dropped out since is not on its way any more.
  if (RANK.indexOf(second.status) > RANK.indexOf(order.status) && !(stranded && second.status === 'in-transit')) order.status = second.status;
  if (!order.payment || second.payment?.status === 'received' && order.payment.status !== 'received') {
    if (second.payment) order.payment = structuredClone(second.payment);
  }
  if (!order.routeId) { order.routeId = second.routeId; order.shipment = structuredClone(second.shipment); }
  return {order, stranded};
}

/** What this device keeps after another sent its copy, or nothing when that was no news. */
export function mergeOrderCopy(known:OrderRecord | undefined, copy:OrderRecord):OrderRecord | undefined {
  if (!known) return copy;
  if (!behind(known.clocks, copy.clocks)) return;
  const {location, ...shipment} = known.order.shipment;
  const mine = {...known, order:{...known.order, shipment}};
  const {order, stranded} = behind(copy.clocks, known.clocks) ? join(mine, copy) : {order:structuredClone(copy.order), stranded:copy.stranded};
  if (location) order.shipment.location = location;
  for (const role of ['buyer', 'seller'] as const) for (const {order:{tookBack}} of [known, copy]) addTookBack(order, role, tookBack?.[role]);
  const {cancelledBy = copy.cancelledBy, declined = copy.declined, left = copy.left, reported = copy.reported, terminalAt = copy.terminalAt,
    sourceOrderId = copy.sourceOrderId, deliveryOrderId = copy.deliveryOrderId, stranded:_, ...rest} = known;
  return {...rest, order, clocks:later(known.clocks, copy.clocks),
    ...(cancelledBy && order.status === 'cancelled' ? {cancelledBy} : {}),
    ...(declined && order.status === 'cancelled' ? {declined} : {}),
    ...(left && order.status === 'cancelled' ? {left} : {}),
    ...(stranded && ['accepted', 'cancelled'].includes(order.status) ? {stranded} : {}),
    ...(reported && order.status === 'delivered' ? {reported} : {}),
    ...(terminalAt != null ? {terminalAt} : {}),
    ...(sourceOrderId ? {sourceOrderId} : {}), ...(deliveryOrderId ? {deliveryOrderId} : {})};
}
