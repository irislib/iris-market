import {MAX_ITEMS, type OrderListing} from './order-types.ts';

/** A listing as kept in the basket: enough to show it and to request it later, even offline. */
export interface BasketItem {listing: OrderListing; quantity: number; addedAt: number}
export interface BasketGroup {seller: string; items: BasketItem[]}
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

const key = (owner: string) => `market-basket-v1/${owner || 'guest'}`;
export const keep = ({id, eventId, author, title, price, currency, side, status, expiration, imageUrl, category, tags, escrow, deliveryCost}: OrderListing): OrderListing =>
  ({id, eventId, author, title, price, currency, side, status, expiration, imageUrl, category, tags, escrow, deliveryCost});

/** Its seller closed it, or its time ran out. */
export const unavailable = (listing: OrderListing) => listing.status === 'sold' || !!listing.expiration && listing.expiration <= Date.now() / 1000;

/** What the seller asks for, to notice when that changes under somebody who is about to order. */
export const asks = (listing: OrderListing) => [listing.price, listing.currency, listing.deliveryCost?.price, listing.deliveryCost?.currency].map(value => value ?? '').join(' ');

/**
 * A local, per-profile basket grouped by seller: each group becomes one order request.
 * Nothing here is published; the basket lives only in this browser.
 */
export function createBasket(storage: Storage | undefined = globalThis.localStorage, owner = () => '') {
  const read = (profile = owner()): BasketItem[] => {
    try { const value = JSON.parse(storage?.getItem(key(profile)) ?? '[]'); return Array.isArray(value) ? value.filter(item => item?.listing?.id && item.listing.author && Number.isInteger(item.quantity) && item.quantity >= 1) : []; }
    catch { return []; }
  };
  const write = (items: BasketItem[], profile = owner()) => { try { if (items.length) storage?.setItem(key(profile), JSON.stringify(items)); else storage?.removeItem(key(profile)); } catch { /* A full or blocked store leaves the basket as it was. */ } };
  return {
    items: read,
    count: () => read().reduce((sum, item) => sum + item.quantity, 0),
    groups(): BasketGroup[] {
      const groups = new Map<string, BasketItem[]>();
      for (const item of read()) {
        const group = groups.get(item.listing.author);
        if (group) group.push(item); else groups.set(item.listing.author, [item]);
      }
      return [...groups].map(([seller, items]) => ({seller, items}));
    },
    /** Adds a listing, or one more of it; returns false when that seller's group is full. */
    add(listing: OrderListing, quantity = 1) {
      const items = read(), existing = items.find(item => item.listing.id === listing.id);
      if (existing) existing.quantity = Math.min(999, existing.quantity + quantity);
      else {
        if (items.filter(item => item.listing.author === listing.author).length >= MAX_ITEMS) return false;
        items.push({listing: keep(listing), quantity, addedAt: Date.now()});
      }
      write(items); return true;
    },
    setQuantity(id: string, quantity: number) { write(read().flatMap(item => item.listing.id !== id ? [item] : quantity >= 1 ? [{...item, quantity: Math.min(999, Math.floor(quantity))}] : [])); },
    remove(id: string) { write(read().filter(item => item.listing.id !== id)); },
    consume(ordered: {id: string; quantity: number}[], profile: string) {
      const quantities = new Map(ordered.map(item => [item.id, item.quantity]));
      const remaining = read(profile).filter(item => {
        item.quantity -= quantities.get(item.listing.id) ?? 0;
        return item.quantity > 0;
      });
      write(remaining, profile);
    },
  };
}
export type Basket = ReturnType<typeof createBasket>;
