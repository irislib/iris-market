<script lang="ts">
  import {deliveryOrganizer, peopleLabel} from '../orders.ts'
  import {orderContext} from '../message-context.ts'
  import {translateListingTitle} from '../translation-content.ts'
  import {orderReviewParticipants} from '../courier-ui.ts'
  import {stopDirections, transportProgress} from '../transport-job.ts'
  import {renderCashuContent, cashuTokens} from '../cashu-content.ts'
  import {isTestMint, mintUnitLabel} from '../wallet/mints.ts'
  import {testPriced} from '../wallet/usual-mint.ts'
  import {orderArrival} from '../order-arrival.ts'
  import {archiveQuestion, moneyWaits, openOrFree} from '../order-next-step.ts'
  import {DELIVER_TO} from '../live-delivery.ts'
  import {insert} from './actions.ts'
  import {createStaticImage} from '../media.ts'
  import {dateTime, orderStatusLabel, terminal, trackingLink} from './format.ts'
  import Person from './Person.svelte'
  import Handoff from './Handoff.svelte'
  import PickupReceipt from './PickupReceipt.svelte'
  import {codeHint} from '../order-handoff.ts'
  import {orderPrice} from './summary.ts'
  import {orderLines} from '../delivery-cost.ts'
  import {nameFor} from '../people.ts'
  import type {MoneyFound} from '../wallet/gone.ts'
  import type {OrdersState} from './state.svelte.ts'
  import type {OrderView} from '../orders.ts'

  let {orders: s}: {orders: OrdersState} = $props()
  const {account, escrow, courier} = s
  /** A short code both the courier and the merchant can read aloud at collection. */
  const finish = (order: OrderView) => s.update(order, {status: 'delivered'}, order.fulfillment === 'pickup' ? 'Order collected' : !order.deliveryRequest ? 'Order delivered' : s.rides(order) ? 'Trip finished' : 'Parcel delivered')
  const pickupCode = (reference: string) => reference.replace(/[^0-9a-z]/gi, '').slice(0, 8).toUpperCase()
  const {onPay, onReceiveToken, onCollect, onTakeBack, onBringBack} = s.options
  const numberFormat = new Intl.NumberFormat()

  const copy = <T,>(value: T): T => { try { return structuredClone(value) } catch { return value } }
  interface Action {label: string; run: () => void; primary?: boolean; other?: boolean}

  /** The paid order someone is about to cancel. */
  let cancelling = $state('')
  /** The sale whose listing the seller is about to take down. */
  let closing = $state('')
  let finishing = $state('')
  /** Asking before an order is put away while money is still owed. */
  let archiving = $state('')
  /** The order whose payment someone is about to confirm by hand, and the one whose money could not be collected. */
  let confirming = $state(''), uncollected = $state('')
  const confirmMoney = (order: OrderView, amount: string) => s.update(order, {payment: {...order.payment!, amount, status: 'received'}}, 'Payment confirmed')
  /** Everything the page shows, re-read from account data on each render. */
  const d = $derived.by(() => {
    void s.renders
    const source = s.current()
    if (!source) return null
    // A fresh copy each render, so in-place account updates still reach the page.
    const order = copy(source)
    const owner = s.owner(), role = s.role(order), done = terminal(order), stops = order.shipment?.stops || []
    // Where the buyer or their courier comes to: an address, not a stop on anyone's route.
    const place = ['pickup', 'buyer-courier'].includes(order.fulfillment ?? '') && stops.length === 1 && !stops[0].courierPubkey && !order.shipment.trackingUrl ? stops[0] : undefined
    const stop = place ? undefined : s.ownStop(order)
    const actions: Action[] = [], rides = s.rides(order)
    const next = s.nextStep(order), goodsOut = !!next?.apart && !next.key.endsWith('-place'), pays = ['pay', 'pay-again', 'pay-more', 'pay-no-place'].includes(next?.key ?? '')
    // Nothing is handed over before a protected payment is locked, and releasing it says the order arrived.
    // Money sent directly can still be taken back, so it is collected first.
    const held = next?.key === 'collect-payment' && order.status === 'accepted' || !!order.escrowTradeId && (!escrow?.locked?.(order) || !!escrow.checking?.(order) || !!escrow.stopped?.(order))
    const paying = !order.escrowTradeId && order.payment?.status === 'requested', {money, message} = s.money(order)
    /** The money this person can collect, or take back, now. */
    const token = cashuTokens(message?.text ?? '')[0]
    const inMoney = (amount: string | number) => numberFormat.format(BigInt(amount)) + ' ' + mintUnitLabel(order.payment!.mint, amount)
    const due = order.payment ? inMoney(s.amount(order)) : ''
    /** What was paid, when fees took a part of what came back. */
    const before = ['returned', 'back', 'returning'].includes(money ?? '') && order.status === 'cancelled' && BigInt(s.amount(order)) < BigInt(order.payment!.amount) ? inMoney(order.payment!.amount) : ''
    const agreedSats = s.agreedSats(order), agreed = agreedSats ? inMoney(agreedSats) : ''
    const wholeSats = s.wholeSats(order), whole = wholeSats ? inMoney(wholeSats) : ''
    /** What is asked for now, when the money was sent before the seller changed that. */
    const asks = money === 'sent' && order.status !== 'cancelled' && BigInt(s.amount(order)) !== BigInt(order.payment!.amount) ? inMoney(order.payment!.amount) : ''
    /** What the asked sats are in the money the order names, when that is another one. */
    const worth = orderLines(order).some(line => !/^(test)?sats?$/i.test(line.currency)) ? ` (${orderPrice(order, value => s.price(value))})` : ''
    /** What the seller asks for with one press. */
    const price = s.asking(order), asking = price ? numberFormat.format(price) + (testPriced(order) ? ' test sat' : ' sat') + (price === 1 ? '' : 's') + worth : ''
    const job = s.courierJob(order)
    // The protected payment shows its own next step until the order is on its way.
    // A protected payment shows its own step; collecting and delivering are this page's.
    const step = order.escrowTradeId && !next?.apart && (next?.protected || held && order.status !== 'in-transit') ? undefined : next
    /** The courier or driver on their own job, on the route the customer asked for. */
    const driving = !!order.deliveryRequest && role === 'seller' && ['accepted', 'in-transit'].includes(order.status) && stops.length === 2 && stops[0].id === 'pickup' && stops[1].id === 'destination'
    const add = (label: string, run: () => void, primary = false) => actions.push({label, run, primary})
    /** Not part of what happens next: shown at the end of the page. */
    const also = (label: string, run: () => void, _primary?: boolean) => actions.push({label, run, other: true})
    if (!held && deliveryOrganizer(order) === owner && order.status === 'accepted' && !order.deliveryRequest && !order.deliveryOrderId && !order.pickupAuthorization && !order.shipment.trackingUrl && (role === 'seller' || stops.length) && !stops.some(stop => stop.courierPubkey) && courier) add('Book a courier', () => { s.changeView('delivery'); s.render() }, order.fulfillment === 'buyer-courier' || ['rebook-courier', 'courier-left'].includes(next?.key ?? ''))
    for (const [id, label] of [[order.deliveryOrderId, 'View delivery'], [order.sourceOrderId, 'View product order']]) { const related = id && s.orders().find(value => value.id === id); if (related) also(label, () => s.showDetail(related)) }
    const owes = s.courierMoney(order), goesOn = s.cutOff(order) ? {finish: true} : {}
    if (paying && role === 'buyer' && onPay && order.status !== 'cancelled' && (!money || money === 'back' || money === 'again') && !s.sending(order)) add(s.cutOff(order) ? 'Finish paying' : 'Pay ' + due, () => { void onPay(source, {round: s.takenBack(order), warning: s.askedTooMuch, ...goesOn}) }, !agreed)
    // Money sent straight to somebody stays the sender's until it is collected.
    const move = (task: () => Promise<unknown>, done: string) => () => { void s.perform(async () => { await task(); s.announce(done) }) }
    // Whoever has paid the courier has nothing left to do for it.
    if (owes && owes.money !== 'sent' && owes.money !== 'paid') {
      const back = cashuTokens(s.money(owes.job).message?.text ?? '')[0], label = {asked: 'Pay the courier', owed: 'Get your money from the courier', 'take-back': 'Take back what you paid the courier', 'sent-back': 'Collect the courier’s refund', twice: 'Take one payment back'}[owes.money]
      if (back && onTakeBack && owes.money === 'take-back') add(label, move(() => s.takeBack(back, owes.job), 'The money is back in your wallet'), order.status === 'cancelled')
      else if (back && onCollect && owes.money === 'sent-back') add(label, move(() => onCollect(back, owes.job), 'The money is in your wallet'))
      // Nothing but the payment is left to do on that delivery's own page.
      else if (onPay && s.nextStep(owes.job)?.key === 'pay') add(label, () => { void onPay(owes.job, {round: s.takenBack(owes.job), warning: s.askedTooMuch}) }, true)
      else add(label, () => s.showDetail(owes.job), owes.money === 'asked')
    }
    if (token && onTakeBack && next?.key === 'cancelled-take-back') add('Take back ' + due, move(() => s.takeBack(token, source), 'The money is back in your wallet'), true)
    const twice = s.twice(order)
    // Nobody has to take money back that is on its way, unless it went out twice: then the step asks for it.
    if (token && onTakeBack && next?.key === 'wait-collect') (twice.mine ? add : also)('Take back ' + due, move(() => s.takeBack(token, source), twice.mine ? 'One payment is back in your wallet' : 'The money is back in your wallet'))
    if (token && onCollect && next?.key === 'cancelled-collect') add('Collect ' + due, move(() => s.collect(token, source), 'The money is in your wallet'), true)
    const extra = twice.mine && next?.key !== 'wait-collect' ? twice.open[0] : undefined, spare = cashuTokens(extra?.text ?? '')[0]
    if (extra && spare && onTakeBack) add('Take back ' + inMoney(s.worthOf(order, extra.text, role === 'seller')), move(() => s.takeBack(spare, source), 'One payment is back in your wallet'))
    const unsent = s.unsent(order)
    if (unsent.length && onBringBack) {
      // Older versions did not keep the amount.
      const all = unsent.every(entry => entry.amount) ? unsent.reduce((sum, entry) => sum + BigInt(entry.amount!), 0n) : undefined
      add(order.payment && all ? 'Take back ' + inMoney(String(all)) : 'Take your money back', () => { void s.perform(async () => { s.announce(await onBringBack(order.id)) }) }, next?.key === 'cancelled-unsent')
    }
    if (onPay && next?.key.startsWith('cancelled-return') && !s.sending(order)) add(s.cutOff(order) ? 'Finish sending it back' : 'Send back ' + due, () => { void onPay(source, {returning: true, round: s.takenBack(order), ...goesOn}) }, true)
    if (!order.escrowTradeId && role === 'seller' && !['requested', 'cancelled'].includes(order.status) && !order.payment) {
      const now = ['ask-payment', 'ask-late-payment', 'job-ask-price'].includes(step?.key)
      if (now && asking) add('Ask for ' + asking, () => s.ask(order, price!), true)
      // Something free is paid for only when the two of them think again.
      const request = openOrFree(order) === 'free' ? also : add
      const later = step?.key === 'pickup-place-ask' || step?.key === 'hand-to-courier-unpaid'
      if (later && asking) add('Ask for ' + asking, () => s.ask(order, price!))
      request((now || later) && asking ? 'Ask for another amount' : 'Request payment', () => { s.changeView('payment'); s.render() }, now && !asking)
    }
    // Paid in cash or elsewhere: puts the finished job away.
    if (step?.key === 'ask-late-payment') add('Already paid', () => { void s.perform(async () => { await account.messaging.archiveOrder(order.id, true); s.announce('Moved to Archived'); s.showHistory() }) })
    const collects = !!token && !!onCollect && role === 'seller' && paying && order.status !== 'cancelled'
    if (collects) add('Collect ' + due, () => { void s.perform(async () => {
      uncollected = token!
      // What arrived counts, also when another amount was asked for meanwhile: that much goes back if the order is cancelled.
      const amount = await s.collect(token!, source)
      uncollected = ''
      await account.messaging.updateOrder(order.id, {payment: {...order.payment!, amount, status: 'received'}})
      s.announce('Payment received')
    }) }, true)
    // Money that did not come is not confirmed by mistake. The buyer can pay again once the seller asks for it.
    const lost = next?.key === 'payment-gone' || next?.key === 'payment-other-order'
    if (lost) add('Ask to pay again', () => { void s.perform(async () => { await s.request(order, order.payment!.amount, order.payment!.mint); s.announce('Payment requested') }) }, true)
    // Confirming never takes the place of collecting: money that still waits can be taken back.
    if (paying && role === 'seller' && !collects && order.status !== 'cancelled') (lost ? also : add)('Confirm payment received', () => { if (money === 'taken') confirmMoney(order, s.amount(order)); else confirming = order.id }, next?.key === 'confirm-money')
    // A mistyped amount can be put right until the money arrives.
    if (paying && role === 'seller' && !collects && order.status !== 'cancelled' && next?.key !== 'confirm-money') also('Change the amount', () => { s.changeView('payment'); s.render() })
    if (paying && collects && uncollected === token && !s.busy) also('I already have this money', () => { confirming = order.id })
    if (!order.escrowTradeId && order.status === 'requested' && role === 'seller') {
      if (asking) add('Accept and ask for ' + asking, () => s.ask(order, price!), true)
      add(asking ? 'Accept only' : 'Accept order', () => s.update(order, {status: 'accepted'}, 'Order accepted'), !asking)
    }
    const wantsAddress = role === 'seller' && !stops.length && ['pickup', 'buyer-courier'].includes(order.fulfillment ?? '') && ['accepted', 'in-transit'].includes(order.status)
    // Asked for once it is the next thing to do; until then it is only possible.
    const addAddress = () => { s.changeView('pickup-place'); s.render() }
    if (wantsAddress) { if (['pickup-ready', 'pickup-place', 'pickup-place-ask', 'add-pickup-address', 'goes-on-seller'].includes(next?.key ?? '')) add('Add pickup address', addAddress, true); else also('Add pickup address', addAddress) }
    if (!held && order.status === 'accepted' && role === 'seller' && order.fulfillment !== 'pickup') {
      const send = () => s.update(order, {status: 'in-transit'}, 'Delivery started')
      if (!driving) { if (lost || ['add-pickup-address', 'wait-courier-booking', 'wait-courier-accept', 'confirm-handover'].includes(step?.key)) also('Mark on the way', send); else add('Mark on the way', send, !next || ['send', 'send-agreed'].includes(next.key)) }
      else if (order.pickupReceiptRole !== 'collector') add(rides ? 'Start the trip' : 'I’ve picked it up', () => s.update(order, {status: 'in-transit'}, rides ? 'Trip started' : 'Parcel collected'), next?.key !== 'job-ask-price')
    }
    // Whoever collects says so once: the button for that comes first, and this one after it.
    const collecting = order.fulfillment === 'pickup' && role === 'buyer' && !pays && order.pickupReceiptRole === 'collector' && !order.pickupReceipt && !order.escrowTradeId
    // Confirming the handover finishes an order that is collected.
    const confirmsHandover = order.fulfillment === 'pickup' && order.pickupReceiptRole === 'merchant' && order.pickupReceipt?.state === 'awaiting-confirmation'
    const hasIt = role === 'buyer' && order.fulfillment === 'pickup' && !!order.pickupReceipt
    // Releasing the money says that it arrived, unless somebody else decided about the money.
    const releases = !!order.escrowTradeId && role === 'buyer' && next?.key !== 'goes-on-buyer'
    if (!held && !collecting && !confirmsHandover && !releases && ['accepted', 'in-transit'].includes(order.status) && ['seller', 'buyer'].includes(role) && !(driving && order.status === 'accepted')) {
      const pickup = order.fulfillment === 'pickup'
      // A trip is finished; only a parcel is delivered. "Arrived" could be the courier at the door.
      const label = pickup ? 'Mark picked up' : order.deliveryRequest ? rides ? 'Finish the trip' : 'Mark delivered' : role === 'buyer' ? 'Mark received' : 'Mark delivered'
      const ends = s.finishQuestion(order)
      // Before anything has moved this is only a way out, such as when the other person never updates the order.
      // Whoever collects pays first.
      if (ends) { if (finishing !== order.id) also(label, () => { finishing = order.id }) }
      else if (order.status === 'in-transit' || pickup && !(role === 'buyer' && pays) && !hasIt && !lost) add(label, () => finish(order), !pickup && !pays && (role === 'buyer' || driving))
      else also(label, () => finish(order))
    }
    // Whoever was left standing need not wait until their money is back.
    const leftStanding = !!order.cancelledBy && order.cancelledBy !== s.owner() && ['cancelled-owed', 'cancelled-collect', 'cancelled-take-back', 'cancelled-unsent', 'cancelled-elsewhere', 'cancelled-back-elsewhere', 'cancelled-unclear'].includes(next?.key ?? '')
    // A courier for an order is booked again on that order.
    if (role === 'buyer' && order.deliveryRequest && !order.sourceOrderId && s.options.onFindOther && (['refunded-other-job', 'cancelled-other', 'cancelled-other-out', 'declined'].includes(next?.key ?? '') || leftStanding)) add('Find someone else', () => s.options.onFindOther!(rides ? 'ride' : 'courier'), !goodsOut && !leftStanding)
    // Their own reason may be gone soon, such as a provider who never answered. After a good trip people want another one.
    else if (role === 'buyer' && order.deliveryRequest && !order.sourceOrderId && s.options.onFindOther && ['cancelled', 'refunded-buyer'].includes(next?.key ?? '')) add('Book again', () => s.options.onFindOther!(rides ? 'ride' : 'courier'), false)
    else if (role === 'buyer' && order.deliveryRequest && !order.sourceOrderId && s.options.onFindOther && next?.key.startsWith('done-')) add('Book again', () => s.bookAgain(source, rides ? 'ride' : 'courier'), false)
    const carrying = goodsOut ? s.carrying(order) : undefined, former = carrying ?? (next?.key.startsWith('courier-left') || s.courierNote(order) === 'courier-dropped' ? s.formerCourier(order) : undefined)
    if (former) add('Message courier', () => { s.dialog.hide(); void account.openChat(former.seller, {context: orderContext(former.id)}) }, !!carrying)
    if (['buyer', 'seller'].includes(role)) (goodsOut || lost || ['cancelled-owed', 'cancelled-unclear', 'cancelled-gone', 'cancelled-job', 'cancelled-other-job'].includes(next?.key ?? '') || ['wait-confirm', 'pay-again', 'cancelled-back-elsewhere', 'declined', 'pay-more', 'done-check', 'done-check-unpaid', 'done-check-pickup', 'done-check-pickup-unpaid', 'job-wait-price', 'pay-no-place', 'protected-pay-no-place', 'wait-pickup-place', 'wait-request-no-place', 'goes-on-buyer'].includes(next?.key ?? '') && role === 'buyer' ? add : also)(order.deliveryRequest ? 'Message ' + nameFor(role === 'buyer' ? order.seller : order.buyer) : role === 'buyer' ? 'Message seller' : 'Message buyer', () => { s.dialog.hide(); void account.openChat(role === 'buyer' ? order.seller : order.buyer, {context: orderContext(order.id)}) }, next?.key === 'pay-more' || goodsOut && !carrying && !/^cancelled-(?:take-back|collect|return)/.test(next!.key))
    // Whoever said they have the goods sorts out the rest with the seller.
    if (!done && !hasIt && cancelling !== order.id && ['buyer', 'seller'].includes(role) && !escrow?.locked?.(order) && !escrow?.elsewhere?.(order)) (order.status === 'requested' && role === 'seller' && !order.escrowTradeId ? add : also)(order.status === 'requested' && role === 'seller' ? 'Decline request' : order.status === 'in-transit' && role === 'seller' && order.deliveryRequest ? rides ? 'I can’t finish this trip' : 'I can’t deliver this' : 'Cancel order', () => { cancelling = order.id })
    const listed = role === 'seller' && !order.deliveryRequest && order.items?.length === 1 && ['accepted', 'in-transit', 'delivered'].includes(order.status) && s.options.onTakeDown && s.options.onSale?.(order.items[0].id) ? order.items[0].id : ''
    if (listed && !done && closing !== order.id) also('Take the listing down', () => { closing = order.id })
    const putAway = order.archived ? undefined : archiveQuestion(order, next?.key, nameFor(role === 'buyer' ? order.seller : order.buyer))
    const archivable = done && (!!order.archived || !!putAway || !extra && !moneyWaits(next?.key))
    const archive = () => { archiving = ''; void s.perform(async () => { await account.messaging.archiveOrder(order.id, !order.archived); s.announce(order.archived ? 'Order restored' : 'Order archived') }) }
    if (archivable && !(putAway && archiving === order.id)) also(order.archived ? 'Restore order' : 'Archive order', () => { if (putAway) archiving = order.id; else archive() })
    // A payment of another amount cannot be collected here, but the seller can look at it.
    const funds = role === 'seller' && onReceiveToken && order.status !== 'cancelled' ? s.moneyMessages(order).slice(-2) : []
    // Both people at the counter see the same short code, once somebody is coming for it.
    const code = order.status === 'accepted' && (role === 'seller' || role === 'buyer' && order.deliveryRequest?.collection?.merchant === owner) && !held && !['requested', 'cancelled'].includes(job?.status ?? '') ? pickupCode(order.deliveryRequest?.collection?.reference ?? order.pickupAuthorization?.reference ?? '') : ''
    return {
      order, source, owner, role, done, nextKey: next?.key, due, agreed, whole, asks, before, listed, paying, collects, archivable, archive, putAway, stops, place, funds, step, held, wantsAddress, driving, rides, paymentTitle: s.paymentTitle(order), question: s.cancelQuestion(order), ends: s.finishQuestion(order),
      // Whoever decides reads what is asked for before the button that accepts it.
      deciding: role === 'seller' && order.status === 'requested', route: s.route(order),
      // Without a price the courier asks for one first.
      unpriced: next?.key === 'job-ask-price',
      // Right after paying, nobody says by an impatient second tap that they have it.
      justPaid: next?.key === 'wait-collect',
      // The scan finishes the handover, so an unpaid order says so first.
      unpaid: order.pickupReceiptRole === 'merchant' && ['wait-payment', 'pickup-place', 'ask-payment', 'pickup-place-ask', 'payment-gone', 'payment-other-order'].includes(next?.key ?? ''),
      receipt: !held && !pays && !!order.pickupReceiptRole && ['accepted', 'in-transit'].includes(order.status),
      code,
      courier: job?.seller ?? order.pickupAuthorization?.courierPubkey,
      // Collecting comes before setting off, so it is the one button that stands out.
      actions: actions.filter(item => !item.other).map(item => collects ? {...item, primary: item.label.startsWith('Collect ')} : item).sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false)), others: actions.filter(item => item.other),
      // A drop-off code means something once the order is on its way to that person.
      handoffs: held ? [] : (order.handoffs ?? []).filter(item => item.kind === 'pickup' ? !(item.action === 'scan' && order.pickupReceiptRole === 'merchant') && !(order.deliveryRequest && order.status !== 'accepted') : order.status === 'in-transit'),
      // The next step says so while the courier is on the way to the shop, and not while it is about their money.
      codeHint: held ? '' : codeHint(order, owner) || (code && role === 'buyer' && next?.key !== 'job-wait-collect-here' ? 'Check that they show the same pickup code when they collect it.' : ''),
      next: stop && !driving ? {stop, progress: transportProgress(order), directions: stopDirections(stop)} : null,
      arrival: orderArrival(order),
      routed: order.status !== 'requested' || !!order.shipment?.stops?.length,
      // Someone delivering their own goods shares the way to the buyer's address without a route.
      leg: !['accepted', 'in-transit'].includes(order.status) ? undefined : stop ?? (s.deliversSelf(order) ? {id: DELIVER_TO} : undefined),
      tracking: trackingLink(order.shipment?.trackingUrl),
      reviewPeople: orderReviewParticipants(order, owner),
      version: s.renderVersion,
    }
  })
  // The countdown advances between renders; a missing estimate keeps the last one.
  const headline = $derived.by(() => {
    void s.clock
    const order = s.current()
    return (order && orderArrival(order))?.headline ?? d?.arrival?.headline
  })

  const live = $derived.by(() => { void s.clock; return d ? s.live(d.order) : null })
  /** The map comes first while someone is on the way, also while the next position is awaited. Whoever decides on a trip has the answer first. */
  const mapFirst = $derived(!!live && !d?.deciding && (!!live.map.location || ['requested', 'in-transit'].includes(d?.order.status ?? '')))

  function translation(anchor: HTMLElement, item: {title: string; description?: string}) {
    return insert(anchor, () => translateListingTitle(item, anchor.parentElement!.querySelector(':scope > h3') as HTMLElement))
  }
  /** The protected payment keeps its own state, so it is placed once per order and not on every render. */
  function payment(host: HTMLElement, id: string) {
    const remove = escrow?.attach(host, id)
    return {destroy() { remove?.() }}
  }
  function shipmentMap(anchor: HTMLElement, initialOrder: any) {
    let mounted: HTMLElement | null = null
    function sync(order: any) {
      const next = s.shipmentMap(order)
      if (next === mounted) return
      mounted?.remove()
      if (next) anchor.before(next)
      mounted = next
    }
    sync(initialOrder)
    return {
      update(nextOrder: any) { sync(nextOrder) },
      destroy() { mounted?.remove(); mounted = null },
    }
  }
  function funds(credit: HTMLElement, initial: {message: {text: string; money?: MoneyFound}; again: boolean; arrived: boolean; version: number; orderId: string}) {
    let lastKey = '', ticket = 0
    function paint({message, again, arrived, orderId}: typeof initial) {
      const key = `${orderId}\0${message.text}\0${String(message.money ?? '')}\0${arrived}`
      if (key === lastKey) return
      lastKey = key
      const current = ++ticket
      void renderCashuContent(message.text, {found: message.money, again, arrived, isActive: () => current === ticket && s.view === 'detail' && s.selected === orderId, onToken: token => onReceiveToken(token, orderId)})
        .then(content => { if (current === ticket && s.view === 'detail' && s.selected === orderId) credit.replaceChildren(content) })
    }
    paint(initial)
    return {
      update(next: typeof initial) { paint(next) },
      destroy() { ticket++ },
    }
  }
</script>

{#if d}
  {@const order = d.order}
  <div class="order-detail-heading">
    <span class="order-status order-status-{order.status}">{orderStatusLabel(order, d.nextKey)}</span>
    <span class="small muted">{dateTime(order.createdAt)}</span>
  </div>
  {#if d.next}
    {@const stop = d.next.stop}
    <section class="transport-next-stop" aria-label="Next stop">
      <span class="small muted">{stop.status === 'arrived' ? 'At this stop' : 'Next stop'}</span>
      <h3>{stop.label || 'Stop'}</h3>
      {#if stop.address}<p>{stop.address}</p>{/if}
      <p class="small muted">{d.next.progress.completed} of {d.next.progress.total} stops completed</p>
      <div class="order-actions">
        {#if d.next.directions}<a class="button secondary" href={d.next.directions} target="_blank" rel="noopener noreferrer">Directions</a>{/if}
        {@render action(stop.status === 'arrived' ? 'Complete stop' : 'Mark arrived', () => s.update(order, {stopId: stop.id, status: stop.status === 'arrived' ? 'completed' : 'arrived'}, stop.status === 'arrived' ? 'Stop completed' : 'Arrival saved'), true)}
      </div>
    </section>
  {/if}
  {#each order.items || [] as item, index ((item.id ?? '') + ':' + index)}
    <div class="order-item">
      {#if item.image ?? s.imageFor(item)}<div class="order-item-photo"><span hidden use:insert={() => createStaticImage((item.image ?? s.imageFor(item))!, {width: 240, height: 240, square: true, alt: item.title, fallback: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'})}></span></div>{/if}
      <h3>{item.title}</h3>
      <span class="order-item-price">{s.shownPrice(order, item)}{item.quantity > 1 ? ' each' : ''}</span>
      {#if item.quantity > 1}<p class="small muted">Quantity {item.quantity}</p>{/if}
      {#if order.deliveryRequest?.passengers}<p class="order-item-people">{peopleLabel(order.deliveryRequest.passengers)}</p>{/if}
      <span hidden use:translation={item}></span>
    </div>
  {/each}
  {#if order.deliveryCost}<p class="order-basket-row"><span>Delivery</span><span>{Number(order.deliveryCost.price) > 0 ? s.price(order.deliveryCost) : 'Free'}</span></p>{/if}
  {#if (order.items?.length ?? 0) > 1 || (order.items?.[0]?.quantity ?? 1) > 1 || Number(order.deliveryCost?.price) > 0}<p class="order-basket-row order-basket-total"><span>Total</span><span>{orderPrice(order, value => s.price(value))}</span></p>{/if}
  {#if mapFirst}
    <section class="order-live" aria-label={order.status === 'requested' ? 'Requested trip' : 'Live delivery'}>
      {#if live.title}<h3>{live.title}</h3><p class="small muted">{[live.detail && `${live.detail} · Estimated from the distance`, d.arrival && !d.arrival.late && `Planned for ${dateTime(d.arrival.at)}`].filter(Boolean).join(' · ')}</p>{/if}
      <span hidden use:shipmentMap={order}></span>
    </section>
  {/if}
  {#if d.deciding && d.route}<p class="order-note"><strong>{[live?.title, d.route].filter(Boolean).join(' · ')}</strong></p>{/if}
  {#if d.deciding && order.note}<p class="order-note">{order.note}</p>{/if}
  {#if d.step}
    <section class="order-next" class:yours={d.step.yours} aria-label="What happens next">
      <h3>{d.step.title}</h3><p class="small muted">{d.step.detail}</p>
      {@render leg()}
      {#if d.receipt && !d.unpriced && !d.unpaid && !d.justPaid}{#key order.id}<PickupReceipt orders={s} {order} part="action" />{/key}{/if}
      {@render actions(d.actions)}
      {#if d.receipt && (d.unpriced || d.unpaid || d.justPaid)}{#key order.id}<PickupReceipt orders={s} {order} part="action" later />{/key}{/if}
      {#if d.receipt && d.unpaid}<p class="small muted">Not paid yet. Scan only if you agreed on another way to pay, such as cash.</p>{/if}
      {@render handoffs()}
      {#if d.leg && (d.driving || d.leg.id === DELIVER_TO)}{@render location(d.leg)}{/if}
    </section>
  {/if}
  {#if order.escrowTradeId}{#key order.id}<section class="order-escrow" aria-label="Payment" use:payment={order.id}></section>{/key}{/if}
  {#if !d.step}
    {#if d.receipt}{#key order.id}<PickupReceipt orders={s} {order} part="action" />{/key}{/if}
    {@render leg()}{@render actions(d.actions)}{@render handoffs()}
  {/if}
  {#if confirming === order.id && d.paying && d.role === 'seller'}
    {@const from = order.deliveryRequest ? 'the customer' : 'the buyer'}
    <section class="order-next yours" role="alert">
      <h3>{d.collects ? 'Is this money already in your wallet?' : 'Do you have the money?'}</h3>
      <p class="small muted">{d.collects ? `It could not be collected here. Check your wallet first: until you collect it, ${from} can take it back.` : `Confirm only when it is in your hand or in your wallet. The order then counts as paid, and that can’t be undone.`}</p>
      <div class="order-actions">
        {@render action('Not yet', () => { confirming = '' }, true)}
        {@render action('Yes, I have it', () => { confirming = ''; confirmMoney(order, s.amount(order)) })}
      </div>
    </section>
  {/if}
  {#if d.codeHint}<p class="small muted">{d.codeHint}</p>{/if}
  {#if d.reviewPeople.length}
    <section class="order-reviews">
      <h3>Reviews</h3>
      {#each d.reviewPeople as participant (participant.pubkey)}
        <div class="order-review-person">
          <Person orders={s} pubkey={participant.pubkey} label={participant.label} />
          {@render action('Review', () => { s.dialog.hide(); s.onReview(participant.pubkey) })}
        </div>
      {/each}
    </section>
  {/if}
  {#if !order.escrowTradeId && order.payment}
    <section class="order-payment">
      <h3>{d.paymentTitle}</h3>
      <strong>{d.due}</strong>
      {#if d.agreed}<p>The order comes to {d.agreed}.</p>{/if}
      {#if d.asks}<p>{d.role === 'seller' ? `You now ask for ${d.asks}. ${nameFor(order.buyer)} had already sent this.` : `${nameFor(order.seller)} now asks for ${d.asks}. You had already sent this.`}</p>
      {:else if d.whole}<p>The order comes to {d.whole}. {d.role === 'seller' ? 'You asked for less, so they won’t owe you the rest.' : 'You are asked for less, and won’t owe the rest.'}</p>{/if}
      {#if d.before}<p>{d.role === 'buyer' ? 'You' : 'They'} paid {d.before}. Payment fees took the rest.</p>{/if}
      <p class="small muted">{new URL(order.payment.mint).hostname + (isTestMint(order.payment.mint) ? ' · Test money · no bitcoin value' : '')}</p>
    </section>
  {/if}
  {#if d.funds.length}<details class="order-funds-details"><summary>Payment details</summary>{#each d.funds as message (message.id ?? message.text)}<div class="order-funds" use:funds={{message, again: s.again(message), arrived: order.payment?.status === 'received', version: d.version, orderId: order.id}}></div>{/each}</details>{/if}
  {#if d.arrival && !live?.title}
    <section class="order-arrival" aria-label="Estimated arrival">
      <span class="small muted">Estimated arrival</span>
      <strong class="order-arrival-countdown">{headline}</strong>
      <time class="small muted" datetime={new Date(d.arrival.at * 1000).toISOString()}>{dateTime(d.arrival.at)}</time>
    </section>
  {/if}
  {#if !mapFirst}<span hidden use:shipmentMap={order}></span>{/if}
  <div class="order-participants">
    <Person orders={s} pubkey={order.buyer} label={order.deliveryRequest ? 'Customer' : 'Buyer'} />
    <Person orders={s} pubkey={order.seller} label={!order.deliveryRequest ? 'Seller' : d.rides ? 'Driver' : 'Courier'} />
    {#if d.courier}<Person orders={s} pubkey={d.courier} label="Courier" />{/if}
  </div>
  {#if order.fulfillment && !d.courier}<p class="order-fulfillment">{order.fulfillment === 'pickup' ? (d.role === 'buyer' ? 'You pick it up' : 'Buyer picks up') : d.role === (order.fulfillment === 'merchant-delivery' ? 'seller' : 'buyer') ? 'You arrange delivery' : order.fulfillment === 'merchant-delivery' ? 'Seller arranges delivery' : 'Buyer arranges delivery'}</p>{/if}
  {#if d.place}
    {@const directions = d.role === 'buyer' && order.fulfillment === 'pickup' && !d.done ? stopDirections(d.place) : null}
    <section class="order-address"><h3>Pickup address</h3><p>{d.place.address || d.place.label}</p>
      {#if directions}<a class="button secondary" href={directions} target="_blank" rel="noopener noreferrer">Directions</a>{/if}
      {#if d.role === 'seller' && order.status === 'accepted'}<button type="button" class="text-button" disabled={s.busy} onclick={() => { s.changeView('pickup-place'); s.render() }}>Change address</button>{/if}
    </section>
  {/if}
  {#if order.deliverTo}
    {@const directions = d.role === 'seller' && !d.courier ? stopDirections(order.deliverTo) : null}
    <section class="order-address"><h3>Deliver to</h3><p>{order.deliverTo.address}</p>{#if directions && !d.done}<a class="button secondary" href={directions} target="_blank" rel="noopener noreferrer">Directions</a>{/if}</section>
  {/if}
  {#if order.note && !d.deciding}<p class="order-note">{order.note}</p>{/if}
  {#if order.deliveryRequest && !d.stops.length}
    <section class="order-request-route">
      <h3>Requested route</h3>
      <p>{'Pickup · ' + order.deliveryRequest.pickup.address}</p>
      <p>{'Destination · ' + order.deliveryRequest.destination.address}</p>
    </section>
  {/if}
  {#if order.sync === 'queued'}<p class="small muted order-sync">Update saved. Waiting to reach the other people in this order.</p>{/if}
  {#if d.routed && !d.place && (d.stops.length || d.tracking || !d.done && d.role === 'seller' && !d.wantsAddress && !d.courier)}
    <section class="order-shipment">
      <h3>Route</h3>
      {#if !d.stops.length && !d.tracking && !order.pickupAuthorization}
        <p class="small muted">{order.deliveryRequest && order.seller === d.owner ? 'Confirm the requested route to track each stop.' : order.deliverTo ? 'Sending it with a parcel service? Add the tracking link.' : 'Delivery or collection details are not set yet.'}</p>
      {:else if d.stops.length}
        <ol class="order-timeline">
          {#each d.stops as stop, index (stop.id)}
            <li class="order-stop order-stop-{stop.status}">
              <span class="order-stop-marker" aria-hidden="true">{stop.status === 'completed' ? '✓' : String(index + 1)}</span>
              <div class="order-stop-content">
                <h4>{stop.label || `Stop ${index + 1}`}</h4>
                {#if stop.address}<p class="small muted">{stop.address}</p>{/if}
                {#if !d.done || stop.status !== 'pending'}<span class="order-stop-state small">{stop.status === 'completed' ? 'Completed' : stop.status === 'arrived' ? 'Arrived' : 'Upcoming'}</span>{/if}
                {#if stop.courierPubkey && stop.courierPubkey !== d.courier && !(order.deliveryRequest && stop.courierPubkey === order.seller)}<Person orders={s} pubkey={stop.courierPubkey} label="Courier" />{/if}
                {#if !d.done && ['accepted', 'in-transit'].includes(order.status) && (order.seller === d.owner || stop.courierPubkey === d.owner) && stop.status !== 'completed' && !d.driving}
                  <div class="order-stop-actions">
                    {#if stop.status === 'pending'}{@render action('Mark arrived', () => s.update(order, {stopId: stop.id, status: 'arrived'}, 'Arrival saved'))}{/if}
                    {#if stop.status === 'arrived'}{@render action(index === d.stops.length - 1 ? 'Complete delivery' : 'Complete stop', () => s.update(order, {stopId: stop.id, status: 'completed'}, 'Stop completed'))}{/if}
                  </div>
                {/if}
              </div>
            </li>
          {/each}
        </ol>
      {/if}
      {#if d.tracking}<a class="button secondary" href={d.tracking} target="_blank" rel="noopener noreferrer">Track with carrier</a>{/if}
      {#if order.seller === d.owner && !d.done && !d.driving && !d.courier}{@render action(d.stops.length || d.tracking ? 'Edit delivery' : 'Add delivery details', () => s.openRoute())}{/if}
      {#if d.leg && !d.driving && d.leg.id !== DELIVER_TO}{@render location(d.leg)}{/if}
    </section>
  {/if}
  {#if !d.held && (order.pickupReceiptRole || order.previousPickupReceipts?.length)}{#key order.id}<PickupReceipt orders={s} {order} part="receipt" />{/key}{/if}
  {#if d.listed && (d.done || closing === order.id)}
    <section class="order-listed">
      <h3>Is {order.items[0].title} still for sale?</h3>
      <p class="small muted">People can order it until you take the listing down. Orders you already have stay open.</p>
      {@render action('Take the listing down', () => { closing = ''; void s.perform(async () => { await s.options.onTakeDown!(d.listed); s.announce('Nobody can order it anymore') }) })}
    </section>
  {/if}
  {#if d.ends && finishing === order.id && !d.done}
    <section class="order-next yours" role="alert">
      <h3>{d.ends.title}</h3>
      <p class="small muted">{d.ends.detail}</p>
      <div class="order-actions">
        {@render action('Not yet', () => { finishing = '' }, true)}
        {@render action(d.rides ? 'Yes, it’s over' : 'Yes, it was delivered', () => { finishing = ''; finish(order) })}
      </div>
    </section>
  {/if}
  {#if cancelling === order.id && !d.done}
    {@const declining = !d.question && order.status === 'requested' && d.role === 'seller'}
    {@const other = nameFor(d.role === 'seller' ? order.buyer : order.seller)}
    <section class="order-next yours" role="alert">
      <h3>{d.question?.title ?? (declining ? 'Decline this request?' : 'Cancel this order?')}</h3>
      <p class="small muted">{d.question?.detail ?? (declining ? `${other} hears that you can’t take it.` : `${other} hears that you cancelled it.`)}</p>
      <div class="order-actions">
        {@render action(declining ? 'Keep request' : order.deliveryRequest && d.role === 'seller' ? 'Keep the job' : 'Keep order', () => { cancelling = '' }, true)}
        {@render action(declining ? 'Decline request' : d.question ? 'Cancel anyway' : 'Cancel order', () => { cancelling = ''; s.update(order, {status: 'cancelled'}, declining ? 'Request declined' : 'Order cancelled') })}
      </div>
    </section>
  {/if}
  {#if d.archivable && d.putAway && archiving === order.id}
    <section class="order-next yours" role="alert">
      <h3>{d.putAway.title}</h3>
      <p class="small muted">{d.putAway.detail}</p>
      <div class="order-actions">
        {@render action('Keep order', () => { archiving = '' }, true)}
        {@render action('Archive anyway', d.archive)}
      </div>
    </section>
  {/if}
  {@render actions(d.others)}
  {#if d.archivable && !d.putAway}<p class="small muted order-archive-note">Archiving only changes your history.</p>{/if}
{/if}

{#snippet location(leg: NonNullable<NonNullable<typeof d>['leg']>)}
  {#if d}
    {@const on = s.sharing?.orderId === d.order.id}
    <div class="order-location-control">
      <button type="button" class="button secondary" data-order-action disabled={s.busy} aria-pressed={on} onclick={() => s.toggleLocation(d.order, leg)}>{on ? 'Stop sharing location' : 'Share live location'}</button>
      <p class="small muted">{s.sharing ? 'Sharing while this page is open, for up to one hour.' : d.driving && d.order.deliveryRequest?.collection ? 'Only the sender and the receiver can see it.' : 'Shared privately with the people in this order.'}</p>
    </div>
  {/if}
{/snippet}

{#snippet leg()}
  {#if d?.driving}
    {@const place = d.order.shipment.stops[d.order.status === 'accepted' ? 0 : 1]}
    {@const directions = stopDirections(place)}
    <div class="order-leg"><strong>{place.address || place.label}</strong>{#if directions}<a class="button secondary" href={directions} target="_blank" rel="noopener noreferrer">Directions</a>{/if}</div>
  {/if}
  {#if d?.code}<p class="order-pickup-code"><span class="small muted">Pickup code</span><strong>{d.code}</strong></p>{/if}
{/snippet}

{#snippet handoffs()}
  {#if d?.handoffs.length}
    {@const order = d.order}
    <div class="order-actions">
      {#each d.handoffs as item (order.id + item.kind + item.action + (order.pickupAuthorization?.reference ?? '') + (order.pickupAuthorization?.courierPubkey ?? ''))}
        <Handoff orders={s} orderId={order.id} {item} />
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet actions(list: Action[])}
  {#if list.length}<div class="order-actions">{#each list as item (item.label)}{@render action(item.label, item.run, item.primary)}{/each}</div>{/if}
{/snippet}

{#snippet action(label: string, run: () => void, primary = false)}
  <button type="button" class="button {primary ? 'primary' : 'secondary'}" data-order-action disabled={s.busy} onclick={run}>{label}</button>
{/snippet}
