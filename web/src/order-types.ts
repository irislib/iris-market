import type {DeliveryCost} from './delivery-cost.ts';
import type {HandoffAction, HandoffKey} from './order-handoff.ts';
import type {PickupRole, PickupView} from './pickup-receipt.ts';
import {isTransportService} from './transport-type.ts';

export type OrderStatus = 'requested' | 'accepted' | 'in-transit' | 'delivered' | 'cancelled';
export type StopStatus = 'pending' | 'arrived' | 'completed';
export type Coordinates = [number, number];
export interface ShipmentStop {id: string; label: string; address: string; status: StopStatus; coordinates?: Coordinates; courierPubkey?: string}
export interface Shipment {stops: ShipmentStop[]; trackingUrl?: string; eta?: number; location?: {coordinates: Coordinates; at: number; courierPubkey: string; stopId: string; /** Where the buyer lives, when their own address has no map point but the seller found it. */destination?: Coordinates}}
/** The most listings one order holds. */
export const MAX_ITEMS = 20;
export interface OrderItem {id: string; title: string; price: string; currency: string; quantity: number; eventId?: string; image?: string}
export interface DeliveryPlace {label: string; address: string; coordinates?: Coordinates}
export type Fulfillment = 'merchant-delivery' | 'pickup' | 'buyer-courier';
/** `passengers` is how many people ride: missing for a parcel, and when an older app made the booking. */
export interface DeliveryRequest {pickup: DeliveryPlace; destination: DeliveryPlace; collection?: {merchant: string; reference: string}; passengers?: number}
export const peopleLabel = (count: number) => count === 1 ? '1 person' : `${count} people`;
export interface PickupAuthorization {courierPubkey: string; reference: string}
export interface OrderPayment {
  mint: string; amount: string; unit: 'sat'; status: 'requested' | 'received';
  /** Messages whose payment the seller says never reached them, so the buyer pays again. */
  missing?: string[];
}
/** Payment messages whose sender took the money back. Each side speaks only for what it sent itself. */
export interface TookBack {buyer?: string[]; seller?: string[]}
export interface OrderEscrow {escrowTradeId?: string; escrowProvider?: string}
export interface OrderRequestOptions extends OrderEscrow {
  quantity?: number; note?: string; deliveryRequest?: DeliveryRequest; fulfillment?: Fulfillment; deliverTo?: DeliveryPlace;
  /** Further listings from the same seller, ordered together. */
  basket?: Array<{listing: OrderListing; quantity: number}>;
}
/** `deliverTo` is where the seller should bring the order; only the buyer and the seller ever see it here. */
export interface Order extends OrderEscrow {
  /** What the seller charges to bring it, from the listing. None means they agree on it. */
  deliveryCost?: DeliveryCost; deliverTo?: DeliveryPlace; recipientHandoff?: HandoffKey; payment?: OrderPayment; tookBack?: TookBack; deliveryRequest?: DeliveryRequest; fulfillment?: Fulfillment; pickupAuthorization?: PickupAuthorization; id: string; buyer: string; seller: string; items: OrderItem[]; note: string; status: OrderStatus; createdAt: number; updatedAt: number; shipment: Shipment; routeId: string;
}
export interface OrderView extends Order {
  previousPickupReceipts?: {reference: string; collectedAt: number; confirmedAt: number}[];
  pickupReceiptRole?: PickupRole; pickupReceipt?: PickupView; handoffs: HandoffAction[];
  sourceOrderId?: string; deliveryOrderId?: string;
  /** Another of this person's devices has taken part in this order. */
  otherDevice?: true;
  /** Who cancelled the order or turned it down. */
  cancelledBy?: string;
  /** The seller said no before accepting it. */
  declined?: true;
  /** It was on its way when it was cancelled. */
  left?: true;
  /** Somebody else than the buyer said that it has arrived. */
  reported?: true;
  archived: boolean; role: 'buyer' | 'seller' | 'courier' | null; sync: 'queued' | 'sent'; locationFresh: boolean;
}
export interface OrderListing {deliveryCost?: DeliveryCost; id: string; category?: string; tags?: readonly string[]; eventId?: string; imageUrl?: string; author: string; title: string; price: string | number; currency: string; side?: string; status?: string; expiration?: number; escrow?: {trade: string}; externalOrder?: unknown}
type CheckoutListing = Pick<OrderListing, 'side' | 'escrow' | 'externalOrder' | 'category' | 'tags' | 'expiration' | 'status'>;
export function goodsCheckout(listing: CheckoutListing) {
  const category = listing.category?.trim().toLowerCase();
  return listing.side === 'offer' && !listing.externalOrder && !isTransportService(listing)
    && (listing.escrow?.trade === 'goods' || !['service', 'services', 'work', 'digital'].includes(category ?? ''));
}
/** Goods, services and trips alike: the seller offers to have the money locked first. */
export function offersOrderEscrow(listing: CheckoutListing) {
  return listing.escrow?.trade === 'goods' && listing.side === 'offer' && !listing.externalOrder && listing.status !== 'sold' && (!listing.expiration || listing.expiration > Date.now() / 1000);
}
export type OrderPatch = {payment: OrderPayment} | {tookBack: string[]} | {pickupAuthorization: PickupAuthorization | null} | {status: OrderStatus} | {shipment: Shipment} | {stopId: string; status: StopStatus} | {location: {coordinates: Coordinates; stopId: string} | null};
