package to.iris.market

import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/** What the buyer decides for an order of goods: how it reaches them, and where. */
internal class Receiving(state: MarketSnapshot) {
    /** Null leaves it to the chat with the seller. */
    var fulfillment by mutableStateOf<OrderFulfillment?>(OrderFulfillment.MERCHANT_DELIVERY)
    var place by mutableStateOf(OrderDeliveryPlace("Delivery address").startingFrom(state.used.delivery))
    val deliverTo: OrderDeliveryPlace? get() = if (fulfillment == OrderFulfillment.MERCHANT_DELIVERY) place.named("Delivery") else null
    /** The buyer tried to order without the address the seller needs. */
    var missing by mutableStateOf(false)
    /** Counts the tries without an address, so each of them shows the person what is missing. */
    var tries by mutableIntStateOf(0)
    fun ready(): Boolean { missing = fulfillment == OrderFulfillment.MERCHANT_DELIVERY && deliverTo == null; if (missing) tries++; return !missing }
}

/** What somebody fills in before they order. Going back to the listing for a moment loses nothing. */
internal class OrderDraft(state: MarketSnapshot, trip: Boolean = false, either: Boolean = false, again: OrderDeliveryRequest? = null) {
    // Somebody who books again, or looks for another driver, has said all this before.
    private val last = again ?: state.used.trip.takeIf { trip }
    var quantity by mutableIntStateOf(1)
    var note by mutableStateOf(if (trip && again == null) state.used.note else "")
    var cargo by mutableStateOf(last?.let { if (it.passengers != null) "People" else "A parcel" }.takeIf { either })
    var people by mutableIntStateOf((last?.passengers ?: 1).coerceAtMost(MOST_PEOPLE))
    var pickup by mutableStateOf(OrderDeliveryPlace("Pickup").startingFrom(last?.pickup))
    var destination by mutableStateOf(OrderDeliveryPlace("Destination").startingFrom(last?.destination))
    val receiving = Receiving(state)
    private fun all() = listOf(quantity, note, cargo, people, pickup, destination, receiving.fulfillment, receiving.place)
    private val start = all()
    val typed: Boolean get() = all() != start
}
/** The unsent draft for a listing or a seller's basket, or a new one. */
private fun MarketModel.draft(key: String, new: () -> OrderDraft): OrderDraft {
    val name = "${state.value.publicKey}:$key"
    val draft = orderDrafts[name]?.takeIf { it.typed }?.apply { receiving.missing = false; receiving.tries = 0 } ?: new()
    orderDrafts[name] = draft
    return draft
}
private fun MarketModel.forgetDraft(key: String) { orderDrafts.remove("${state.value.publicKey}:$key") }

@Composable private fun ReceivingChoice(value: Receiving, delivery: DeliveryCost?, used: OrderDeliveryPlace?, listing: Listing?) = Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text("Delivery or pickup", style = MaterialTheme.typography.titleMedium)
    (OrderFulfillment.entries + null).forEach { choice ->
        Row(Modifier.fillMaxWidth().selectable(choice == value.fulfillment, role = Role.RadioButton) { value.fulfillment = choice }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            RadioButton(choice == value.fulfillment, onClick = null); Spacer(Modifier.width(10.dp)); Text((choice?.checkoutLabel ?: "Agree in chat") + if (choice == OrderFulfillment.MERCHANT_DELIVERY && delivery != null) " · " + if (delivery.free) "free" else delivery.label else "")
        }
    }
    val reveal = remember { BringIntoViewRequester() }
    LaunchedEffect(value.tries) { if (value.tries > 0) reveal.bringIntoView() }
    if (value.fulfillment == OrderFulfillment.MERCHANT_DELIVERY) Column(Modifier.bringIntoViewRequester(reveal), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Without an earlier delivery, an address is probably near what they buy.
        PrivateDeliveryPlaceField(value.place, placeNear(used?.coordinates, listing)) { value.place = it }
        if (value.missing && value.deliverTo == null) Text("Add your delivery address, or choose another way to get your order.", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
    }
    value.fulfillment?.checkoutNote?.let { Text(if (value.fulfillment == OrderFulfillment.MERCHANT_DELIVERY && delivery == null) "$it Agree on the delivery cost with them in messages." else it, color = Muted, style = MaterialTheme.typography.bodySmall) }
}

@Composable private fun TotalWithDelivery(total: String) = Row(Modifier.fillMaxWidth().testTag("totalWithDelivery"), verticalAlignment = Alignment.CenterVertically) {
    Text("Total with delivery", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium); Text(total, style = MaterialTheme.typography.titleLarge)
}

/** A minibus. Whoever needs more agrees on it in messages. */
private const val MOST_PEOPLE = 20

/** One listing, reviewed before it becomes an order request. */
@Composable fun OrderReview(listing: Listing, state: MarketSnapshot, model: MarketModel, busy: Boolean, openProfile: (String) -> Unit = {}, close: (String?) -> Unit) {
    // Somebody who takes both has to know what to come with.
    val transport = NativeTransportType.classify(listing.tags); val either = transport == NativeTransportType.BOTH
    val draft = remember(listing.id) { model.draft(listing.id) { OrderDraft(state, listing.isTransport, either, state.orders.firstOrNull { it.id == model.bookAgain && it.items.firstOrNull()?.id == listing.id }?.deliveryRequest) } }
    val done = { id: String? -> if (id != null) { model.forgetDraft(listing.id); model.bookAgain = null }; close(id) }
    var quantity by draft::quantity
    var note by draft::note
    var cargo by draft::cargo
    var people by draft::people
    val riding = if (either) cargo == "People" else transport == NativeTransportType.PASSENGER
    var pickup by draft::pickup
    var destination by draft::destination
    val receiving = draft.receiving
    val payment = remember(listing.id) { OrderPaymentChoice(state.escrowUi) }
    var checkout by remember(listing.id) { mutableStateOf<EscrowCheckout?>(null) }
    var created by remember(listing.id) { mutableStateOf<String?>(null) }
    var error by remember(listing.id) { mutableStateOf<String?>(null) }
    val asked = remember(listing.id) { listing.asks }
    val offersEscrow = !state.demo && listing.offersOrderEscrow
    val protected = offersEscrow && payment.protected
    val delivery = listing.deliveryCost.takeIf { listing.isGoodsOffer && receiving.fulfillment == OrderFulfillment.MERCHANT_DELIVERY }
    checkout?.let { EscrowDialog(model, listing.id, null, it, orderCreated = { id -> created = id }) { checkout = null; created?.let(done) } }
    fun submit() {
        error = null
        if (either && cargo == null) { error = "Choose whether people or a parcel are going."; return }
        val message = listOfNotNull(cargo.takeIf { it == "A parcel" }, note.trim().ifEmpty { null }).joinToString(". ")
        if (listing.isGoodsOffer && !receiving.ready() || offersEscrow && !payment.ready()) return
        runCatching {
            val delivery = if (listing.isTransport) OrderDeliveryRequest(pickup, destination, passengers = people.takeIf { riding }).also { it.json() } else null
            val fulfillment = receiving.fulfillment.takeIf { listing.isGoodsOffer }
            val deliverTo = receiving.deliverTo.takeIf { listing.isGoodsOffer }
            if (protected) {
                val review = EscrowCheckout(quantity, message, delivery, fulfillment = fulfillment, deliverTo = deliverTo, choosesProvider = payment.otherProvider)
                model.whenNamed { model.startEscrowCheckout({ error = it }) { if (payment.choosesProvider) checkout = review else payment.send(listing.id, review) } }
            } else {
                val existing = state.orders.mapTo(mutableSetOf()) { it.id }
                val request = JSONObject().put("type", "request_order").put("listing_id", listing.id).put("quantity", quantity).put("note", message)
                    .putOpt("fulfillment", fulfillment?.wire).putOpt("deliver_to", deliverTo?.json()).putOpt("delivery_request", delivery?.json())
                model.orderCommand(request, { done(model.state.value.orders.firstOrNull { order -> order.id !in existing && order.buyer == state.publicKey && order.items.any { it.id == listing.id } }?.id) }) { error = it }
            }
        }.onFailure { error = it.message ?: "Enter pickup and destination." }
    }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader("Review order", "Cancel") { done(null) }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(listing.title, style = MaterialTheme.typography.headlineMedium)
            if (quantity > 1) {
                Text("Total · " + OrderItem(listing.id, listing.title, listing.price, listing.currency, quantity).lineDisplayPrice, style = MaterialTheme.typography.titleLarge)
                Text("${listing.displayPrice} each", color = Muted, style = MaterialTheme.typography.bodyMedium)
            } else Text(listing.displayPrice, style = MaterialTheme.typography.titleLarge)
        }
        UserRow(state.person(listing.author))
        if (!listing.isTransport) NumberStepper("Quantity", quantity, 999, "orderQuantity", "Quantity $quantity") { quantity = it }
        if (either) CargoChoice(cargo) { cargo = it }
        if (riding) NumberStepper("How many people are going?", people, MOST_PEOPLE, "ridePeople", if (people == 1) "1 person" else "$people people") { people = it }
        MarketField(note, { note = it.take(2000) }, if (listing.isTransport) "When, and anything they should know · optional" else "Note · optional", lines = 3)
        if (listing.isTransport) { PrivateDeliveryPlaceField(pickup, placeNear(destination.coordinates, listing)) { pickup = it }; PrivateDeliveryPlaceField(destination, placeNear(pickup.coordinates, listing)) { destination = it } }
        if (listing.isGoodsOffer) ReceivingChoice(receiving, listing.deliveryCost, state.used.delivery, listing)
        delivery?.takeUnless { it.free }?.let { TotalWithDelivery(listing.totalWith(it, quantity)) }
        if (offersEscrow) OrderPaymentChoiceView(payment, listing, quantity, delivery, state, openProfile)
        if (!offersEscrow || !payment.undecided) OrderPaymentTiming(protected, listing.isTransport, direct = !offersEscrow && !state.demo)
        PriceChanged(listing, asked)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        MarketButton(if (protected && payment.choosesProvider) payment.nextTitle else NativeTransportType.classify(listing.tags)?.requestLabel ?: "Send order request",
            Modifier.testTag("requestOrder"), enabled = !busy && !state.demo && state.canSign && payment.sending == null, onClick = ::submit)
        OrderPaymentSender(payment, model) { done(it) }
    }
}

@Composable private fun CargoChoice(value: String?, choose: (String) -> Unit) = Column {
    Text("Who or what is going?", style = MaterialTheme.typography.titleMedium)
    listOf("People", "A parcel").forEach { kind ->
        Row(Modifier.fillMaxWidth().testTag(kind).selectable(kind == value, role = Role.RadioButton) { choose(kind) }.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            RadioButton(kind == value, onClick = null); Spacer(Modifier.width(10.dp)); Text(kind)
        }
    }
}

/** Nobody orders at a price they have not seen, so a change says so above the button. */
@Composable private fun PriceChanged(listing: Listing, asked: List<String?>, named: Boolean = false) {
    if (listing.asks != asked) Text(if (listing.asks.take(2) != asked.take(2)) "The seller just changed the price${if (named) " of ${listing.title}" else ""}. It’s now ${listing.displayPrice}." else "The seller just changed the delivery cost. Check it before you send.", Modifier.testTag("priceChanged"), style = MaterialTheme.typography.titleMedium)
}

@Composable private fun NumberStepper(title: String, value: Int, most: Int, tag: String, spoken: String, change: (Int) -> Unit) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
    Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
    OutlinedIconButton(enabled = value > 1, onClick = { change(value - 1) }) { Icon(Icons.Filled.Remove, "One fewer") }
    Text("$value", Modifier.testTag(tag).semantics { contentDescription = spoken }, style = MaterialTheme.typography.titleMedium)
    OutlinedIconButton(enabled = value < most, onClick = { change(value + 1) }) { Icon(Icons.Filled.Add, "One more") }
}

/** One seller's basket, reviewed before it becomes an order request. */
@Composable internal fun BasketCheckout(seller: String, state: MarketSnapshot, model: MarketModel, busy: Boolean, openProfile: (String) -> Unit = {}, close: (String?) -> Unit) {
    val draft = remember(seller) { model.draft(seller) { OrderDraft(state) } }
    val done = { id: String? -> if (id != null) model.forgetDraft(seller); close(id) }
    var note by draft::note
    val receiving = draft.receiving
    val payment = remember(seller) { OrderPaymentChoice(state.escrowUi) }
    var review by remember(seller) { mutableStateOf<Pair<String, EscrowCheckout>?>(null) }
    var created by remember(seller) { mutableStateOf<String?>(null) }
    var error by remember(seller) { mutableStateOf<String?>(null) }
    // Ordering empties the basket before the provider is invited, so these stay until that is done.
    review?.let { (listing, checkout) -> EscrowDialog(model, listing, null, checkout, orderCreated = { created = it }) { review = null; created?.let(done) } }
    val group = state.basket.firstOrNull { it.seller == seller }
    // What the seller asked for when this page opened.
    val asked = remember(seller) { group?.items.orEmpty().associate { it.listing.id to it.listing.asks } }
    val goods = group?.items?.all { it.listing.isGoodsOffer } == true
    val delivery = group?.deliveryCost.takeIf { goods && receiving.fulfillment == OrderFulfillment.MERCHANT_DELIVERY }
    fun checkout(line: BasketLine) = EscrowCheckout(line.quantity, note.trim(), fulfillment = receiving.fulfillment.takeIf { goods }, deliverTo = receiving.deliverTo.takeIf { goods }, consumeBasket = true, choosesProvider = payment.otherProvider)
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader("Review order", "Cancel") { done(null) }
        if (group == null) { if (payment.sending == null && review == null) EmptyView("Basket is empty", "Add listings from this seller to order them together.", Icons.Filled.ShoppingBasket) }
        else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(group.items.singleOrNull()?.listing?.title ?: "${group.count} items", style = MaterialTheme.typography.headlineMedium)
                group.total?.let { Text(it.formatted, style = MaterialTheme.typography.titleLarge) }
            }
            UserRow(state.person(seller), "Seller")
            if (goods) ReceivingChoice(receiving, group.deliveryCost, state.used.delivery, group.items.firstOrNull()?.listing)
            if (delivery != null && !delivery.free) group.deliveredTotal?.let { TotalWithDelivery(it.formatted) }
            MarketField(note, { note = it.take(2000) }, "Note · optional", lines = 3)
            val several = !state.demo && group.items.size > 1
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                group.items.forEach { line ->
                    Row(Modifier.fillMaxWidth()) { Text("${line.quantity} × ${line.listing.title}", Modifier.weight(1f)); Text(line.formattedTotal) }
                    if (several && line.offersEscrowCheckout) TextButton(enabled = !busy && state.canSign, modifier = Modifier.testTag("basketEscrow.${line.listing.id}"), onClick = {
                        error = null; val order = checkout(line)
                        model.whenNamed { model.startEscrowCheckout({ error = it }) { review = line.listing.id to order } }
                    }) { Icon(Icons.Filled.Lock, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text("Order this item with protected payment") }
                }
                if (several && group.items.any { it.offersEscrowCheckout }) Text("Payment protection covers one listing at a time. Your other items stay in the basket.", color = Muted, style = MaterialTheme.typography.bodySmall)
            }
            val single = group.items.singleOrNull()?.takeIf { !state.demo && it.offersEscrowCheckout }
            if (single != null) OrderPaymentChoiceView(payment, single.listing, single.quantity, delivery, state, openProfile)
            if (single == null || !payment.undecided) OrderPaymentTiming(single != null && payment.protected, direct = single == null && !state.demo, several = several)
            group.items.forEach { line -> asked[line.listing.id]?.let { PriceChanged(line.listing, it, named = group.items.size > 1) } }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            MarketButton(if (single != null && payment.choosesProvider) payment.nextTitle else "Send order request", Modifier.testTag("requestBasketOrder"), enabled = !busy && !state.demo && state.canSign && payment.sending == null) {
                error = null
                if (goods && !receiving.ready() || single != null && !payment.ready()) return@MarketButton
                if (single != null && payment.protected) {
                    val order = checkout(single)
                    model.whenNamed { model.startEscrowCheckout({ error = it }) { if (payment.choosesProvider) review = single.listing.id to order else payment.send(single.listing.id, order) } }
                } else {
                    val existing = state.orders.mapTo(mutableSetOf()) { it.id }
                    val request = JSONObject().put("type", "request_basket_order").put("seller", seller).put("note", note.trim())
                        .putOpt("fulfillment", receiving.fulfillment?.wire.takeIf { goods }).putOpt("deliver_to", receiving.deliverTo?.json().takeIf { goods })
                    model.orderCommand(request, { done(model.state.value.orders.firstOrNull { it.id !in existing && it.buyer == state.publicKey && it.seller == seller }?.id) }) { error = it }
                }
            }
        }
        OrderPaymentSender(payment, model) { done(it) }
    }
}
