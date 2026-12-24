package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

private data class StopDraft(val id: String = UUID.randomUUID().toString(), val label: String = "", val address: String = "", val latitude: String = "", val longitude: String = "", val courier: String = "", val status: String = "pending")
@Composable internal fun RouteEditor(order: MarketOrder, state: MarketSnapshot, model: MarketModel, busy: Boolean, done: () -> Unit) {
    var stops by remember(order.id) { mutableStateOf(order.shipment.stops.map { StopDraft(it.id, it.label, it.address, it.coordinates?.get(1)?.toString() ?: "", it.coordinates?.get(0)?.toString() ?: "", it.courierPubkey ?: "", it.status) }) }
    var tracking by remember(order.id) { mutableStateOf(order.shipment.trackingUrl ?: "") }
    val dateFormat = remember { DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm") }
    var eta by remember(order.id) { mutableStateOf(order.shipment.eta?.let { dateFormat.format(LocalDateTime.ofInstant(java.time.Instant.ofEpochSecond(it), ZoneId.systemDefault())) } ?: "") }
    var error by remember { mutableStateOf<String?>(null) }
    fun replace(index: Int, value: StopDraft) { stops = stops.toMutableList().also { it[index] = value } }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Delivery route", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
            TextButton(onClick = done) { Text("Cancel") }
        }
        stops.forEachIndexed { index, stop -> key(stop.id) {
            Surface(color = White, shape = RoundedCornerShape(18.dp)) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) { Text("Stop ${index + 1}", Modifier.weight(1f), fontWeight = FontWeight.Medium); IconButton(onClick = { stops = stops.filterNot { it.id == stop.id } }) { Icon(Icons.Filled.Close, "Remove stop ${index + 1}") } }
                    MarketField(stop.label, { replace(index, stop.copy(label = it.take(120))) }, "Stop name")
                    MarketField(stop.address, { replace(index, stop.copy(address = it.take(500))) }, "Address", lines = 2)
                    var mapPosition by remember { mutableStateOf(stop.latitude.isNotBlank() || stop.longitude.isNotBlank()) }
                    TextButton(onClick = { mapPosition = !mapPosition }) { Text(if (mapPosition) "Hide map position" else "Add map position") }
                    if (mapPosition) Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(Modifier.weight(1f)) { MarketField(stop.latitude, { replace(index, stop.copy(latitude = it)) }, "Latitude", keyboard = KeyboardType.Decimal) }
                        Box(Modifier.weight(1f)) { MarketField(stop.longitude, { replace(index, stop.copy(longitude = it)) }, "Longitude", keyboard = KeyboardType.Decimal) }
                    }
                    var choose by remember { mutableStateOf(false) }
                    val person = state.people[stop.courier]
                    if (person != null) {
                        UserRow(person, "Courier", 32.dp)
                        TextButton(onClick = { replace(index, stop.copy(courier = "")) }) { Text("Change courier") }
                    } else MarketField(stop.courier, { replace(index, stop.copy(courier = it.trim())) }, "Courier profile · optional", hint = "Paste a public profile")
                    Box {
                        TextButton(onClick = { choose = true }) { Text("Choose a person") }
                        DropdownMenu(expanded = choose, onDismissRequest = { choose = false }) {
                            DropdownMenuItem(text = { Text("I'll handle this stop") }, onClick = { replace(index, stop.copy(courier = state.publicKey)); choose = false })
                            state.people.values.filter { it.author != state.publicKey }.take(80).forEach { candidate -> DropdownMenuItem(text = { UserRow(candidate, size = 28.dp) }, onClick = { replace(index, stop.copy(courier = candidate.author)); choose = false }) }
                        }
                    }
                }
            }
        } }
        if (stops.size < 12) OutlinedButton(onClick = { stops = stops + StopDraft() }) { Icon(Icons.Filled.Add, null); Spacer(Modifier.width(7.dp)); Text("Add stop") }
        MarketField(tracking, { tracking = it }, "Tracking link · optional", keyboard = KeyboardType.Uri)
        MarketField(eta, { eta = it }, "Expected arrival · optional", hint = "YYYY-MM-DD HH:mm")
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button(enabled = !busy, modifier = Modifier.fillMaxWidth(), onClick = {
            try {
                val route = JSONObject().put("stops", JSONArray().apply { stops.forEach { stop ->
                    val point = if (stop.latitude.isBlank() && stop.longitude.isBlank()) null else {
                        val lat = stop.latitude.toDoubleOrNull(); val lon = stop.longitude.toDoubleOrNull()
                        require(lat != null && lon != null && lat.isFinite() && lon.isFinite() && lat in -90.0..90.0 && lon in -180.0..180.0) { "Enter a valid latitude and longitude for each mapped stop." }
                        listOf(lon, lat)
                    }
                    put(DeliveryStop(stop.id, stop.label.trim(), stop.address.trim(), point, stop.courier.trim().ifBlank { null }, stop.status).json())
                } })
                if (tracking.isNotBlank()) {
                    val address = java.net.URI(tracking.trim())
                    require(address.scheme == "https" && address.host != null && address.userInfo == null) { "Use a secure tracking link." }
                    route.put("trackingUrl", address.toString())
                }
                if (eta.isNotBlank()) route.put("eta", LocalDateTime.parse(eta.trim(), dateFormat).atZone(ZoneId.systemDefault()).toEpochSecond())
                error = null
                model.orderCommand(JSONObject().put("type", "update_order").put("order_id", order.id).put("patch", JSONObject().put("shipment", route)), onSuccess = done, onError = { error = it })
            } catch (e: IllegalArgumentException) { error = e.message ?: "Check the delivery details." }
            catch (_: Exception) { error = "Check the delivery details and use YYYY-MM-DD HH:mm for arrival." }
        }) { Text("Save route") }
    }
}

