package to.iris.market

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** The pages an order opens on top of itself. */
private enum class OrderPage { Route, PickupPlace, Courier, Pay, Request, Chat }
/** Only actions this version can carry out are shown. */
private val KNOWN_ACTIONS = setOf("close-listing", "accept", "accept-ask", "ask", "send", "finish", "cancel", "book-courier", "pickup-address", "request-payment", "change-payment", "ask-again", "already-paid", "confirm-payment",
    "confirm-collected", "confirm-here", "collect", "pay", "take-back", "bring-back", "send-back", "message", "message-courier", "find-other", "book-again", "collected", "confirm-handover", "open-delivery", "open-owed", "take-back-owed", "collect-owed", "open-source")
private val ARRIVAL_ACTIVE_STATUSES = setOf("accepted", "in-transit")

/** Delay until the next ETA refresh tick, or null when no active timer should run. */
internal fun arrivalTickDelayMs(eta: Long?, status: String, now: Long): Long? {
    if (eta == null || eta <= 0L || status !in ARRIVAL_ACTIVE_STATUSES) return null
    val remaining = eta - now
    if (remaining <= 0L) return null
    return if (remaining > 3_600L) 60_000L else 15_000L
}

@Composable fun OrderDetail(order: MarketOrder, state: MarketSnapshot, model: MarketModel, busy: Boolean, openProfile: (String) -> Unit, openOrder: (String) -> Unit = {}, findOther: (String) -> Unit = {}, bookAgain: (Listing) -> Unit = {}, close: () -> Unit) {
    val owner = state.publicKey
    val seller = order.seller == owner
    val participant = seller || order.buyer == owner
    val other = if (seller) order.buyer else order.seller
    var page by remember(order.id) { mutableStateOf<OrderPage?>(null) }
    /** The order that a chat is open about: this one, or its courier's job. */
    var chatAbout by remember(order.id) { mutableStateOf(order.id) }
    /** The order somebody pays for: this one, or its courier's job. */
    var paysFor by remember(order.id) { mutableStateOf(order.id) }
    /** Whether that payment only has to be finished. */
    var finishes by remember(order.id) { mutableStateOf(false) }
    var cancelling by remember(order.id) { mutableStateOf(false) }
    var takingDown by remember(order.id) { mutableStateOf(false) }
    var finishing by remember(order.id) { mutableStateOf(false) }
    var archiving by remember(order.id) { mutableStateOf(false) }
    var confirmingPayment by remember(order.id) { mutableStateOf(false) }
    // Money that waits is collected, not confirmed by hand, unless collecting it has failed.
    var uncollected by remember(order.id) { mutableStateOf(false) }
    /** The payment that came back just now. */
    var tookBack by remember(order.id) { mutableStateOf<String?>(null) }
    var error by remember(order.id) { mutableStateOf<String?>(null) }
    val session = remember(owner, order.id) { NativeWalletSession(model, owner) }
    val wallet by session.state.collectAsStateWithLifecycle()
    DisposableEffect(session) { onDispose { session.close() } }
    // An open order shows its updates, also those of a courier, so they are no longer new in Messages either.
    val read = remember(owner, order.id) { mutableSetOf<String>() }
    val peerConversation = remember(state.conversations, other) { state.conversations.firstOrNull { it.id == other } }
    LaunchedEffect(owner, order.id, state.conversations) {
        val ids = state.conversations.updatesOf(order.id, read)
        if (ids.isNotEmpty() && !state.demo) { read += ids; model.markMessagesRead(ids) { if (!it) read -= ids.toSet() } }
    }
    val scope = rememberCoroutineScope()
    var asking by remember(order.id) { mutableStateOf(false) }
    val blocked = busy || state.demo || wallet.busy || asking
    /** Money on the way that is this person's to collect or to take back. */
    val money = remember(order.moneyMessage, state.conversations, other) { order.money(state.conversations, other) }
    // The buyer may have taken the money back since.
    val uncollectedPayment = order.moneyMessage
    // And what a courier sent back, which another device of theirs may have collected.
    val watched = uncollectedPayment ?: order.nextStep?.key?.takeIf { it == "refund-sent" } ?: order.courierOwes
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(order.id, watched) {
        if (watched != null && !state.demo) lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { while (true) { model.checkMoney(order.id); order.courierOwes?.let(model::checkMoney); delay(31_000) } }
    }
    // What went wrong was about the order as it was then.
    val news = remember(peerConversation, order.id) { peerConversation?.messages?.lastOrNull { it.orderId == order.id && it.cashu != null }?.id }
    LaunchedEffect(order.status, order.payment?.status, order.payment?.amount, news) { error = null; session.forgetError() }
    // What the next step has said once must not come back when the step moves on.
    LaunchedEffect(order.nextStep?.gone, wallet.error, wallet.busy) { if (order.nextStep?.gone == true && wallet.error.isNotBlank()) session.forgetError() }
    fun update(patch: JSONObject) { error = null; model.updateOrder(order.id, patch) { error = it } }
    fun command(type: String, done: () -> Unit = {}) { error = null; model.orderCommand(JSONObject().put("type", type).put("order_id", order.id), done) { error = it } }
    fun archive() { error = null; model.orderCommand(JSONObject().put("type", "archive_order").put("order_id", order.id).put("archived", !order.archived), close) { error = it } }
    // What arrived counts, also when another amount was asked for meanwhile: that much goes back if the order is cancelled.
    fun received(paid: CashuPayment?) = order.payment?.let { update(JSONObject().put("payment", JSONObject().put("mint", it.mint).put("amount", paid?.amount ?: it.amount).put("unit", it.unit).put("status", "received"))) }
    fun takeDown() { order.items.firstOrNull()?.let { item -> error = null; model.orderCommand(JSONObject().put("type", "close").put("id", item.id), {}) { error = it } } }
    fun chat(about: MarketOrder = order) { error = null; model.orderCommand(JSONObject().put("type", "contact").put("author", about.other(owner)), { chatAbout = about.id; page = OrderPage.Chat }) { error = it } }
    /** Asks for the agreed price at the usual service, unless that takes no new money now: then the seller chooses. */
    fun ask(sats: Long, accept: Boolean) {
        error = null; asking = true
        val failed = { text: String -> asking = false; error = text }
        fun request() {
            val mint = if (order.testPriced) PaymentMints.play else PaymentMints.preferred
            asking = false
            if (PaymentMints.isClosed(mint)) page = OrderPage.Request else model.updateOrder(order.id, paymentRequest(mint, sats), {}, failed)
        }
        scope.launch {
            PaymentMints.check()
            if (accept) model.updateOrder(order.id, JSONObject().put("status", "accepted"), ::request, failed) else request()
        }
    }
    fun perform(action: OrderAction) {
        when (action.id) {
            "accept" -> update(JSONObject().put("status", "accepted"))
            "accept-ask", "ask" -> order.askSats?.let { ask(it, accept = action.id == "accept-ask") }
            "send" -> update(JSONObject().put("status", "in-transit"))
            "finish" -> if (order.finishQuestion != null) finishing = true else update(JSONObject().put("status", "delivered"))
            "cancel" -> cancelling = true
            "book-courier" -> page = OrderPage.Courier
            "pickup-address" -> page = OrderPage.PickupPlace
            "request-payment", "change-payment" -> page = OrderPage.Request
            // The same again; the core names the payment that never came.
            "ask-again" -> order.payment?.let { due -> session.forgetError(); due.amount.toLongOrNull()?.let { update(paymentRequest(due.mint, it)) } }
            "close-listing" -> takingDown = true
            "already-paid" -> archive()
            "confirm-payment", "confirm-collected" -> confirmingPayment = true
            "confirm-here" -> received(money)
            "collect" -> {
                error = null
                if (money == null) { chatAbout = order.id; page = OrderPage.Chat }
                // Only the seller says that an order is paid. A buyer collects what came back.
                else { uncollected = true; session.run { collect(money.token, money.mint, order.id); withContext(Dispatchers.Main) { uncollected = false; if (seller) received(money) } } }
            }
            "take-back" -> money?.let { error = null; session.run { takeBack(it.token, it.mint); withContext(Dispatchers.Main) { tookBack = it.token } } }
            "bring-back" -> { error = null; session.run { bringBack(order.unsent); withContext(Dispatchers.Main) { tookBack = "" } } }
            "send-back" -> { paysFor = order.id; finishes = action.label.startsWith("Finish"); page = OrderPage.Pay }
            "message" -> chat()
            "book-again", "find-other" -> order.items.firstOrNull()?.takeIf { action.id == "book-again" }?.let { state.latest(it.id) }?.takeIf { it.status == "active" }?.let { model.bookAgain = order.id; bookAgain(it) } ?: findOther((if (order.deliveryRequest?.passengers != null || order.items.firstOrNull()?.let { state.latest(it.id) }?.let { NativeTransportType.classify(it.tags) } == NativeTransportType.PASSENGER) NativeTransportType.PASSENGER else NativeTransportType.PARCEL).searchWord)
            "message-courier" -> state.orders.courierJob(order)?.let(::chat)
            "pay" -> { paysFor = order.id; finishes = action.label.startsWith("Finish"); page = OrderPage.Pay }
            "collected" -> command("acknowledge_order_pickup")
            "confirm-handover" -> command("confirm_order_pickup")
            "open-delivery" -> order.deliveryOrderId?.let(openOrder)
            // Nothing but the payment is left to do on that delivery's own page.
            "open-owed" -> state.orders.firstOrNull { it.id == order.courierOwes }?.let { job -> if (job.nextStep?.key == "pay") { paysFor = job.id; finishes = false; page = OrderPage.Pay } else openOrder(job.id) }
            // The delivery whose courier dropped out and still has this person's money.
            "take-back-owed" -> state.orders.firstOrNull { it.id == order.courierOwes }?.money(state.conversations)?.let {
                error = null; session.run { takeBack(it.token, it.mint); withContext(Dispatchers.Main) { tookBack = it.token } }
            }
            "collect-owed" -> state.orders.firstOrNull { it.id == order.courierOwes }?.let { job ->
                job.money(state.conversations)?.let { error = null; session.run { collect(it.token, it.mint, job.id) } }
            }
            "open-source" -> order.sourceOrderId?.let(openOrder)
        }
    }
    val back = { page = null }
    // Going back to look something up keeps what they typed about the courier.
    val courierDraft = remember(order.id) { arrayOfNulls<CourierDraft>(1) }
    BackHandler(page != null, back)
    // Paid again, that money is on its way and no longer back.
    LaunchedEffect(money?.token) { if (money != null && money.token != tookBack) tookBack = null }
    when (page) {
        OrderPage.Chat -> { val about = state.orders.firstOrNull { it.id == chatAbout } ?: order; val person = about.other(owner)
            val c = state.conversations.firstOrNull { it.id == person } ?: Conversation(person, "Conversation", emptyList())
            ConversationView(c.copy(messages = c.messages.filter { it.threadKey == "order:" + about.id }), state.person(person), model, busy, openOrder,
                context = MessageContext.order(about.id), accountID = owner, threadKey = "order:" + about.id, back = back); return }
        OrderPage.Request -> { OrderPaymentRequestView(order, state, model, busy, back); return }
        // A whole page, so that a stray swipe never throws away what they typed.
        OrderPage.Courier -> { val draft = courierDraft[0] ?: CourierDraft(order, state).also { courierDraft[0] = it }
            FullPage(back) { OrderArrangeDeliveryView(order, state, model, busy, draft, booked = { courierDraft[0] = null; back(); openOrder(it) }, close = back) }; return }
        OrderPage.Pay -> { OrderPaymentView(state.orders.firstOrNull { it.id == paysFor } ?: order, state, model, finishes, back); return }
        OrderPage.Route -> { RouteEditor(order, state, model, busy, back); return }
        OrderPage.PickupPlace -> { OrderPickupPlaceView(order, state, model, busy, back); return }
        null -> Unit
    }
    if (confirmingPayment) AlertDialog(onDismissRequest = { confirmingPayment = false }, title = { Text(if (money == null) "Do you have the money?" else "Is this money already in your wallet?") },
        text = { Text(if (money == null) "Confirm only when it is in your hand or in your wallet. The order then counts as paid, and that can’t be undone."
            else "It could not be collected here. Check your wallet first: until you collect it, ${if (order.deliveryRequest != null) "the customer" else "the buyer"} can take it back.") },
        confirmButton = { TextButton(onClick = { confirmingPayment = false; received(money) }) { Text("Yes, I have it") } },
        dismissButton = { TextButton(onClick = { confirmingPayment = false }) { Text("Not yet") } })
    order.archiveQuestion?.takeIf { archiving }?.let { question ->
        AlertDialog(onDismissRequest = { archiving = false }, title = { Text(question.title) }, text = { Text(question.detail) },
            confirmButton = { TextButton(onClick = { archiving = false; archive() }) { Text("Archive anyway") } },
            dismissButton = { TextButton(onClick = { archiving = false }) { Text("Keep order") } })
    }
    order.finishQuestion?.takeIf { finishing }?.let { question ->
        AlertDialog(onDismissRequest = { finishing = false }, title = { Text(question.title) }, text = { Text(question.detail) },
            confirmButton = { TextButton(onClick = { finishing = false; update(JSONObject().put("status", "delivered")) }) { Text("Yes, it’s done") } },
            dismissButton = { TextButton(onClick = { finishing = false }) { Text("Not yet") } })
    }
    if (takingDown) AlertDialog(onDismissRequest = { takingDown = false }, title = { Text("Take the listing down?") },
        text = { Text("People can no longer order it. Orders you already have stay open.") },
        confirmButton = { TextButton(onClick = { takingDown = false; takeDown() }) { Text("Take it down") } },
        dismissButton = { TextButton(onClick = { takingDown = false }) { Text("Cancel") } })
    if (cancelling) {
        val declining = order.status == "requested" && seller
        // An order that was paid asks what happens to the money.
        val paid = order.cancelQuestion
        AlertDialog(onDismissRequest = { cancelling = false },
            title = { Text(paid?.title ?: if (declining) "Decline this request?" else "Cancel this order?") },
            text = paid?.let { { Text(it.detail) } },
            confirmButton = { TextButton(onClick = { cancelling = false; update(JSONObject().put("status", "cancelled")) }) { Text(if (paid != null) "Cancel anyway" else if (declining) "Decline request" else "Cancel order", color = MaterialTheme.colorScheme.error) } },
            dismissButton = { TextButton(onClick = { cancelling = false }) { Text(if (seller && order.deliveryRequest != null && !declining) "Keep the job" else "Keep order") } })
    }

    val leg = order.leg(owner)
    val step = order.pageStep
    val courier = state.orders.firstOrNull { it.id == order.deliveryOrderId }?.seller ?: order.pickupAuthorization?.courierPubkey
    val sharing = state.liveLocationSupported && !confirmingPayment && !cancelling
    // Whoever brings the order themselves shares the way next to their next step.
    val sharesInStep = state.liveLocationSupported && order.shareTo != null && (leg != null || order.shipment.stops.isEmpty())
    /** Buttons that move money say how much. */
    fun label(action: OrderAction): String {
        val due = order.payment?.let { CashuPayment("", it.amount, it.mint, it.unit, "").displayAmount }
        val worth = order.askWorth?.let { " ($it)" }.orEmpty()
        return when (action.id) {
            "collect" -> money?.let { "Collect " + it.displayAmount }
            "take-back" -> money?.let { "Take back " + it.displayAmount }
            "bring-back" -> order.unsent.singleOrNull()?.let { "Take back " + CashuPayment("", it.amount, it.mint, "sat", "").displayAmount }
            // One that was cut off is finished, and says so.
            "send-back" -> due?.takeIf { action.label.startsWith("Send") }?.let { "Send back $it" }
            "pay" -> due?.takeIf { action.label == "Pay" }?.let { "Pay $it" }
            "accept-ask" -> order.askSats?.let { "Accept and ask for " + MarketMoney.whole(it, order.testPriced) + worth }
            "ask" -> order.askSats?.let { "Ask for " + MarketMoney.whole(it, order.testPriced) + worth }
            else -> null
        } ?: action.label
    }
    /** What a person does now: the address, code and buttons that belong to the step. */
    @Composable fun ColumnScope.StepBody() {
        leg?.let { stop ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(stop.address.ifBlank { stop.label }, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                DirectionsButton(stop.address, stop.coordinates)
            }
        }
        order.pickupCode?.let { code ->
            Column {
                Text("Pickup code", style = MaterialTheme.typography.bodySmall, color = Muted)
                SelectionContainer { Text(code, fontSize = 26.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace) }
            }
        }
        order.actions.filter { !it.other && it.id in KNOWN_ACTIONS && !(it.id == "close-listing" && order.status == "delivered") }.forEach { action ->
            MarketButton(label(action), Modifier.testTag("order.${action.id}"), primary = action.primary, enabled = !blocked) { perform(action) }
        }
        if (!state.demo && !order.held && (order.scansPickup || order.currentHandoffs.isNotEmpty())) key(owner, order.id) {
            OrderHandoffActions(order.currentHandoffs, busy, order.scansPickup,
                show = { kind -> requireNotNull(model.orderHandoff(owner, order.id, kind)) },
                verify = { kind, pass -> model.orderHandoff(owner, order.id, kind, pass) })
        }
        if (!order.held) order.codeHint?.let { Text(it, color = Muted, style = MaterialTheme.typography.bodySmall) }
        if (sharesInStep) OrderLocationSharing(order, model, sharing)
    }

    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp).padding(bottom = 30.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(9.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                Text(order.title.ifBlank { "Order" }, Modifier.weight(1f).padding(top = 8.dp), style = MaterialTheme.typography.headlineMedium)
                TextButton(onClick = close) { Text("Done") }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(order.statusLabel, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                Text(orderDate(order.createdAt), color = Muted, style = MaterialTheme.typography.bodyMedium)
            }
        }
        OrderPrices(order)
        // Whoever decides reads what is asked for before the button that accepts it.
        val deciding = seller && order.status == "requested"
        val mapFirst = order.mapFirst(deciding)
        if (mapFirst) order.live?.let { LiveDeliverySection(it, order.shipment.eta) }
        if (deciding && (order.route != null || order.note.isNotBlank())) Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            order.route?.let { Text(listOfNotNull(order.live?.title, it).joinToString(" · "), fontWeight = FontWeight.SemiBold) }
            if (order.note.isNotBlank()) Text(order.note)
        }
        if (step != null) Surface(Modifier.fillMaxWidth(), color = White, shape = RoundedCornerShape(20.dp), border = BorderStroke(if (step.yours) 2.dp else 1.dp, if (step.yours) Action else Line)) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(13.dp)) {
                Text(step.title, Modifier.testTag("orderNextStep"), fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                Text(step.detail, color = Muted, style = MaterialTheme.typography.bodyMedium)
                StepBody()
            }
        }
        if (participant && order.escrowTradeId != null && !state.demo) OrderEscrowSection(order, state, model, openOrder)
        if (step == null) StepBody()
        // Asked once the sale is done, so nobody takes a listing down that has more to sell.
        if (order.status == "delivered" && order.actions.any { it.id == "close-listing" }) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Is ${order.items.firstOrNull()?.title ?: "it"} still for sale?", style = MaterialTheme.typography.titleMedium)
            Text("People can order it until you take the listing down. Orders you already have stay open.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            MarketButton("Take the listing down", Modifier.testTag("order.close-listing"), primary = false, enabled = !blocked) { takeDown() }
        }
        if (order.status == "delivered" && participant && !state.demo) ReviewsView(other, model)
        if (order.sync == "queued") Text("Update saved. Waiting to reach the other people in this order.", color = Muted, style = MaterialTheme.typography.bodySmall)
        if (tookBack != null && money == null) Text("What you took back is in your wallet.", Modifier.testTag("tookBack"), color = Muted, style = MaterialTheme.typography.bodyMedium)
        // The next step says it already when the money is gone.
        (error ?: wallet.error.takeIf { it.isNotBlank() && order.nextStep?.gone != true })?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
        if (order.escrowTradeId == null) order.payment?.let { OrderPaymentSummary(it.copy(amount = order.refunded ?: it.amount), order.paymentTitle ?: "Payment", order.agreedSats, state,
            paid = it.amount.toLongOrNull()?.takeIf { paid -> order.status == "cancelled" && (order.refunded?.toLongOrNull() ?: paid) < paid }?.let { paid -> (if (order.buyer == owner) "You" else "They") + " paid ${MarketMoney.whole(paid, isTestMint(it.mint))}. Payment fees took the rest." },
            differs = order.askDiffers(owner, state.people[order.other(owner)]?.displayName ?: "The other person")) }
        // The time the seller or carrier set. A live position says more.
        if (order.live?.title == null) ArrivalEstimate(order.shipment.eta, order.status)
        if (!mapFirst) order.live?.let { LiveDeliverySection(it, order.shipment.eta) }
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val transport = order.deliveryRequest != null
            Row(Modifier.fillMaxWidth().clickable { openProfile(other) }.padding(vertical = 2.dp)) {
                UserRow(state.person(other), if (other == order.buyer) (if (transport) "Customer" else "Buyer") else order.deliveryRequest?.who ?: "Seller")
            }
            @Composable fun Message(about: MarketOrder) = TextButton(enabled = !blocked, onClick = { chat(about) }) { Icon(Icons.Filled.ChatBubble, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text("Message") }
            if (participant && order.actions.none { it.id == "message" && !it.other }) Message(order)
            courier?.let { id ->
                Row(Modifier.fillMaxWidth().clickable { openProfile(id) }.padding(vertical = 2.dp)) { UserRow(state.person(id), "Courier") }
                // Only whoever booked them can write to them.
                state.orders.courierJob(order)?.takeIf { it.seller == id && order.actions.none { action -> action.id == "message-courier" } }?.let { Message(it) }
            }
        }
        if (order.note.isNotBlank() && !deciding) Text(order.note)
        OrderDelivery(order, state, blocked, booked = courier != null, onOwnLeg = leg != null, openProfile, changePickup = { page = OrderPage.PickupPlace }, editRoute = { page = OrderPage.Route },
            updateStop = { stop, status -> update(JSONObject().put("stopId", stop).put("status", status)) }) { OrderLocationSharing(order, model, sharing) }
        if (!state.demo && !order.held && order.showsPickupReceipt) key(owner, order.id) {
            Column {
                PickupReceiptSection(order, busy) { request -> model.orderHandoffCommand(owner, order.id, request) }
                if (order.previousPickupReceipts.isNotEmpty()) PreviousPickupReceipts(order.previousPickupReceipts, busy) { reference ->
                    requireNotNull(model.orderHandoffCommand(owner, order.id, JSONObject().put("type", "show_pickup_receipt").put("reference", reference)))
                }
            }
        }
        Column {
            order.actions.filter { it.other && it.id in KNOWN_ACTIONS && (it.id != "confirm-collected" || uncollected && !wallet.busy) }.forEach { action ->
                TextButton(enabled = !blocked, onClick = { perform(action) }, modifier = Modifier.testTag("order.${action.id}")) { Text(label(action), color = if (action.id == "cancel" && !blocked) MaterialTheme.colorScheme.error else LocalContentColor.current) }
            }
        }
        if (order.terminal && (order.archived || order.archiveQuestion != null || !order.moneyWaits)) MarketButton(if (order.archived) "Restore order" else "Archive order", enabled = !busy, primary = false, onClick = { if (!order.archived && order.archiveQuestion != null) archiving = true else archive() })
    }
}

/** Quantity, unit price and total stay distinguishable. */
@Composable private fun OrderPrices(order: MarketOrder) {
    val single = order.lines.singleOrNull()
    if (single != null) Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        if (order.headline.isNotEmpty()) Text(order.headline, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
        val detail = if (single.quantity > 1) "${single.quantity} × ${order.formattedPrice} each" else single.displayPrice.takeIf { order.displayPrice != null }
        detail?.let { Text(it, color = Muted, style = MaterialTheme.typography.bodySmall) }
        order.deliveryRequest?.people?.let { Text(it, Modifier.testTag("ridePeople"), fontWeight = FontWeight.Medium) }
    } else Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        order.items.forEach { item -> Row(Modifier.fillMaxWidth()) { Text("${item.quantity} × ${item.title}", Modifier.weight(1f), fontWeight = FontWeight.Medium); Text(item.lineDisplayPrice, style = MaterialTheme.typography.bodyMedium) } }
        order.deliveryCost?.let { Row(Modifier.fillMaxWidth().testTag("orderDeliveryCost")) { Text("Delivery", Modifier.weight(1f), fontWeight = FontWeight.Medium); Text(if (it.free) "Free" else it.item.displayPrice, style = MaterialTheme.typography.bodyMedium) } }
        Row(Modifier.fillMaxWidth()) {
            Text("Total", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            Column(horizontalAlignment = Alignment.End) {
                Text(order.formattedTotal, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                order.itemsTotal?.takeIf { order.displayPrice != null && it != order.formattedPrice }?.let { Text("≈ ${order.formattedPrice}", color = Muted, style = MaterialTheme.typography.bodySmall) }
            }
        }
    }
}

@Composable private fun OrderPaymentSummary(payment: OrderPayment, title: String, agreed: Long?, state: MarketSnapshot, paid: String?, differs: String? = null) = Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
    val test = isTestMint(payment.mint)
    Text(title, Modifier.testTag("orderPaymentTitle"), style = MaterialTheme.typography.titleMedium)
    val shown = displayWalletAmount(payment.amount, payment.mint, state)
    val exact = MarketMoney.whole(payment.amount.toLongOrNull() ?: 0, test)
    Text(shown, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
    Text(listOfNotNull(exact.takeIf { it != shown }, mintLabel(payment.mint)).joinToString(" · "), color = Muted, style = MaterialTheme.typography.bodySmall)
    paid?.let { Text(it, Modifier.testTag("orderRefundLess"), style = MaterialTheme.typography.bodyMedium) }
    agreed?.let { Text("The order comes to " + listOf(displayWalletAmount(it.toString(), payment.mint, state), MarketMoney.whole(it, test)).distinct().joinToString(" · ") + ".", Modifier.testTag("orderAgreed")) }
    differs?.let { Text(it, Modifier.testTag("orderAskDiffers")) }
    if (test) Text("Test money · no bitcoin value", color = Muted, style = MaterialTheme.typography.bodySmall)
}

@Composable private fun LiveDeliverySection(live: LiveDelivery, planned: Long?) = Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
    live.title?.let { title ->
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, Modifier.testTag("orderLiveArrival"), fontSize = 26.sp, fontWeight = FontWeight.SemiBold)
            val detail = listOfNotNull(live.detail?.let { "$it · Estimated from the distance" }, planned?.takeIf { it > System.currentTimeMillis() / 1000 }?.let { "Planned for " + orderDate(it) }).joinToString(" · ")
            if (detail.isNotEmpty()) Text(detail, color = Muted, style = MaterialTheme.typography.bodySmall)
        }
    }
    ShipmentMapView(live.map, Modifier.fillMaxWidth().height(260.dp).clip(RoundedCornerShape(20.dp)))
}

@Composable private fun ArrivalEstimate(eta: Long?, status: String) {
    if (eta == null || eta <= 0L || status !in ARRIVAL_ACTIVE_STATUSES) return
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var now by remember(eta, status) { mutableLongStateOf(System.currentTimeMillis() / 1000) }
    LaunchedEffect(lifecycle, eta, status) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                val current = System.currentTimeMillis() / 1000
                now = current
                val waitMs = arrivalTickDelayMs(eta, status, current) ?: break
                delay(waitMs)
            }
        }
    }
    val estimate = marketArrivalEstimate(eta, status, now) ?: return
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text("Estimated arrival", style = MaterialTheme.typography.bodySmall, color = Muted)
        Text(estimate, style = MaterialTheme.typography.headlineMedium)
        Text(orderDate(eta), style = MaterialTheme.typography.bodySmall, color = Muted)
    }
}

@Composable internal fun DirectionsButton(address: String, coordinates: List<Double>?) {
    val uri = LocalUriHandler.current
    val destination = coordinates?.takeIf { it.size == 2 }?.let { "${it[1]},${it[0]}" } ?: address.trim()
    if (destination.isNotEmpty()) TextButton(onClick = { runCatching { uri.openUri("https://www.google.com/maps/dir/?api=1&destination=${android.net.Uri.encode(destination)}&travelmode=driving") } }) {
        Icon(Icons.Filled.Directions, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Directions")
    }
}

/** Where the order goes, and every stop on the way. */
@Composable private fun OrderDelivery(order: MarketOrder, state: MarketSnapshot, busy: Boolean, booked: Boolean, onOwnLeg: Boolean, openProfile: (String) -> Unit,
    changePickup: () -> Unit, editRoute: () -> Unit, updateStop: (String, String) -> Unit, sharing: @Composable () -> Unit) {
    val owner = state.publicKey
    val seller = order.seller == owner
    val open = order.status == "accepted" || order.status == "in-transit"
    val address = order.pickupAddress
    val uri = LocalUriHandler.current
    @Composable fun Place(title: String, text: String, coordinates: List<Double>?, directions: Boolean) = Column {
        Text(title, style = MaterialTheme.typography.titleMedium)
        SelectionContainer { Text(text) }
        if (directions) DirectionsButton(text, coordinates)
    }
    if ((seller || order.buyer == owner) && !booked) OrderFulfillment.entries.firstOrNull { it.wire == order.fulfillment }?.let { choice ->
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(if (choice == OrderFulfillment.PICKUP) Icons.Filled.Inventory2 else Icons.Filled.LocalShipping, null, Modifier.size(18.dp)); Text(choice.label(order.buyer == owner), style = MaterialTheme.typography.bodyMedium)
        }
    }
    address?.let {
        Place("Pickup address", it.address.ifBlank { it.label }, it.coordinates, directions = order.isPickup && order.buyer == owner && !order.terminal)
        if (seller && order.status == "accepted") TextButton(onClick = changePickup) { Text("Change address") }
    }
    order.deliverTo?.let { Place("Deliver to", it.address, it.coordinates, directions = seller && !booked && !order.terminal) }
    if (order.shipment.stops.isEmpty()) order.deliveryRequest?.let { request ->
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("Requested route", style = MaterialTheme.typography.titleMedium)
            Text("Pickup · " + request.pickup.address); Text("Destination · " + request.destination.address)
        }
    }
    if (address == null) order.shipment.stops.forEachIndexed { index, stop ->
        Surface(color = White, shape = RoundedCornerShape(19.dp)) {
            Column(Modifier.fillMaxWidth().padding(17.dp), verticalArrangement = Arrangement.spacedBy(9.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Surface(color = Mint, shape = CircleShape) { Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
                        if (stop.status == "completed") Icon(Icons.Filled.CheckCircle, "Completed", Modifier.size(18.dp)) else Text("${index + 1}", fontWeight = FontWeight.SemiBold)
                    } }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(stop.label.ifBlank { "Stop ${index + 1}" }, fontWeight = FontWeight.SemiBold)
                        if (stop.address.isNotBlank()) Text(stop.address, color = Muted, style = MaterialTheme.typography.bodyMedium)
                        if (!order.terminal || stop.status != "pending") Text(when (stop.status) { "completed" -> "Completed"; "arrived" -> "Arrived"; else -> "Upcoming" }, color = Muted, style = MaterialTheme.typography.labelSmall)
                    }
                }
                stop.courierPubkey?.let { id -> Row(Modifier.clickable { openProfile(id) }) { UserRow(state.person(id), order.deliveryRequest?.who ?: "Courier", 30.dp) } }
                if (!onOwnLeg && open && stop.status != "completed" && (seller || stop.courierPubkey == owner)) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(enabled = !busy, onClick = { updateStop(stop.id, if (stop.status == "pending") "arrived" else "completed") }) {
                        Text(if (stop.status == "pending") "Mark arrived" else if (index == order.shipment.stops.lastIndex) "Complete delivery" else "Complete stop")
                    }
                    DirectionsButton(stop.address, stop.coordinates)
                }
            }
        }
    }
    order.shipment.trackingUrl?.takeIf { it.startsWith("https://") }?.let { tracking ->
        TextButton(onClick = { runCatching { uri.openUri(tracking) } }) { Icon(Icons.Filled.OpenInNew, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text("Track delivery") }
    }
    if (seller && open && !booked && !onOwnLeg && address == null && order.actions.none { it.id == "pickup-address" })
        TextButton(enabled = !busy, onClick = editRoute, modifier = Modifier.testTag("editOrderDelivery")) { Text(if (order.shipment.stops.isEmpty() && order.shipment.trackingUrl == null) "Add delivery details or tracking" else "Edit route") }
    if (!onOwnLeg && order.shareTo != null && order.shipment.stops.isNotEmpty() && state.liveLocationSupported) sharing()
}

/** Where the buyer or their courier picks the order up. */
@Composable private fun OrderPickupPlaceView(order: MarketOrder, state: MarketSnapshot, model: MarketModel, busy: Boolean, close: () -> Unit) {
    val current = order.shipment.stops.firstOrNull()
    var place by remember(order.id) { mutableStateOf(OrderDeliveryPlace("Pickup address", current?.address.orEmpty(), current?.coordinates).startingFrom(state.used.pickup)) }
    var error by remember { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        PageHeader("Pickup address", "Cancel", close)
        PrivateDeliveryPlaceField(place, placeNear(state.used.pickup?.coordinates)) { place = it }
        Text("Only ${if (order.isPickup) "the buyer sees" else "the buyer and their courier see"} this. Add opening hours or directions to the same line.", color = Muted, style = MaterialTheme.typography.bodyMedium)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        MarketButton("Save address", Modifier.testTag("savePickupAddress"), enabled = !busy && !state.demo && place.address.isNotBlank()) {
            error = null
            runCatching {
                val stop = place.json().put("id", current?.id ?: "pickup").put("label", "Pickup").put("status", current?.status ?: "pending")
                JSONObject().put("shipment", JSONObject().put("stops", JSONArray().put(stop)).putOpt("eta", order.shipment.eta).putOpt("trackingUrl", order.shipment.trackingUrl))
            }.onSuccess { model.updateOrder(order.id, it, close) { message -> error = message } }.onFailure { error = it.message ?: "Check the address." }
        }
    }
}
