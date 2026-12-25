package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/** Changes the words and prices of an own listing. Photos, area and dates stay as they are. */
@Composable internal fun ListingEditView(listing: Listing, model: MarketModel, busy: Boolean, close: () -> Unit) = FullPage(close) {
    val cost = listing.deliveryCost?.price.orEmpty()
    var title by remember { mutableStateOf(listing.title) }
    var price by remember { mutableStateOf(listing.price) }
    var delivery by remember { mutableStateOf(cost) }
    var description by remember { mutableStateOf(listing.description) }
    var error by remember { mutableStateOf<String?>(null) }
    // What this page opened with, so that news of the listing never looks like a change made here.
    val first = remember { listing }
    val firstCost = remember { cost }
    // Only what this person changed is sent, so nothing else is rewritten.
    val changes = listOfNotNull(("title" to title).takeIf { title != first.title }, ("price" to price).takeIf { price != first.price },
        ("delivery_cost" to delivery).takeIf { delivery != firstCost }, ("description" to description).takeIf { description != first.description })
    val unit = if (!MarketMoney.inSats(first.currency)) first.currency else if (first.currency.uppercase().startsWith("TEST")) "test sats" else "sats"
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        PageHeader("Edit listing", "Cancel", close)
        MarketField(title, { title = it }, "Title")
        MarketField(price, { price = it }, "${if (first.side == "offer") "Price" else "Budget"} in $unit · optional", keyboard = KeyboardType.Decimal)
        if (first.isGoodsOffer) {
            MarketField(delivery, { delivery = it }, "Delivery cost in $unit · optional", keyboard = KeyboardType.Decimal)
            Text("Leave it empty to agree on it with each buyer. 0 is free.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        MarketField(description, { description = it }, "Description", lines = 4)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        MarketButton("Save changes", Modifier.testTag("saveListing"), enabled = !busy && changes.isNotEmpty() && title.isNotBlank()) {
            error = null
            model.orderCommand(changes.fold(JSONObject().put("type", "edit").put("id", first.id)) { request, (name, value) -> request.put(name, value) }, close) { error = it }
        }
        Text("Orders you already have keep their price.", color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}
