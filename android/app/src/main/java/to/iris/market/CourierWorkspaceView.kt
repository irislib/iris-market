package to.iris.market

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONObject

enum class CourierSection(val label: String) { WORK("Find work"), JOBS("My jobs"), SERVICE("My service") }

@Composable fun CourierWorkspaceView(state: MarketSnapshot, model: MarketModel, start: CourierSection = CourierSection.WORK, openListing: (Listing) -> Unit,
    openOrder: (String) -> Unit, offerService: (NativeTransportType) -> Unit, close: () -> Unit) {
    val preferences = LocalContext.current.getSharedPreferences("market-display", Context.MODE_PRIVATE)
    var section by remember { mutableStateOf(start) }
    var type by remember { mutableStateOf(NativeTransportType.entries.firstOrNull { it.name == preferences.getString("transport-type", null) } ?: NativeTransportType.PARCEL) }
    var area by remember { mutableStateOf("") }
    var appliedArea by remember { mutableStateOf("") }
    KeepFilter(state, model)
    LaunchedEffect(section) { if (section != CourierSection.JOBS) model.filter("", if (section == CourierSection.SERVICE) "offer" else "request", networkOnly = false) }
    val services = remember(state.listings, state.publicKey) {
        state.activeListings { it.side == "offer" && it.author == state.publicKey && NativeTransportType.classify(it.tags) != null }
    }
    val workRequests = remember(state.listings, state.publicKey, type, appliedArea) {
        state.activeListings { it.side == "request" && it.author != state.publicKey && type.includes(it.tags) && (appliedArea.isBlank() || it.location.contains(appliedArea, ignoreCase = true)) }
    }
    val jobs = remember(state.orders, state.publicKey) {
        state.orders.filter { !it.archived && it.handlesDelivery(state.publicKey) }.sortedWith(compareBy<MarketOrder> { !it.isOpenJob }.thenByDescending { it.updatedAt })
    }
    // Someone who has nothing to manage yet wants the form itself. Known once their own offers are listed.
    var listed by remember { mutableStateOf(false) }
    LaunchedEffect(state.side, state.query) {
        if (listed || state.side != "offer" || state.query.isNotBlank()) return@LaunchedEffect
        listed = true
        if (start == CourierSection.SERVICE && services.isEmpty() && !state.demo) offerService(type)
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 24.dp, end = 24.dp, bottom = 30.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item(key = "header") {
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                PageHeader("Transport", "Done", close)
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CourierSection.entries.forEach { value -> FilterChip(section == value, { section = value }, label = { Text(value.label) }, shape = CircleShape, modifier = Modifier.testTag("transport-${value.name.lowercase()}")) }
                }
            }
        }
        when (section) {
            CourierSection.JOBS -> courierJobItems(jobs, state, openOrder)
            CourierSection.SERVICE -> {
                item(key = "service-controls") {
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        Button({ offerService(type) }, Modifier.fillMaxWidth().heightIn(min = 50.dp).testTag("announceTransport"), enabled = !state.demo, shape = RoundedCornerShape(15.dp)) {
                            Icon(Icons.Filled.AddCircle, null); Spacer(Modifier.width(8.dp)); Text("Offer deliveries or rides")
                        }
                        Text("You choose your area, prices and hours. Exact addresses stay in private orders.", color = Muted, style = MaterialTheme.typography.bodySmall)
                    }
                }
                transportListingItems(services, openListing) {
                    EmptyView("No service listings", "Tell people where and when you can help.", Icons.Filled.Place)
                }
            }
            CourierSection.WORK -> {
                item(key = "work-controls") {
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            NativeTransportType.entries.forEach { choice -> FilterChip(type == choice, { type = choice; preferences.edit().putString("transport-type", choice.name).apply() }, label = { Text(choice.label) }, shape = CircleShape) }
                        }
                        MarketField(area, { area = it.take(160) }, "City or area")
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            OutlinedButton(onClick = { appliedArea = area.trim() }) { Text("Apply") }
                            PlaceSearchButton(OrderDeliveryPlace(area, area)) { place -> if (place.label != "Meeting point") { area = place.label; appliedArea = place.label } }
                        }
                        Text("Public requests · agree on the route and price privately before taking a job.", color = Muted, style = MaterialTheme.typography.bodySmall)
                    }
                }
                transportListingItems(workRequests, openListing) {
                    EmptyView("No matching requests", "Try another area or service type.", Icons.Filled.Place, "Look again") { model.command(JSONObject().put("type", "refresh")) }
                }
            }
        }
        if (state.demo) item(key = "preview-note") {
            Text("Preview stays offline. Sample jobs are not real work.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
    }
}

/** Puts back what Home was showing once a page with its own search closes. */
@Composable internal fun KeepFilter(state: MarketSnapshot, model: MarketModel) {
    val before = remember { state }
    DisposableEffect(Unit) { onDispose { model.filter(before.query, before.side, before.aiSearch, before.networkOnly) } }
}

internal fun MarketSnapshot.activeListings(test: (Listing) -> Boolean): List<Listing> {
    val now = System.currentTimeMillis() / 1000
    return listings.filter { it.status == "active" && (it.expiresAt == null || it.expiresAt > now) && test(it) }.sortedByDescending { it.createdAt }
}

private fun LazyListScope.transportListingItems(listings: List<Listing>, open: (Listing) -> Unit, empty: @Composable () -> Unit) {
    if (listings.isEmpty()) item(key = "transport-empty") { empty() }
    items(listings, key = { it.id }) { listing ->
        Surface(color = White, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth().clickable { open(listing) }) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(listing.title, fontWeight = FontWeight.SemiBold)
                Text(listing.location.ifBlank { "Area not specified" }, color = Muted)
                Text(listing.displayPrice, style = MaterialTheme.typography.titleMedium)
            }
        }
    }
}

private fun LazyListScope.courierJobItems(jobs: List<MarketOrder>, state: MarketSnapshot, open: (String) -> Unit) {
    item(key = "jobs-summary") {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("${jobs.count { it.isOpenJob }} active", color = Muted)
            Text("${jobs.count { it.status == "delivered" }} completed", color = Muted)
        }
    }
    if (jobs.isEmpty()) item(key = "jobs-empty") {
        EmptyView("No jobs yet", "When someone books you, the job appears here. Offer your service, or look under Find work.", Icons.Filled.DirectionsCar)
    }
    // My own jobs say what to do next. For a stop on somebody else’s order, the address is what matters.
    items(jobs, key = { it.id }) { job ->
        if (job.seller == state.publicKey) OrderRow(job, state.people[job.other(state.publicKey)]?.displayName.orEmpty(), true) { open(job.id) }
        else Surface(color = White, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth().clickable { open(job.id) }) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(job.title.ifBlank { "Transport job" }, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                    Text(job.statusLabel, style = MaterialTheme.typography.labelMedium)
                }
                if (!job.terminal) job.shipment.stops.firstOrNull { it.status != "completed" && it.courierPubkey == state.publicKey }?.let { next ->
                    Text(next.label.ifBlank { "Next stop" }, fontWeight = FontWeight.Medium)
                    if (next.address.isNotBlank()) Text(next.address, color = Muted)
                    job.shipment.eta?.let { Text("Expected ${orderDate(it)}", color = Muted, style = MaterialTheme.typography.bodySmall) }
                }
                if (job.sync == "queued") Text("Waiting to send", color = Muted, style = MaterialTheme.typography.bodySmall)
                Text("Open job", color = Forest, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}
