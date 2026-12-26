package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.Alignment
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/** Changes the words and prices of an own listing, and can add protected payment. Photos, area and dates stay as they are. */
@Composable internal fun ListingEditView(listing: Listing, model: MarketModel, busy: Boolean, saved: () -> Unit, close: () -> Unit) = FullPage(close) {
    val cost = listing.deliveryCost?.price.orEmpty()
    var title by remember { mutableStateOf(listing.title) }
    var price by remember { mutableStateOf(listing.price) }
    // Without any amount yet, it starts in the seller's own currency.
    val firstCurrency = remember { knownCurrency(model.state.value.currency).takeIf { listing.price.isBlank() && cost.isBlank() && it in listingCurrencies } ?: knownCurrency(listing.currency) }
    var currency by remember { mutableStateOf(firstCurrency) }
    var delivery by remember { mutableStateOf(cost) }
    var description by remember { mutableStateOf(listing.description) }
    var protect by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // What this page opened with, so that news of the listing never looks like a change made here.
    val first = remember { listing }
    val firstCost = remember { cost }
    // Only what this person changed is sent, so nothing else is rewritten.
    val changes = listOfNotNull(("title" to title).takeIf { title != first.title }, ("price" to price).takeIf { price != first.price },
        ("currency" to currency).takeIf { currency != knownCurrency(first.currency) && (price.isNotBlank() || delivery.isNotBlank()) },
        ("delivery_cost" to delivery).takeIf { delivery != firstCost }, ("description" to description).takeIf { description != first.description }, ("protect" to true).takeIf { protect })
    val currencies = (listOf(firstCurrency) + listingCurrencies).distinct()
    val unit = currencyName(currency)
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        PageHeader("Edit listing", "Cancel", close)
        MarketField(title, { title = it }, "Title")
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Bottom) {
            Box(Modifier.weight(1f)) { MarketField(price, { price = it }, "${if (first.side == "offer") "Price" else "Budget"} · optional", keyboard = KeyboardType.Decimal) }
            Choice(currency, currencies, ::currencyName, Modifier.width(124.dp).testTag("editListingCurrency")) { currency = it }
        }
        if (first.isGoodsOffer) {
            MarketField(delivery, { delivery = it }, "Delivery cost in $unit · optional", keyboard = KeyboardType.Decimal)
            Text("Leave it empty to agree on it with each buyer. 0 is free.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        // It can be added here, never by itself. An escrow provider's own listing is not something to buy.
        if (first.escrow == null && "escrow-provider" !in first.tags && model.state.value.escrowUi)
            ProtectionSwitch(protect, first.side == "offer", first.category.equals("transport", true) || NativeTransportType.classify(first.tags) != null) { protect = it }
        MarketField(description, { description = it }, "Description", lines = 4)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        MarketButton("Save changes", Modifier.testTag("saveListing"), enabled = !busy && changes.isNotEmpty() && title.isNotBlank()) {
            error = null
            model.orderCommand(changes.fold(JSONObject().put("type", "edit").put("id", first.id)) { request, (name, value) -> request.put(name, value) }, saved) { error = it }
        }
        Text("Orders you already have keep their price.", color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}

private fun knownCurrency(currency: String) = currency.uppercase().let { if (it == "SAT") "SATS" else it }
private fun currencyName(currency: String) = if (!MarketMoney.inSats(currency)) currency else if (currency.startsWith("TEST")) "test sats" else "sats"
