package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

/** Every courier is listed, so a new shop can deliver too. Those used before and people you know come first, whoever just dropped a trip last. */
internal fun couriersFor(order: MarketOrder, state: MarketSnapshot, now: Long = System.currentTimeMillis() / 1000): List<Listing> {
    val dropped = state.used.dropped.toHashSet()
    val couriers = state.used.couriers.toHashSet()
    return state.listings.filter {
        it.side == "offer" && it.status == "active" && (it.expiresAt == null || it.expiresAt > now) && it.author != order.seller && it.author != order.buyer && NativeTransportType.PARCEL.includes(it.tags)
    }.sortedWith(compareBy({ it.author in dropped }, { if (it.author in couriers) 0 else state.people[it.author]?.connection?.distance ?: Int.MAX_VALUE }))
}

/** What somebody typed to book a courier. Nobody types it again when they need another one. */
internal class CourierDraft(order: MarketOrder, state: MarketSnapshot) {
    private val merchant = order.seller == state.publicKey
    private val last = state.orders.courierJob(order)
    var pickup by mutableStateOf(OrderDeliveryPlace("Pickup").startingFrom(last?.deliveryRequest?.pickup.takeIf { merchant }).startingFrom(state.used.pickup.takeIf { merchant }))
    var destination by mutableStateOf(OrderDeliveryPlace("Destination").startingFrom(last?.deliveryRequest?.destination).startingFrom(order.deliverTo.takeIf { merchant }))
    var carried by mutableStateOf(last?.note?.takeIf { it.isNotBlank() } ?: order.items.joinToString { (if (it.quantity > 1) "${it.quantity} × " else "") + it.title }.take(300))
}

@Composable internal fun OrderArrangeDeliveryView(order: MarketOrder, state: MarketSnapshot, model: MarketModel, busy: Boolean, draft: CourierDraft, booked: (String) -> Unit, close: () -> Unit) {
    val merchant = order.seller == state.publicKey
    val merchantStop = order.shipment.stops.firstOrNull()
    val pickup = draft.pickup
    val destination = draft.destination
    val carried = draft.carried
    var selected by remember(order.id) { mutableStateOf<String?>(null) }
    var confirming by remember(order.id) { mutableStateOf(false) }
    var error by remember(order.id) { mutableStateOf<String?>(null) }
    val droppedSet = remember(state.used.dropped) { state.used.dropped.toHashSet() }
    val couriersSet = remember(state.used.couriers) { state.used.couriers.toHashSet() }
    val services = remember(order.id, order.seller, order.buyer, state.listings, state.used, state.people) { couriersFor(order, state) }
    val service = remember(services, selected) { services.firstOrNull { it.id == selected } }
    val allowed = order.canBookCourier(state.publicKey)
    KeepFilter(state, model)
    LaunchedEffect(Unit) { model.filter("", "offer", networkOnly = false) }
    LaunchedEffect(service?.id) { if (service == null) confirming = false }

    if (confirming && service != null) AlertDialog(
        onDismissRequest = { confirming = false },
        title = { Text("Send a private delivery request?") },
        text = { Text("${service.title} · ${service.displayPrice}\nPickup: ${if (merchant) pickup.address else merchantStop?.address.orEmpty()}\nDestination: ${destination.address}${if (carried.isBlank()) "" else "\nThey carry: ${carried.trim()}"}\nOnly this courier sees the addresses.") },
        confirmButton = { TextButton(enabled = !busy && allowed, onClick = {
            confirming = false
            error = null
            val request = JSONObject().put("type", "request_delivery").put("source_order_id", order.id).put("listing_id", service.id).put("destination", destination.json()).put("note", carried.trim().take(500))
            if (merchant) request.put("pickup", pickup.json())
            model.orderCommand(request, onSuccess = { model.state.value.orders.firstOrNull { it.id == order.id }?.deliveryOrderId?.let(booked) ?: close() }, onError = { error = it })
        }) { Text("Send request") } },
        dismissButton = { TextButton(onClick = { confirming = false }) { Text("Cancel") } }
    )

    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        PageHeader("Book a courier", "Cancel", close)
        if (merchant) PrivateDeliveryPlaceField(pickup, placeNear(destination.coordinates)) { draft.pickup = it }
        else merchantStop?.let { stop ->
            Text("Pickup", style = MaterialTheme.typography.titleMedium)
            Text(stop.address)
            if (stop.coordinates != null) ShipmentMapView(JSONObject().put("stops", JSONArray().put(JSONObject().put("id", "pickup").put("label", "Pickup").put("coordinates", JSONArray(stop.coordinates)))).toString(), Modifier.fillMaxWidth().height(180.dp))
        }
        PrivateDeliveryPlaceField(destination, placeNear(if (merchant) pickup.coordinates else merchantStop?.coordinates)) { draft.destination = it }
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedTextField(carried, { draft.carried = it }, Modifier.fillMaxWidth().testTag("courierCarries"), label = { Text("What they carry") }, maxLines = 4, shape = RoundedCornerShape(14.dp))
            Text("Only the courier you choose sees this. Add how big or heavy it is.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        Text("Choose a delivery service", style = MaterialTheme.typography.titleLarge)
        if (services.isEmpty()) {
            Text(if (merchant) "No couriers found yet. You can also deliver it yourself and mark the order as on the way." else "No couriers found yet. Ask the seller to deliver it, or try again later.", color = Muted)
            OutlinedButton(enabled = !busy, onClick = { model.command(JSONObject().put("type", "refresh")) }) { Icon(Icons.Filled.Refresh, null, Modifier.size(18.dp)); Spacer(Modifier.width(7.dp)); Text("Look again") }
        }
        services.forEach { choice -> CourierChoice(choice, state, model, droppedSet, couriersSet, choice.id == selected) { selected = choice.id } }
        Text(if (merchant) "You pay the courier directly. Protected payment doesn’t cover the delivery. Confirm the address with the buyer in your order chat." else "You pay the courier directly. Protected payment doesn’t cover the delivery. The seller receives the courier’s profile and a pickup reference.", color = Muted, style = MaterialTheme.typography.bodySmall)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        // Booked on another device while this form was open.
        if (!allowed) Text(if (order.courierBooked) "This order has a courier already." else "This order can’t get a courier now.", Modifier.testTag("courierBooked"), color = Muted, style = MaterialTheme.typography.bodyMedium)
        MarketButton("Review delivery request", Modifier.testTag("reviewCourierRequest"), enabled = !busy && allowed && service != null) {
            error = runCatching { if (merchant) pickup.json(); destination.json() }.exceptionOrNull()?.let { it.message ?: "Check the pickup and destination." }
            confirming = error == null
        }
    }
}

@Composable private fun CourierChoice(service: Listing, state: MarketSnapshot, model: MarketModel, dropped: Set<String>, couriers: Set<String>, selected: Boolean, choose: () -> Unit) = Surface(
    Modifier.fillMaxWidth().selectable(selected, role = Role.RadioButton, onClick = choose), color = White, shape = RoundedCornerShape(17.dp)
) {
    val connection = state.people[service.author]?.connection
    val (icon, note) = when {
        service.author in dropped -> Icons.Filled.EventBusy to "Couldn’t do it last time"
        service.author in couriers -> Icons.Filled.Verified to "Delivered for you before"
        connection?.distance != null -> Icons.Filled.Group to connection.description
        state.orders.any { it.buyer == state.publicKey && it.seller == service.author && it.deliveryRequest != null } -> Icons.Filled.History to "Asked before"
        else -> Icons.Filled.PersonSearch to "New to you"
    }
    Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(service.title, fontWeight = FontWeight.SemiBold)
            Text(listOf(state.person(service.author).displayName, service.displayPrice).filter(String::isNotBlank).joinToString(" · "), color = Muted, style = MaterialTheme.typography.bodyMedium)
            Row(verticalAlignment = Alignment.CenterVertically) { Icon(icon, null, Modifier.size(15.dp), tint = Muted); Spacer(Modifier.width(5.dp)); Text(note, color = Muted, style = MaterialTheme.typography.bodySmall) }
            if (selected) PersonRating(service.author, model)
        }
        RadioButton(selected, onClick = null)
    }
}
