package to.iris.market

import androidx.compose.runtime.Immutable
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/** Projection of the shared, authenticated order model. Android never decides wire authorization. */
@Immutable data class OrderItem(val id: String, val title: String, val price: String, val currency: String, val quantity: Int, val eventId: String? = null) {
    val displayPrice: String get() {
        if (price.isBlank()) return "Negotiable"
        val amount = price.toDoubleOrNull()?.takeIf(Double::isFinite) ?: return "$price $currency"
        return if (amount == 0.0) "Free" else MarketMoney.amount(amount, currency)
    }
    /** The price of this line: unit price times count. */
    val lineDisplayPrice: String get() = price.toBigDecimalOrNull()?.takeIf { quantity > 1 }?.let { copy(price = (it * quantity.toBigDecimal()).stripTrailingZeros().toPlainString(), quantity = 1).displayPrice } ?: displayPrice
}
/** What the seller charges to bring an order: as they wrote it, and in the person's own currency when that is known. */
@Immutable data class DeliveryCost(val price: String, val currency: String, val shown: PriceDisplay? = null) {
    val item: OrderItem get() = OrderItem("", "Delivery", price, currency, 1)
    val free: Boolean get() = price.toDoubleOrNull() == 0.0
    val label: String get() = if (free) "Free" else shown?.formatted ?: item.displayPrice
    /** Said on its own, without a row title. */
    val sentence: String get() = if (free) "Free delivery" else "Delivery · $label"
    companion object {
        fun parse(cost: JSONObject?, shown: JSONObject?): DeliveryCost? = cost?.let { DeliveryCost(it.optString("price"), it.optString("currency"), shown?.let(PriceDisplay::parse)) }
    }
}
/** What several lines come to, a sum for each currency, when all prices are numbers. */
internal fun linesTotal(lines: List<OrderItem>): String? {
    val first = lines.firstOrNull() ?: return null
    val sums = linkedMapOf<String, java.math.BigDecimal>()
    for (item in lines) sums[item.currency] = (sums[item.currency] ?: java.math.BigDecimal.ZERO) + (item.price.toBigDecimalOrNull() ?: return null) * item.quantity.toBigDecimal()
    return sums.entries.joinToString(" + ") { (currency, sum) -> first.copy(price = sum.stripTrailingZeros().toPlainString(), currency = currency, quantity = 1).displayPrice }
}
/** What the whole order costs with delivery, in the person's own currency when both prices are known in it. */
internal fun Listing.totalWith(delivery: DeliveryCost, quantity: Int): String {
    val each = priceDisplay; val cost = delivery.shown
    return if (each != null && cost != null && each.currency == cost.currency) each.copy(amount = each.amount * quantity + cost.amount, stale = each.stale || cost.stale).formatted
        else linesTotal(listOf(OrderItem(id, title, price, currency, quantity), delivery.item)) ?: displayPrice
}
@Immutable data class DeliveryStop(val id: String, val label: String, val address: String, val coordinates: List<Double>?, val courierPubkey: String?, val status: String) {
    fun json(): JSONObject = JSONObject().put("id", id).put("label", label).put("address", address).put("status", status).apply {
        coordinates?.let { put("coordinates", JSONArray(it)) }
        courierPubkey?.takeIf(String::isNotBlank)?.let { put("courierPubkey", it) }
    }
}
@Immutable data class Shipment(val stops: List<DeliveryStop>, val trackingUrl: String?, val eta: Long?)
/** A delivery under way, worded by the core. [map] is all the separate map page may know: no address, person or order. */
@Immutable data class LiveDelivery(val map: String, val located: Boolean, val title: String?, val detail: String?, /** People go, not a parcel. */ val ride: Boolean = false) {
    companion object {
        fun parse(value: JSONObject): LiveDelivery? = value.optJSONObject("map")?.let { LiveDelivery(it.toString(), it.has("location"), value.textOrNull("title"), value.textOrNull("detail"), it.optBoolean("ride")) }
    }
}
private val addressTown = Regex(",.*\\p{L}{3}")
/** A flat number or a door code describes the same place. “Street 12” is not “Street 1”. */
internal fun addressContinues(typed: String, named: String): Boolean {
    // “Street 5” may be in several towns, so a town added later needs a new map point.
    if (addressTown.containsMatchIn(typed) && !addressTown.containsMatchIn(named)) return false
    if (!typed.startsWith(named, ignoreCase = true)) return false
    val last = named.lastOrNull(); val next = typed.getOrNull(named.length)
    return last == null || next == null || !(last.isDigit() && next.isDigit() || last.isLetter() && next.isLetter())
}
@Immutable data class OrderDeliveryPlace(val label:String,val address:String="",val coordinates:List<Double>?=null,
    /** The map did not know the house number, so the point is only near it. Stays on this screen. */
    val approximate:Boolean=false) {
    /** The same place under the name other people see, or nothing when no address was given. */
    fun named(label: String): OrderDeliveryPlace? = copy(label = label).takeIf { address.isNotBlank() }
    /** Starts from an address used before, unless something was typed already. */
    fun startingFrom(used: OrderDeliveryPlace?): OrderDeliveryPlace = if (address.isBlank() && used != null) copy(address = used.address, coordinates = used.coordinates) else this
    fun json():JSONObject { require(address.trim().isNotEmpty()&&address.length<=500&&label.length<=120){"Enter an address or meeting point."};return JSONObject().put("label",label).put("address",address.trim()).apply {coordinates?.let {require(it.size==2&&it.all(Double::isFinite)&&kotlin.math.abs(it[0])<=180&&kotlin.math.abs(it[1])<=90){"Choose a valid map point."};put("coordinates",JSONArray(it))}} }
    companion object {fun parse(value:JSONObject)=OrderDeliveryPlace(value.optString("label"),value.optString("address"),value.optJSONArray("coordinates")?.let {if(it.length()==2)listOf(it.optDouble(0),it.optDouble(1))else null},value.optBoolean("approximate"))}
}
@Immutable data class OrderDeliveryCollection(val merchant:String,val reference:String)
@Immutable data class OrderDeliveryRequest(val pickup:OrderDeliveryPlace,val destination:OrderDeliveryPlace,val collection:OrderDeliveryCollection?=null,
    /** How many people ride: missing for a parcel, and when an older app made the booking. */
    val passengers:Int?=null) {
    val who:String get()=if(passengers!=null)"Driver" else "Courier"
    val people:String? get()=passengers?.let {if(it==1)"1 person" else "$it people"}
    fun json()=JSONObject().put("pickup",pickup.json()).put("destination",destination.json()).apply {collection?.let {put("collection",JSONObject().put("merchant",it.merchant).put("reference",it.reference))};passengers?.let {put("passengers",it)}}
    companion object {fun parse(value:JSONObject)=OrderDeliveryRequest(OrderDeliveryPlace.parse(value.getJSONObject("pickup")),OrderDeliveryPlace.parse(value.getJSONObject("destination")),value.optJSONObject("collection")?.let {OrderDeliveryCollection(it.getString("merchant"),it.getString("reference"))},value.optInt("passengers").takeIf {it>0})}
}
@Immutable data class ProtectedPay(val mint: String, val sats: Long)
@Immutable data class OrderPayment(val mint:String,val amount:String,val unit:String,val status:String)
/** What this person does or waits for next, worded by the core. */
@Immutable data class OrderNextStep(val key: String, val yours: Boolean, val title: String, val detail: String,
    /** A protected payment's own card already says this. */
    val protected: Boolean = false,
    /** Shown next to a protected payment too, whose card doesn’t say it. */
    val apart: Boolean = false,
    /** It says why money that this person tried to move is gone. */
    val gone: Boolean = false) {
    companion object {
        fun parse(value: JSONObject) = OrderNextStep(value.optString("key"), value.optBoolean("yours"), value.optString("title"), value.optString("detail"), value.optBoolean("protected"), value.optBoolean("apart"), value.optBoolean("gone"))
    }
}
/** A button the core offers for this order now. */
@Immutable data class OrderAction(val id: String, val label: String, val primary: Boolean = false, val other: Boolean = false) {
    companion object {
        fun parse(rows: JSONArray?): List<OrderAction> = (0 until (rows?.length() ?: 0)).mapNotNull { rows?.optJSONObject(it) }
            .map { OrderAction(it.optString("id"), it.optString("label"), it.optBoolean("primary"), it.optBoolean("other")) }
    }
}
/** Addresses and couriers from this person's own orders, to choose again. */
@Immutable data class UsedPlaces(
    val delivery: OrderDeliveryPlace? = null, val pickup: OrderDeliveryPlace? = null, val couriers: List<String> = emptyList(),
    /** Whoever turned down or cancelled the last trip they were booked for, within a day. */
    val dropped: List<String> = emptyList(),
    /** That trip, while nobody else has been booked for it. */
    val trip: OrderDeliveryRequest? = null,
    /** What was written with it. */
    val note: String = ""
) {
    companion object {
        private fun people(value: JSONObject, name: String) = value.optJSONArray(name)?.let { rows -> List(rows.length()) { rows.optString(it) } }.orEmpty()
        fun parse(value: JSONObject) = UsedPlaces(value.optJSONObject("delivery")?.let(OrderDeliveryPlace::parse), value.optJSONObject("pickup")?.let(OrderDeliveryPlace::parse),
            people(value, "couriers"), people(value, "dropped"),
            value.optJSONObject("trip")?.let(OrderDeliveryRequest::parse), value.optString("note"))
    }
}
@Immutable data class PickupAuthorization(val courierPubkey:String,val reference:String)
enum class OrderFulfillment(val wire: String, val statusLabel: String, val checkoutLabel: String = statusLabel, val checkoutNote: String? = null) {
    MERCHANT_DELIVERY("merchant-delivery", "Seller arranges delivery", checkoutNote = "Only the seller, and the courier they book, see your address."),
    PICKUP("pickup", "Pickup", checkoutNote = "The seller adds the pickup address here after they accept."),
    BUYER_COURIER("buyer-courier", "Buyer arranges delivery", "I’ll arrange my own delivery",
        "Booking here shares your destination with the delivery service. The seller receives the courier’s profile and a pickup reference.");
    /** The same, said to the person who does it. */
    fun label(buyer: Boolean) = when {
        this == PICKUP -> if (buyer) "You pick it up" else "Buyer picks up"
        (this == BUYER_COURIER) == buyer -> "You arrange delivery"
        else -> statusLabel
    }
}
@Immutable data class PickupReceipt(val state: String, val collectedAt: Long, val confirmedAt: Long?) {
    companion object {
        fun parse(value: JSONObject) = PickupReceipt(value.getString("state"), value.getLong("collectedAt"), value.optLong("confirmedAt").takeIf { it > 0 })
    }
}

@Immutable data class PreviousPickupReceipt(val reference: String, val collectedAt: Long, val confirmedAt: Long) {
    companion object {
        fun parse(rows: JSONArray?): List<PreviousPickupReceipt> = buildList {
            for (i in 0 until (rows?.length() ?: 0)) {
                val row = rows?.optJSONObject(i) ?: continue
                add(PreviousPickupReceipt(row.getString("reference"), row.getLong("collectedAt"), row.getLong("confirmedAt")))
            }
        }
    }
}

private val HANDOFF_KINDS = setOf("pickup", "dropoff")
private val HANDOFF_ACTIONS = setOf("show", "scan", "checked")
private val OPEN_STEP_EXCLUDED = setOf(
    "done-buyer", "done-check", "done-check-unpaid", "done-check-pickup", "done-check-pickup-unpaid",
    "done-seller", "job-paid", "wait-late-request", "cancelled", "cancelled-courier", "cancelled-job"
)
private val MONEY_WAITS_KEYS = setOf(
    "check-arrival", "check-collected", "wait-release", "job-release", "job-wait-release",
    "trouble-tell", "trouble-wait", "return-decide", "return-wait", "returning-buyer",
    "cancelled-take-back", "cancelled-unsent", "cancelled-elsewhere", "cancelled-collect"
)
private val PICKUP_FULFILLMENTS = setOf(OrderFulfillment.PICKUP.wire, OrderFulfillment.BUYER_COURIER.wire)
private val SAT_CURRENCIES = setOf("SAT", "SATS", "TESTSAT", "TESTSATS")
private val TEST_SAT_CURRENCIES = setOf("TESTSAT", "TESTSATS")
private val TERMINAL_STATUSES = setOf("delivered", "cancelled")
private val ACTIVE_STATUSES = setOf("accepted", "in-transit")
private val CLOSED_JOB_PREFIXES = listOf("cancelled", "refund", "decided", "declined")
private val ORDER_SUMMARY_EXCLUDED = setOf("requested", "cancelled")
private val ORDER_FIRST_TABS = listOf(OrderList.PURCHASES, OrderList.SALES, OrderList.TRANSPORT)
private val LEG_STOP_IDS = listOf("pickup", "destination")

@Immutable data class OrderHandoff(val kind: String, val action: String) {
    val codeName: String get() = if (kind == "pickup") "pickup code" else "drop-off code"
    val buttonLabel: String get() = when (action) {
        "show" -> "Show $codeName"
        "scan" -> "Scan $codeName"
        else -> if (kind == "pickup") "Pickup verified on this device" else "Drop-off verified on this device"
    }

    companion object {
        fun parse(rows: JSONArray?): List<OrderHandoff> = buildList<OrderHandoff> {
            if (rows != null) for (i in 0 until rows.length()) {
                val row = rows.optJSONObject(i) ?: continue
                val kind = row.optString("kind")
                val action = row.optString("action")
                if (kind in HANDOFF_KINDS && action in HANDOFF_ACTIONS && none { it.kind == kind }) {
                    add(OrderHandoff(kind, action))
                }
            }
        }
    }
}

/** The job of the courier who dropped out of this order last. */
/** The job of whoever carries it now, or of the courier who dropped out last. */
internal fun List<MarketOrder>.courierJob(order: MarketOrder): MarketOrder? = firstOrNull { it.id == order.deliveryOrderId } ?: filter { it.sourceOrderId == order.id && it.status == "cancelled" }.maxByOrNull { it.createdAt }

@Immutable data class UnsentPayment(val requestId: String, val mint: String, val amount: String) {
    companion object {
        fun parse(values: JSONArray?): List<UnsentPayment> = (0 until (values?.length() ?: 0)).map { values!!.getJSONObject(it) }.map { UnsentPayment(it.getString("requestId"), it.getString("mint"), it.getString("amount")) }
    }
}
@Immutable data class MarketOrder(
    val id: String, val buyer: String, val seller: String, val items: List<OrderItem>, val note: String,
    val status: String, val createdAt: Long, val updatedAt: Long, val shipment: Shipment,
    val archived: Boolean, val sync: String, val role: String?,
    val displayPrice:PriceDisplay?=null,val payment:OrderPayment?=null,val deliveryRequest:OrderDeliveryRequest?=null,val pickupAuthorization:PickupAuthorization?=null,val sourceOrderId:String?=null,val deliveryOrderId:String?=null,
    val escrowTradeId:String?=null,val escrowProvider:String?=null,
    /** A proxied thumbnail of the ordered item from the core. */
    val displayImage:String?=null, val fulfillment:String?=null, val handoffs: List<OrderHandoff> = emptyList(),
    val pickupReceiptRole: String? = null, val pickupReceipt: PickupReceipt? = null,
    val previousPickupReceipts: List<PreviousPickupReceipt> = emptyList(),
    /** The agreed total in sats at today's rate, to suggest when asking for payment. */
    val askSats: Long? = null,
    /** Where the seller or their courier brings the order. Only the buyer and seller see it. */
    val deliverTo: OrderDeliveryPlace? = null,
    val nextStep: OrderNextStep? = null, val actions: List<OrderAction> = emptyList(),
    /** Protected money is not locked, or is disputed or returned: hand nothing over. */
    val held: Boolean = false,
    /** What both people at the counter read aloud when a courier collects. */
    val pickupCode: String? = null,
    /** Where to find a code that this device cannot make. */
    val codeHint: String? = null,
    val live: LiveDelivery? = null,
    /** The stop to name when this person shares their own live location. */
    val shareTo: String? = null,
    /** Another of this person's devices has taken part in this order. */
    val otherDevice: Boolean = false,
    /** Who cancelled the order or turned it down. */
    val cancelledBy: String? = null,
    /** What the seller charges to bring it. Null means they agree on it. */
    val deliveryCost: DeliveryCost? = null,
    /** The message with the money this person can collect or take back now. */
    val moneyMessage: String? = null,
    /** How often this person took back money for this order. Paying again is then a new payment. */
    val takenBack: Int = 0,
    /** What came back for a cancelled order, which may be a little less because of fees. */
    val refunded: String? = null,
    val paymentTitle: String? = null,
    /** What to ask before cancelling an order that was paid. */
    val cancelQuestion: OrderNextStep? = null,
    val archiveQuestion: OrderNextStep? = null,
    /** What to ask before ending a job that somebody else carries out. */
    val finishQuestion: OrderNextStep? = null,
    /** What the order comes to in sats, when the seller asks for more than that. */
    val agreedSats: Long? = null,
    /** The seller said no before accepting it. */
    val declined: Boolean = false,
    /** What the order comes to in sats, when the seller asks for less. The rest is not owed. */
    val wholeSats: Long? = null,
    /** What the two of them agreed to lock, when the order itself names no price. */
    val protectedPay: ProtectedPay? = null,
    /** The cancelled delivery of this order whose courier still has this person's money. */
    val courierOwes: String? = null,
    /** Payments that were started here and never reached the other person, whose money can come back. */
    val unsent: List<UnsentPayment> = emptyList()
) {
    private val active: Boolean get() = status == "accepted" || status == "in-transit"
    val isPickup: Boolean get() = fulfillment == OrderFulfillment.PICKUP.wire
    /** A finished order's status already says so. */
    val openStep: OrderNextStep? get() = nextStep?.takeIf { it.key !in OPEN_STEP_EXCLUDED }
    /** This person's money is still locked or waits to be collected, so the order must not be put away. */
    val moneyWaits: Boolean get() = nextStep?.key in MONEY_WAITS_KEYS || actions.any { it.id == "take-back" }
    /** The next move is this person's, so the Orders tab says so. */
    val waitsForMe: Boolean get() = !archived && openStep?.yours == true
    /** A protected payment shows its own step; collecting and delivering are the order page's. */
    val pageStep: OrderNextStep? get() = nextStep?.takeUnless { escrowTradeId != null && !it.apart && (it.protected || held && status != "in-transit") }
    /** Money can go out for this order now: nobody has sent it yet, also not on another device of this person. */
    val takesPayment: Boolean get() = actions.any { it.id == "pay" || it.id == "send-back" }
    /** The seller checks the collector's code, until the collector's receipt asks them to confirm instead. */
    val scansPickup: Boolean get() = pickupReceiptRole == "merchant" && active && pickupReceipt?.state != "confirmed" && actions.none { it.id == "confirm-handover" } && handoffs.none { it.kind == "pickup" && it.action == "checked" }
    /** Codes that mean something now: a drop-off code only once the order is on its way to that person. */
    val currentHandoffs: List<OrderHandoff> get() = handoffs.filter {
        if (it.kind == "pickup") !(it.action == "scan" && pickupReceiptRole == "merchant") && !(deliveryRequest != null && status != "accepted") else status == "in-transit"
    }
    val showsPickupReceipt: Boolean get() = pickupReceipt != null || pickupReceiptRole != null && pickupReceiptRole != "merchant" && active || previousPickupReceipts.isNotEmpty()
    /** Where the buyer or their courier comes to: an address, not a stop on anyone's route. */
    val pickupAddress: DeliveryStop? get() = shipment.stops.singleOrNull()?.takeIf {
        fulfillment in PICKUP_FULFILLMENTS && it.courierPubkey == null && shipment.trackingUrl == null
    }
    /** The courier or driver on their own job, on the route the customer asked for. */
    fun leg(owner: String): DeliveryStop? = if (deliveryRequest == null || seller != owner || !active || shipment.stops.size != 2 || shipment.stops[0].id != LEG_STOP_IDS[0] || shipment.stops[1].id != LEG_STOP_IDS[1]) null
        else shipment.stops[if (status == "accepted") 0 else 1]
    /** The map comes first while someone is on the way. Whoever decides on a trip has the answer first. */
    fun mapFirst(deciding: Boolean): Boolean = live != null && !deciding && (live.located || status == "requested" || status == "in-transit")
    /** The money this person can collect or take back now. */
    fun money(conversations: List<Conversation>, peer: String? = null): CashuPayment? {
        val id = moneyMessage ?: return null
        if (peer != null) {
            conversations.firstOrNull { it.id == peer }?.messages?.firstOrNull { it.id == id }?.cashu?.let { return it }
        }
        return conversations.firstNotNullOfOrNull { chat -> chat.messages.firstOrNull { it.id == id }?.cashu }
    }
    /** The seller of a cancelled order has the buyer's money and can send it back. */
    fun returnsMoney(owner: String): Boolean = seller == owner && status == "cancelled" && nextStep?.key?.startsWith("cancelled-return") == true
    /** What this person pays or sends back now, if anything. An order can be paid after it has arrived too. */
    fun due(owner: String): OrderPayment? = payment?.takeIf {
        it.unit == "sat" && (it.amount.toULongOrNull() ?: 0uL) > 0uL && (returnsMoney(owner) || it.status == "requested" && buyer == owner && status != "cancelled")
    }
    /** Everything there is to pay for: each item, and the delivery. */
    val lines: List<OrderItem> get() = items + listOfNotNull(deliveryCost?.item)
    /** The price of one, in the person's own currency when the core converted it. */
    val formattedPrice: String get() = displayPrice?.takeIf { it.amount.isFinite() }?.formatted ?: items.firstOrNull()?.displayPrice ?: "Negotiable"
    /** What stands beside the order. A price that was open is what they agreed on, once that is known. */
    val headline: String get() {
        lines.singleOrNull()?.takeIf { it.price.isBlank() && it.quantity == 1 } ?: return formattedTotal
        payment?.let { paid -> paid.amount.toLongOrNull()?.let { return MarketMoney.whole(it, isTestMint(paid.mint)) } }
        return if (escrowTradeId == null) formattedTotal else protectedPay?.let { MarketMoney.whole(it.sats, isTestMint(it.mint)) }.orEmpty()
    }
    val formattedTotal: String get() {
        lines.singleOrNull()?.let { return if (it.quantity > 1) it.lineDisplayPrice else formattedPrice }
        return itemsTotal ?: if (displayPrice != null) formattedPrice else items.singleOrNull()?.displayPrice ?: "See item prices"
    }
    /** Exchange rates move a little, so only a price in sats is exact. */
    fun isMoreThanAgreed(sats: Long): Boolean {
        val agreed = askSats ?: return false
        return sats > agreed + askingRoom
    }
    fun isLessThanAgreed(sats: Long): Boolean {
        val agreed = askSats ?: return false
        return sats < agreed - askingRoom
    }
    private val askingRoom: Long get() = if (items.all { it.currency.uppercase() in SAT_CURRENCIES }) 0 else ((askSats ?: 0) + 9) / 10
    /** What is asked for now, when the money was sent before the seller changed that. */
    val changedAsk: Long? get() = payment?.takeIf { status != "cancelled" && it.status == "requested" && refunded != null && moneyMessage != null }?.amount?.toLongOrNull()
    /** Why the amount is not what the order comes to, or not what was sent. */
    fun askDiffers(owner: String?, other: String): String? {
        val test = isTestMint(payment?.mint ?: return null)
        changedAsk?.let { MarketMoney.whole(it, test) }?.let { return if (buyer == owner) "$other now asks for $it. You had already sent this." else "You now ask for $it. $other had already sent this." }
        val whole = MarketMoney.whole(wholeSats ?: return null, test)
        return "The order comes to $whole. " + if (buyer == owner) "You are asked for less, and won’t owe the rest." else "You asked for less, so they won’t owe you the rest."
    }
    /** What the asked sats are in the money the order names, when that is another one. */
    val askWorth: String? get() = lines.takeIf { all -> all.any { it.currency.uppercase() !in SAT_CURRENCIES } }?.let(::linesTotal)
    val testPriced: Boolean get() = items.isNotEmpty() && items.all { it.currency.uppercase() in TEST_SAT_CURRENCIES }
    /** What several lines come to, a sum for each currency, when all prices are numbers. */
    val itemsTotal: String? get() = if (lines.size < 2) null else linesTotal(lines)
    val terminal: Boolean get() = status in TERMINAL_STATUSES
    /** A job that was cancelled or paid back is history, unless this person still has something to do. */
    val isOpenJob: Boolean get() = openStep.let { step ->
        step?.yours == true || (!terminal || step != null) && CLOSED_JOB_PREFIXES.none { step?.key?.startsWith(it) == true }
    }
    val title: String get() = items.joinToString { it.title }.ifBlank { "Order" }
    /** The money went back, or is on its way. */
    val isRefunded: Boolean get() = nextStep?.key?.startsWith("refunded") == true || isRefunding
    private val isRefunding: Boolean get() = nextStep?.key?.startsWith("returning") == true
    /** The escrow provider decided who gets the money, and it was the seller. */
    val isDecided: Boolean get() = nextStep?.key?.startsWith("decided") == true
    val statusLabel: String get() = if (isRefunding) "Refunding" else if (isRefunded) "Refunded" else if (isDecided) "Decided" else when(status) { "requested" -> "Requested"; "accepted" -> "Accepted"; "in-transit" -> if (isPickup) "Awaiting collection" else "On the way"; "delivered" -> if (deliveryRequest != null) "Done" else if (isPickup) "Collected" else "Delivered"; "cancelled" -> "Cancelled"; else -> "Updating" }
    /** A courier's job in one line: how far, from where and to where. */
    val trip: String? get() {
        val request = deliveryRequest ?: return null
        if (openStep == null) return null
        return route?.let { listOfNotNull(live?.title?.takeIf { status == "requested" }, request.people, it).joinToString(" · ") }
    }
    /** From where to where a job goes. */
    val route: String? get() {
        val request = deliveryRequest ?: return null
        val from = shipment.stops.firstOrNull()?.address ?: request.pickup.address; val to = shipment.stops.lastOrNull()?.address ?: request.destination.address
        return if (from.isBlank() || to.isBlank()) null else "$from → $to"
    }
    /** The person on the other side of this order. */
    fun other(owner: String) = if (seller == owner) buyer else seller
    fun handlesDelivery(owner: String) = (seller==owner&&deliveryRequest!=null)||shipment.stops.any { it.courierPubkey == owner || seller == owner }
    val courierBooked: Boolean get() = deliveryOrderId != null || pickupAuthorization != null || shipment.stops.any { it.courierPubkey != null }
    fun canBookCourier(owner: String): Boolean {
        if (status !in ACTIVE_STATUSES || deliveryRequest != null || courierBooked) return false
        return when (fulfillment) {
            OrderFulfillment.MERCHANT_DELIVERY.wire -> owner == seller
            null, OrderFulfillment.BUYER_COURIER.wire -> owner == buyer && shipment.stops.firstOrNull()?.address?.isNotBlank() == true
            else -> false
        }
    }
    companion object {
        fun parse(value: JSONObject): MarketOrder {
            val shipment = value.optJSONObject("shipment") ?: JSONObject()
            val stops = shipment.optJSONArray("stops") ?: JSONArray()
            val items = value.optJSONArray("items") ?: JSONArray()
            return MarketOrder(value.getString("id"), value.getString("buyer"), value.getString("seller"),
                (0 until items.length()).map { i -> items.getJSONObject(i).let { OrderItem(it.getString("id"), it.optString("title"), it.optString("price"), it.optString("currency", "EUR"), it.optInt("quantity", 1), it.optString("eventId").takeIf { id -> id.length == 64 }) } },
                value.optString("note"), value.optString("status"), value.optLong("createdAt"), value.optLong("updatedAt"),
                Shipment((0 until stops.length()).map { i -> stops.getJSONObject(i).let { DeliveryStop(it.getString("id"), it.optString("label"), it.optString("address"), coordinates(it.optJSONArray("coordinates")), it.textOrNull("courierPubkey"), it.optString("status", "pending")) } },
                    shipment.textOrNull("trackingUrl"), shipment.optLong("eta").takeIf { it > 0 }),
                value.optBoolean("archived"), value.optString("sync", "queued"), value.textOrNull("role"),
                value.optJSONObject("display_price")?.let {PriceDisplay(it.optDouble("amount"),it.optString("currency"),it.optBoolean("approximate"),it.optBoolean("stale"))},
                value.optJSONObject("payment")?.let {OrderPayment(it.getString("mint"),it.getString("amount"),it.getString("unit"),it.getString("status"))},
                value.optJSONObject("deliveryRequest")?.let {OrderDeliveryRequest.parse(it)},
                value.optJSONObject("pickupAuthorization")?.let {PickupAuthorization(it.getString("courierPubkey"),it.getString("reference"))},value.textOrNull("sourceOrderId"),value.textOrNull("deliveryOrderId"),
                value.textOrNull("escrowTradeId"), value.textOrNull("escrowProvider"), value.textOrNull("display_image"), value.textOrNull("fulfillment"),
                OrderHandoff.parse(value.optJSONArray("handoffs")), value.textOrNull("pickupReceiptRole"),
                value.optJSONObject("pickupReceipt")?.let { PickupReceipt.parse(it) }, PreviousPickupReceipt.parse(value.optJSONArray("previousPickupReceipts")),
                value.optLong("askSats").takeIf { it > 0 }, value.optJSONObject("deliverTo")?.let(OrderDeliveryPlace::parse),
                value.optJSONObject("nextStep")?.let(OrderNextStep::parse), OrderAction.parse(value.optJSONArray("actions")), value.optBoolean("held"), value.textOrNull("pickupCode"), value.textOrNull("codeHint"),
                value.optJSONObject("live")?.let(LiveDelivery::parse), value.textOrNull("shareTo"), value.optBoolean("otherDevice"), value.textOrNull("cancelledBy"),
                DeliveryCost.parse(value.optJSONObject("deliveryCost"), value.optJSONObject("display_delivery")), value.textOrNull("moneyMessage"), value.optInt("takenBack"), value.textOrNull("refunded"),
                value.textOrNull("paymentTitle"), value.optJSONObject("cancelQuestion")?.let(OrderNextStep::parse), value.optJSONObject("archiveQuestion")?.let(OrderNextStep::parse), value.optJSONObject("finishQuestion")?.let(OrderNextStep::parse), value.optLong("agreedSats").takeIf { it > 0 }, value.optBoolean("declined"), value.optLong("wholeSats").takeIf { it > 0 },
                value.optJSONObject("protectedPay")?.let { ProtectedPay(it.getString("mint"), it.getLong("sats")) }, value.textOrNull("courierOwes"), UnsentPayment.parse(value.optJSONArray("unsent")))
        }
        private fun coordinates(value: JSONArray?): List<Double>? = value?.takeIf { it.length() == 2 }?.let { listOf(it.optDouble(0), it.optDouble(1)) }?.takeIf { it.all(Double::isFinite) && kotlin.math.abs(it[0]) <= 180 && kotlin.math.abs(it[1]) <= 90 }
    }
}
internal fun JSONObject.textOrNull(name: String): String? = if (isNull(name)) null else optString(name).takeIf(String::isNotBlank)

private val ORDER_DAY_FMT = DateTimeFormatter.ofPattern("d MMM")
private val ORDER_TIME_FMT = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)
private val CSV_DAY_FMT = DateTimeFormatter.ISO_LOCAL_DATE.withZone(ZoneOffset.UTC)
@Volatile private var cachedOrderFmt: Triple<Locale, DateTimeFormatter, DateTimeFormatter>? = null
private fun orderFormatters(): Pair<DateTimeFormatter, DateTimeFormatter> {
    val locale = Locale.getDefault()
    val current = cachedOrderFmt
    if (current != null && current.first == locale) return current.second to current.third
    val day = ORDER_DAY_FMT.withLocale(locale)
    val time = ORDER_TIME_FMT.withLocale(locale)
    cachedOrderFmt = Triple(locale, day, time)
    return day to time
}

internal fun orderDate(seconds: Long): String = runCatching {
    val (day, time) = orderFormatters()
    Instant.ofEpochSecond(seconds).atZone(ZoneId.systemDefault()).let { day.format(it) + ", " + time.format(it) }
}.getOrDefault("")


/** The lists on the Orders tab. */
enum class OrderList(val label: String) {
    PURCHASES("Purchases"), SALES("Sales"), TRANSPORT("Transport"), ESCROW("Escrow jobs"), ARCHIVED("Archived");
    val history: Boolean get() = this == PURCHASES || this == SALES || this == ARCHIVED
    fun contains(order: MarketOrder, owner: String): Boolean = if (this == ARCHIVED) order.archived else !order.archived && when (this) {
        PURCHASES -> order.buyer == owner
        // A courier's jobs are not among the things they sell.
        SALES -> order.seller == owner && order.deliveryRequest == null
        TRANSPORT -> order.seller == owner && order.deliveryRequest != null || order.shipment.stops.any { it.courierPubkey == owner }
        else -> false
    }
    companion object {
        /** What waits for this person, or else the latest activity. */
        fun first(orders: List<MarketOrder>, owner: String): OrderList {
            val latest = orders.filter { !it.archived }.maxWithOrNull(compareBy({ it.waitsForMe }, { it.updatedAt })) ?: return PURCHASES
            return holding(latest, owner) ?: PURCHASES
        }
        fun holding(order: MarketOrder, owner: String): OrderList? = ORDER_FIRST_TABS.firstOrNull { it.contains(order, owner) }
    }
}

/** History filters, totals and CSV export for the order lists. */
enum class OrderPeriod(val label: String) {
    ALL("All time"), DAYS_30("Last 30 days"), YEAR("This year"), LAST_YEAR("Last year");
    fun includes(createdAt: Long, now: Long = System.currentTimeMillis() / 1000): Boolean {
        val zone = java.time.ZoneId.systemDefault()
        val year = { seconds: Long -> java.time.Instant.ofEpochSecond(seconds).atZone(zone).year }
        return when (this) { ALL -> true; DAYS_30 -> createdAt >= now - 30 * 86400; YEAR -> year(createdAt) == year(now); LAST_YEAR -> year(createdAt) == year(now) - 1 }
    }
}
object OrderHistory {
    /** Totals in each listing's own currency; refunded orders, those nobody accepted and negotiable prices are left out. */
    fun summary(orders: List<MarketOrder>): String {
        val totals = sortedMapOf<String, Double>()
        orders.filter { it.status !in ORDER_SUMMARY_EXCLUDED && !it.isRefunded }.flatMap { it.lines }.forEach { item -> item.price.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { totals[item.currency] = (totals[item.currency] ?: 0.0) + it * item.quantity } }
        return (listOf("${orders.size} ${if (orders.size == 1) "order" else "orders"}") + totals.map { (currency, amount) -> MarketMoney.decimal(amount, 2) + " " + if (!MarketMoney.inSats(currency)) currency else if (currency.uppercase().startsWith("TEST")) "test sats" else "sats" }).joinToString(" · ")
    }
    /** A spreadsheet-safe CSV, one row per item; formula-like text stays text. */
    fun csv(orders: List<MarketOrder>, owner: String, name: (String) -> String): String {
        fun cell(value: String): String {
            val formula = value.firstOrNull()?.let { it in "=+-@\t" } == true
            if (!formula && value.none { it in ",\"\n\r" }) return value
            return "\"" + (if (formula) "'" else "") + value.replace("\"", "\"\"") + "\""
        }
        val rows = mutableListOf(listOf("Date", "Order", "Type", "Item", "Quantity", "Unit price", "Currency", "Total", "Status", "Other person", "Other person ID", "Listing", "Listing revision"))
        for (order in orders) {
            val sale = order.seller == owner; val other = if (sale) order.buyer else order.seller
            for (item in order.lines) {
                val total = item.price.toDoubleOrNull()?.let { java.math.BigDecimal(it * item.quantity).stripTrailingZeros().toPlainString() } ?: ""
                rows.add(listOf(CSV_DAY_FMT.format(java.time.Instant.ofEpochSecond(order.createdAt)), order.id, if (sale) "Sale" else "Purchase", item.title, item.quantity.toString(), item.price, item.currency, total, if (order.isRefunded) "refunded" else order.status, name(other), other, item.id, item.eventId ?: ""))
            }
        }
        return rows.joinToString("\r\n") { row -> row.joinToString(",") { cell(it) } } + "\r\n"
    }
}

/** What is new about an order, whoever wrote it: a courier writes in another conversation than the shop. */
internal fun List<Conversation>.updatesOf(order: String, read: Set<String>): List<String> =
    asSequence().flatMap { it.messages }.filter { it.unread && it.update && it.orderId == order && it.id !in read }.map { it.id }.take(256).toList()
