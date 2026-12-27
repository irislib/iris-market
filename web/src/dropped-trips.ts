import type {DeliveryRequest, OrderView} from './orders.ts'

const DAY = 86400
/** Whoever turned down or cancelled the last trip they were booked for, within a day, and the last cancelled trip while nobody else has been booked for it. The apps follow the same rule. */
export function droppedTrips(orders: readonly OrderView[], owner: string | undefined, now = Date.now() / 1000): {people: string[]; trip?: DeliveryRequest; note?: string} {
  const seen = new Set<string>(), people: string[] = []
  let trip: DeliveryRequest | undefined, note: string | undefined
  for (const order of [...orders].sort((a, b) => b.createdAt - a.createdAt)) {
    if (!order.deliveryRequest || !owner || order.buyer !== owner) continue
    const over = order.status === 'cancelled' && !!order.cancelledBy && order.updatedAt + DAY > now, dropped = over && order.cancelledBy !== owner
    // A courier for an order is booked again on that order.
    if (over && !seen.size && !order.sourceOrderId) {
      trip = order.deliveryRequest
      // The form adds the choice of a parcel to the note by itself.
      note = order.note?.replace(/^A parcel(?:\. |$)/, '')
    }
    // Only the last trip with somebody counts.
    if (dropped && !seen.has(order.seller)) people.push(order.seller)
    seen.add(order.seller)
  }
  return {people, trip, ...(note ? {note} : {})}
}
