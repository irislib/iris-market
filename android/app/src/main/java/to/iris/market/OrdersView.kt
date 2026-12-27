package to.iris.market

import android.content.Intent
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun OrdersView(state: MarketSnapshot, model: MarketModel, busy: Boolean, openTransport: (CourierSection) -> Unit = {}, offerEscrow: () -> Unit = {}, openProfile: (String) -> Unit = {}, opened: String? = null, openOrder: (String) -> Unit) {
    val owner = state.publicKey
    // Someone who only buys or sells never sees escrow jobs. Settings offers the service.
    val showJobs = remember(state.demo, state.escrowUi, state.escrowDefault, state.escrowJobs) {
        !state.demo && (state.escrowUi && state.escrowDefault == null || state.escrowJobs.isNotEmpty())
    }
    val visibleLists = remember(showJobs) { OrderList.entries.filter { it != OrderList.ESCROW || showJobs } }
    val waitingLists = remember(state.orders, state.escrowJobs, owner) {
        val waiting = mutableSetOf<OrderList>()
        if (state.escrowJobs.any { it.needsProvider }) waiting += OrderList.ESCROW
        for (order in state.orders) {
            if (!order.waitsForMe) continue
            if (OrderList.PURCHASES.contains(order, owner)) waiting += OrderList.PURCHASES
            if (OrderList.SALES.contains(order, owner)) waiting += OrderList.SALES
            if (OrderList.TRANSPORT.contains(order, owner)) waiting += OrderList.TRANSPORT
        }
        waiting
    }
    // Open on what waits for this person, or else on the latest activity. A waiting basket keeps Purchases open.
    var tab by remember { mutableStateOf(when {
        state.basket.isNotEmpty() || state.goneFromBasket.isNotEmpty() -> OrderList.PURCHASES
        showJobs && state.escrowJobs.any { it.needsProvider } && state.orders.none { it.waitsForMe } -> OrderList.ESCROW
        else -> OrderList.first(state.orders, owner)
    }) }
    LaunchedEffect(showJobs) { if (!showJobs && tab == OrderList.ESCROW) tab = OrderList.PURCHASES }
    // Closing an order, such as one that was just sent, leaves its list behind it.
    LaunchedEffect(opened) { state.orders.firstOrNull { it.id == opened && !tab.contains(it, owner) }?.let { order -> OrderList.holding(order, owner)?.let { tab = it } } }
    var period by remember { mutableStateOf(OrderPeriod.ALL) }
    val sectionOrders = remember(state.orders, tab, owner) { state.orders.filter { tab.contains(it, owner) }.sortedWith(compareByDescending<MarketOrder> { it.waitsForMe }.thenByDescending { it.updatedAt }) }
    val orders = remember(sectionOrders, tab, period) { if (tab.history) sectionOrders.filter { period.includes(it.createdAt) } else sectionOrders }
    val context = LocalContext.current
    var backupDue by remember(owner) { mutableStateOf(ProfileBackupReminder.due(context, owner)) }
    val canBackUp = rememberCanBackUp(model, owner)
    val sells = remember(state.listings, owner) { state.listings.any { it.author == owner } }
    var offerNotifications by remember(owner) { mutableStateOf(NotificationOffer.due(context, owner)) }
    val pushEnabled by model.pushEnabled.collectAsStateWithLifecycle()
    val basketShown = tab == OrderList.PURCHASES && (state.basket.isNotEmpty() || state.goneFromBasket.isNotEmpty())
    var checkoutSeller by remember { mutableStateOf<String?>(null) }
    var activeEscrowJob by remember(owner) { mutableStateOf<String?>(null) }
    activeEscrowJob?.let { id -> EscrowDialog(model, null, id) { activeEscrowJob = null } }
    checkoutSeller?.let { seller ->
        FullPage({ checkoutSeller = null }) {
            BasketCheckout(seller, state, model, busy, openProfile) { id -> checkoutSeller = null; id?.let(openOrder) }
        }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 22.dp)) {
        val head = @Composable {
            Text("Orders", style = MaterialTheme.typography.headlineMedium, modifier = Modifier.padding(top = 15.dp, bottom = 10.dp))
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                visibleLists.forEach { list ->
                    FilterChip(selected = tab == list, onClick = { tab = list }, label = { Text(list.label) }, shape = CircleShape,
                        trailingIcon = if (tab != list && list in waitingLists) ({ Box(Modifier.size(7.dp).clip(CircleShape).background(Action).semantics { contentDescription = "Waiting for you" }) }) else null)
                }
            }
        }
        // A phone on its side has no room for a fixed heading above the orders.
        val sideways = LocalConfiguration.current.screenHeightDp < 480
        if (!sideways) head()
        // Its own position, so turning the phone doesn't leave the heading scrolled away.
        val position = key(sideways) { rememberLazyListState() }
        LazyColumn(Modifier.weight(1f), position, verticalArrangement = Arrangement.spacedBy(12.dp), contentPadding = PaddingValues(top = if (sideways) 0.dp else 12.dp, bottom = 24.dp)) {
            if (sideways) item(key = "head") { Column { head() } }
            if (tab == OrderList.TRANSPORT && !state.demo) item(key = "transport") {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(onClick = { openTransport(CourierSection.WORK) }, modifier = Modifier.testTag("findTransportWork")) { Icon(Icons.Filled.Search, null, Modifier.size(18.dp)); Spacer(Modifier.width(7.dp)); Text("Find work") }
                    OutlinedButton(onClick = { openTransport(CourierSection.SERVICE) }, modifier = Modifier.testTag("offerDeliveries")) { Icon(Icons.Filled.DirectionsBike, null, Modifier.size(18.dp)); Spacer(Modifier.width(7.dp)); Text(if (remember(state.listings) { state.activeListings { it.side == "offer" && it.author == state.publicKey && NativeTransportType.classify(it.tags) != null }.isNotEmpty() }) "My service" else "Offer deliveries") }
                }
            }
            if (tab != OrderList.ARCHIVED && tab != OrderList.ESCROW && (state.deviceHistory?.asking?.isNotEmpty() == true || state.deviceHistory?.receiving == true || state.serverCopy?.reading == true)) item(key = "devices") { DeviceHistoryCard(state.deviceHistory, model, busy, state.serverCopy?.reading == true) }
            // What somebody is about to order comes before reminders.
            if (basketShown) item(key = "basket") { BasketSection(state, model, busy) { checkoutSeller = it } }
            val ownList = tab != OrderList.ARCHIVED && tab != OrderList.ESCROW
            val offersCopy = ownList && state.serverCopy?.offer == true
            if (offersCopy) item(key = "copy") { ServerCopyOfferCard(model) }
            val reminders = !offersCopy && ownList && state.deviceHistory?.asking.isNullOrEmpty() && (state.orders.isNotEmpty() || sells)
            val offered = reminders && state.orders.isNotEmpty() && offerNotifications && !pushEnabled && !state.demo && !state.profileNameRequired
            if (offered) item(key = "notifications") { NotificationOfferCard(model, state) { offerNotifications = false } }
            if (!offered && reminders && backupDue && canBackUp) item(key = "backup") { ProfileBackupReminderCard(model, owner, state.deviceHistory == null, state.serverCopy?.on == true) { backupDue = ProfileBackupReminder.due(context, owner) } }
            // A few orders need no history tools.
            if (tab.history && sectionOrders.size > 5) item(key = "history") { OrderHistoryTools(period, { period = it }, orders, tab, state) }
            if (tab == OrderList.ESCROW && showJobs) {
                escrowJobsItems(state) { activeEscrowJob = it }
                if (state.escrowUi && !state.offersEscrow) item(key = "offer-escrow") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(enabled = state.canSign && !busy, onClick = offerEscrow) { Text("Offer escrow services") }
                        if (!state.canSign) Text("Use the device holding your profile key to offer escrow services.", color = Muted, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            else if (orders.isEmpty() && sectionOrders.isNotEmpty()) item(key = "period") { EmptyView("No orders in this period", "Choose another period to see earlier orders.", Icons.Filled.CalendarMonth) }
            else if (orders.isEmpty() && !basketShown) item(key = "empty") {
                val elsewhere = state.deviceHistory?.waiting == true && (tab == OrderList.PURCHASES || tab == OrderList.SALES)
                EmptyView(if (tab == OrderList.ARCHIVED) "Nothing archived" else "No ${tab.label.lowercase()} yet", if (elsewhere) "New orders appear here. " + DeviceHistory.ELSEWHERE else when (tab) {
                    OrderList.PURCHASES -> "Your orders appear here."
                    OrderList.SALES -> "Order requests for your listings appear here."
                    OrderList.TRANSPORT -> "Deliver parcels or drive people, with your own prices and hours. Jobs you take appear here."
                    else -> "Finished orders can be kept here."
                }, Icons.Filled.Inventory2)
            }
            items(orders, key = { it.id }) { order -> OrderRow(order, state.people[order.other(state.publicKey)]?.displayName.orEmpty(), order.seller == owner) { openOrder(order.id) } }
        }
    }
}

@Composable private fun OrderHistoryTools(period: OrderPeriod, choose: (OrderPeriod) -> Unit, orders: List<MarketOrder>, tab: OrderList, state: MarketSnapshot) = Column {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var choosing by remember { mutableStateOf(false) }
    var exporting by remember { mutableStateOf(false) }
    val summary = remember(orders) { OrderHistory.summary(orders) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box {
            TextButton(onClick = { choosing = true }, modifier = Modifier.testTag("ordersPeriod")) { Text(period.label); Icon(Icons.Filled.ArrowDropDown, null) }
            DropdownMenu(choosing, { choosing = false }) { OrderPeriod.entries.forEach { value -> DropdownMenuItem({ Text(value.label) }, { choosing = false; choose(value) }) } }
        }
        Spacer(Modifier.weight(1f))
        TextButton(enabled = orders.isNotEmpty() && !exporting, onClick = {
            exporting = true
            val owner = state.publicKey
            val people = state.people
            scope.launch {
                try {
                    val csv = withContext(Dispatchers.Default) { OrderHistory.csv(orders, owner) { key -> people[key]?.displayName ?: "" } }
                    context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/csv").putExtra(Intent.EXTRA_SUBJECT, "${tab.label} — Iris Market").putExtra(Intent.EXTRA_TEXT, csv), "Export CSV"))
                } finally { exporting = false }
            }
        }) { Text("Export CSV") }
    }
    Text(summary, color = Muted, style = MaterialTheme.typography.bodySmall)
}

/** [person] tells two orders for the same thing apart. */
@Composable internal fun OrderRow(order: MarketOrder, person: String, mine: Boolean, open: () -> Unit) = Surface(Modifier.fillMaxWidth().clickable(onClick = open), color = White, shape = RoundedCornerShape(20.dp)) {
    val title = order.title.ifBlank { "Order" }
    // Every job has the same service, so the customer comes first.
    val customer = mine && order.deliveryRequest != null && person.isNotBlank()
    Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(9.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            order.displayImage?.let { OrderThumb(it) }
            Text(if (customer) person else title, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            if (order.items.isNotEmpty()) Text(order.headline, fontWeight = FontWeight.Medium)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(listOf(if (customer) title else person, orderDate(order.createdAt)).filter { it.isNotBlank() }.joinToString(" · "), Modifier.weight(1f), color = Muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (order.escrowTradeId != null) Icon(Icons.Filled.VerifiedUser, "Protected payment", Modifier.padding(end = 4.dp).size(15.dp), tint = Muted)
            Text(order.statusLabel, style = MaterialTheme.typography.labelMedium)
        }
        val step = order.openStep
        order.trip?.let { Text(it, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis) }
        step?.let { NextStepLine(it.title, it.yours) }
        if (order.sync == "queued") Text("Waiting to send", color = Muted, style = MaterialTheme.typography.labelSmall)
    }
}

/** The basket on Purchases: one card per seller, each requested as one order. */
@Composable private fun BasketSection(state: MarketSnapshot, model: MarketModel, busy: Boolean, checkout: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Basket", style = MaterialTheme.typography.titleLarge)
        state.goneFromBasket.forEach { gone ->
            Row(Modifier.fillMaxWidth().testTag("basketGone"), verticalAlignment = Alignment.CenterVertically) {
                Text("${gone.title} is no longer available.", Modifier.weight(1f), color = Muted)
                TextButton(enabled = !busy, onClick = { model.command(JSONObject().put("type", "set_basket_quantity").put("id", gone.id).put("quantity", 0)) }) { Text("Remove") }
            }
        }
        state.basket.forEach { group ->
            Surface(color = White, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    UserRow(state.person(group.seller), "Seller")
                    group.items.forEach { line ->
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(Modifier.fillMaxWidth()) { Text(line.listing.title, Modifier.weight(1f), fontWeight = FontWeight.Medium, maxLines = 2); Text(line.formattedTotal) }
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                val quantity = { value: Int -> model.command(JSONObject().put("type", "set_basket_quantity").put("id", line.listing.id).put("quantity", value.coerceIn(0, 999))) }
                                OutlinedIconButton(enabled = !busy, onClick = { quantity(line.quantity - 1) }) { Icon(if (line.quantity == 1) Icons.Filled.Delete else Icons.Filled.Remove, if (line.quantity == 1) "Remove ${line.listing.title}" else "One fewer ${line.listing.title}") }
                                Text("${line.quantity}", style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { contentDescription = "Quantity ${line.quantity}" })
                                OutlinedIconButton(enabled = !busy && line.quantity < 999, onClick = { quantity(line.quantity + 1) }) { Icon(Icons.Filled.Add, "One more ${line.listing.title}") }
                            }
                        }
                    }
                    group.deliveryCost?.let { Text(it.sentence + ", if the seller brings it", color = Muted, style = MaterialTheme.typography.bodySmall) }
                    if (group.items.size > 1) group.total?.let { total -> HorizontalDivider(color = Line); Row(Modifier.fillMaxWidth()) { Text("Total", Modifier.weight(1f), fontWeight = FontWeight.SemiBold); Text(total.formatted, fontWeight = FontWeight.SemiBold) } }
                    MarketButton("Review order", Modifier.testTag("basketRequestOrder"), enabled = !busy && !state.demo && state.canSign) { checkout(group.seller) }
                }
            }
        }
    }
}

/** The ordered item's photo, loaded like listing photos. */
@Composable private fun OrderThumb(url: String) {
    val cached = MarketPhotoCache.peek(url, 192)
    val photo by produceState<android.graphics.Bitmap?>(cached, url) {
        value = cached
        if (value == null) value = loadPhoto(url, 192)
    }
    Box(Modifier.size(56.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerLow)) {
        photo?.let { Image(remember(it) { it.asImageBitmap() }, null, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Crop) }
    }
}
