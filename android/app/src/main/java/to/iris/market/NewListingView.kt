package to.iris.market

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/** What the form is opened for. A service is already known, so it asks less. */
data class NewListing(val transport: NativeTransportType? = null, val provider: Boolean = false) {
    val knownService: Boolean get() = provider || transport != null
}

internal val listingCurrencies = listOf("EUR", "USD", "GBP", "SATS", "BTC")
/** The same set as web and iPhone; the core stores each as its lowercase tag. */
private val listingCategories = listOf("Food", "Home", "Clothing", "Electronics", "Services", "Transport", "Work", "Other")

/** Everything someone writes for a listing. It stays on this device until they publish. */
internal class ListingDraft(val kind: NewListing, state: MarketSnapshot) {
    var side by mutableStateOf("offer")
    val files = mutableStateListOf<ListingDraftFile>()
    var title by mutableStateOf(if (kind.provider) "Escrow services" else kind.transport?.serviceTitle.orEmpty())
    /** The name follows the choice until somebody writes their own. */
    fun choose(choice: NativeTransportType) { transport = choice; if (title.isBlank() || NativeTransportType.entries.any { it.serviceTitle == title }) title = choice.serviceTitle }
    var price by mutableStateOf("")
    var currency by mutableStateOf(state.currency.uppercase().takeIf { it in listingCurrencies } ?: "EUR")
    /** Empty leaves it to messages with the buyer, 0 is free. */
    var deliveryCost by mutableStateOf("")
    var description by mutableStateOf("")
    var category by mutableStateOf(if (kind.provider) "Services" else if (kind.transport == null) "Other" else "Transport")
    var transport by mutableStateOf(kind.transport)
    var location by mutableStateOf("")
    /** A point chosen on the map as [longitude, latitude]; published as district-level cells. */
    var mapPoint by mutableStateOf<List<Double>?>(null)
    var serviceAreas by mutableStateOf<String?>(null)
    /** Buyers trust protected listings more, so new ones offer it once a provider is suggested. */
    var protectedPayment by mutableStateOf(state.escrowDefault != null)
    var expiry by mutableStateOf(NativeListingExpiry.QUARTER) // Listings expire after 3 months unless chosen otherwise.
    var imageUrl by mutableStateOf("")
    var bitcoinTrade by mutableStateOf(false)
    var bitcoinAmount by mutableStateOf("")
    var fiatMethod by mutableStateOf("bank_transfer")

    val offer: Boolean get() = side == "offer"
    /** Something here would be a pity to lose. */
    val written: Boolean get() = files.isNotEmpty() || serviceAreas != null || mapPoint != null || (!kind.knownService && title.isNotBlank()) || listOf(description, price, deliveryCost, location, imageUrl).any(String::isNotBlank)
    /** Something a buyer may want brought to them. */
    val delivers: Boolean get() = offer && !bitcoinTrade && !kind.provider && transport == null && category.lowercase() !in setOf("services", "work", "transport")
    val servesArea: Boolean get() = transport != null && category == "Transport"
    /** A named place is enough to be found. Boundaries on the map make it exact. */
    val missingArea: Boolean get() = servesArea && serviceAreas == null && location.isBlank()
    fun escrow(state: MarketSnapshot) = protectedPayment && state.escrowUi && !kind.provider
    fun ready(state: MarketSnapshot): Boolean = title.isNotBlank() && readablePrice(price) && (!delivers || readablePrice(deliveryCost)) && !missingArea &&
        (!escrow(state) || !bitcoinTrade || (bitcoinAmount.toLongOrNull() ?: 0) > 0 && currency != "BTC" && expiry != NativeListingExpiry.NEVER && (price.replace(',', '.').toDoubleOrNull() ?: 0.0) > 0)

    fun json(state: MarketSnapshot): JSONObject {
        val uploads = files.mapNotNull { it.upload }
        val text = (listOf(description.trim()) + uploads.filter { !it.isImage }.map { "[${it.name.filter { c -> c !in "[]" }}](${it.url})\n${it.fileLink}" }).filter(String::isNotEmpty).joinToString("\n\n")
        val photos = listOf(imageUrl.trim()).filter(String::isNotEmpty) + uploads.filter { it.isImage }.map { it.url }
        val tags = (if (category == "Transport") transport?.tags.orEmpty() else emptyList()) + if (kind.provider && state.escrowUi) listOf("escrow-provider") else emptyList()
        return JSONObject().put("title", title.trim()).put("description", text).put("side", side).put("price", price.trim()).put("currency", currency).put("delivery_cost", if (delivers) deliveryCost.trim() else "").put("location", location.trim())
            .put("coordinates", mapPoint?.let(::JSONArray) ?: JSONObject.NULL).put("category", category).put("tags", JSONArray(tags))
            .put("image_url", photos.firstOrNull() ?: JSONObject.NULL).put("photos", JSONArray(photos.drop(1))).apply {
                if (category == "Transport") serviceAreas?.let { put("service_areas", JSONObject(it)) }
                if (escrow(state)) put("escrow", if (bitcoinTrade) JSONObject().put("trade", "bitcoin_fiat").put("sats", bitcoinAmount.toLong()).put("method", fiatMethod) else JSONObject().put("trade", "goods"))
            }
    }
}

/** What is happening while the photos go up and the listing is published, and how to start that. */
private class Publishing(val progress: String?, val problem: String?, val start: () -> Unit, val stop: () -> Unit)

/** Writes and publishes a listing, with a look at it first for whoever wants one. `published` opens the live one, so its seller can look at it and share it. */
@Composable fun PostListing(state: MarketSnapshot, model: MarketModel, busy: Boolean, kind: NewListing = NewListing(), published: (Listing?) -> Unit, close: () -> Unit) {
    val key = state.publicKey to kind
    var draft by remember(key) { mutableStateOf(model.keptListings[key]?.takeIf { it.written } ?: ListingDraft(kind, state)) }
    var resumed by remember(key) { mutableStateOf(draft.written) }
    var reviewing by remember(key) { mutableStateOf(false) }
    SideEffect { model.keptListings[key] = draft }
    val scope = rememberCoroutineScope()
    var progress by remember(key) { mutableStateOf<String?>(null) }
    var problem by remember(key) { mutableStateOf<String?>(null) }
    var uploading by remember(key) { mutableStateOf<Job?>(null) }
    // Nothing leaves this device before this: photos go up first, then the listing that shows them.
    fun publish() {
        if (progress != null) return
        problem = null; progress = "Publishing…"
        val owner = state.publicKey; val sent = draft; val files = sent.files.toList()
        uploading = scope.launch {
            try {
                files.forEachIndexed { index, item ->
                    if (item.upload == null) {
                        progress = if (files.size == 1) "Uploading…" else "Uploading ${index + 1} of ${files.size}…"
                        item.upload = model.uploadMedia(item.file, owner)
                    }
                }
            } catch (e: CancellationException) { progress = null; throw e }
            catch (_: Exception) { progress = null; problem = "Your photos didn’t go through. Check your connection and try again, or publish without them. Your draft is still here."; return@launch }
            progress = "Publishing…"
            model.publishListing(sent.json(state), sent.expiry, { progress = null; problem = it }) { live -> progress = null; draft = ListingDraft(kind, state); model.keptListings.remove(key); published(live) }
        }
    }
    val publishing = Publishing(progress, problem, ::publish) { uploading?.cancel(); progress = null }
    if (reviewing) ListingReview(draft, state, busy, publishing) { publishing.stop(); reviewing = false }
    else ListingForm(draft, state, busy, publishing, { problem = null; reviewing = true }, close, if (!resumed || progress != null) null else ({ draft = ListingDraft(kind, state); resumed = false }))
}

@Composable private fun ListingForm(draft: ListingDraft, state: MarketSnapshot, busy: Boolean, publishing: Publishing, review: () -> Unit, close: () -> Unit, startOver: (() -> Unit)?) {
    var preparing by remember { mutableStateOf(false) }
    var choosingAreas by remember { mutableStateOf(false) }
    if (choosingAreas) ServiceAreaEditor(draft.serviceAreas, { draft.serviceAreas = it }, { choosingAreas = false }) { draft.location = it }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(horizontal = 24.dp).padding(bottom = 30.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        PageHeader(if (draft.kind.knownService) "Your service" else "New listing", "Cancel", close)
        startOver?.let {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("We kept what you wrote.", Modifier.weight(1f), color = Muted, style = MaterialTheme.typography.bodyMedium)
                TextButton(it, Modifier.testTag("listingStartOver")) { Text("Start over") }
            }
        }
        if (!draft.kind.knownService) Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
            listOf("offer" to "Selling", "request" to "Buying").forEach { (value, label) -> FilterChip(draft.side == value, { draft.side = value }, label = { Text(label) }, shape = CircleShape) }
        }
        ListingPhotosField(draft.files, preparing, publishing.progress != null, onHome = draft.offer && !draft.kind.knownService) { preparing = it }
        MarketField(draft.title, { draft.title = it }, "Title")
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Bottom) {
            Box(Modifier.weight(1f)) { MarketField(draft.price, { draft.price = it }, if (draft.offer) "Price · optional" else "Budget · optional", keyboard = KeyboardType.Decimal) }
            Choice(draft.currency, listingCurrencies, { it }, Modifier.width(112.dp).testTag("listingCurrency")) { draft.currency = it }
        }
        PriceHint(draft.price)
        MarketField(draft.description, { draft.description = it }, "Description", lines = 4, hint = when {
            draft.kind.provider -> "How you settle disputes, how fast you answer and what you charge"
            !draft.offer -> "What you need, and anything a seller should know"
            draft.servesArea -> "When you’re available, what you can take and how you charge"
            else -> "Condition, size and anything a buyer should know"
        })
        // Escrow works from anywhere, so it asks for no place.
        if (!draft.kind.provider) ListingPlace(draft, state) { choosingAreas = true }
        if (draft.delivers) Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            MarketField(draft.deliveryCost, { draft.deliveryCost = it }, "Delivery cost · optional", hint = "0 for free delivery", keyboard = KeyboardType.Decimal)
            PriceHint(draft.deliveryCost)
            Text(if (draft.deliveryCost.isBlank()) "Leave it empty to agree on it with each buyer." else "In ${if (draft.currency == "SATS") "sats" else draft.currency}, for the whole order. It is added to the total.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        if (state.escrowUi && !draft.kind.provider) ProtectedPaymentOffer(draft)
        FoldedSection("More options") {
            Choice(draft.expiry, NativeListingExpiry.entries, { it.label }, Modifier.fillMaxWidth().testTag("listingExpiry"), "Expires in") { draft.expiry = it }
            MarketField(draft.imageUrl, { draft.imageUrl = it }, "Photo link", hint = "https://…", keyboard = KeyboardType.Uri)
            if (draft.escrow(state)) ToolSwitch("Trade bitcoin for money", "Set a bitcoin amount and the total price for it.", draft.bitcoinTrade) {
                draft.bitcoinTrade = it
                if (it && draft.expiry == NativeListingExpiry.NEVER) draft.expiry = NativeListingExpiry.WEEK
            }
        }
        if (state.demo) Text("Preview mode: publishing is turned off.", color = Muted, style = MaterialTheme.typography.bodySmall)
        else if (!state.canSign) Text("Sign in with your backup key or a signer app to publish listings.", color = Muted, style = MaterialTheme.typography.bodySmall)
        PublishListing(draft, state, busy || preparing, publishing)
        TextButton(review, Modifier.align(Alignment.CenterHorizontally).testTag("reviewListing"), enabled = !preparing && publishing.progress == null && draft.ready(state)) { Text("Preview") }
        if (draft.missingArea) Text("Say where you work first: a city, or an area on the map.", Modifier.align(Alignment.CenterHorizontally), color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}

/** Who will see the listing, what goes on while it is sent, and the one button that sends it. */
@Composable private fun PublishListing(draft: ListingDraft, state: MarketSnapshot, busy: Boolean, publishing: Publishing) = Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
    Text("Your listing and its photos will be public. Conversations stay private.", color = Muted, style = MaterialTheme.typography.bodySmall)
    // Feeds only show followed accounts, so tell a new poster how people will find them.
    if (!state.demo && state.canSign && state.people[state.publicKey]?.connection?.distance == null)
        Text("People see listings from accounts followed in their network. Until someone follows you, share your listing link with the people you want to reach.", color = Muted, style = MaterialTheme.typography.bodySmall)
    publishing.problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    publishing.progress?.let { Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp); Text(it) } }
    MarketButton("Publish listing", Modifier.testTag("publishListing"), enabled = !state.demo && state.canSign && !busy && publishing.progress == null && draft.ready(state), onClick = publishing.start)
}

private val READABLE_PRICE_REGEX = Regex("""\d+\.?\d*|\.\d+|\d+,(\d{0,2}|\d{4,})|0,\d{3}""")

/** The same prices the market itself reads: `18,50` and `1 200` are fine, but `1,200` is a thousand to some and one to others. */
internal fun readablePrice(text: String): Boolean = text.filterNot(Char::isWhitespace).let { it.isEmpty() || it.length <= 24 && READABLE_PRICE_REGEX.matches(it) }

@Composable private fun PriceHint(price: String) {
    if (!readablePrice(price)) Text("Write the price like 1200 or 18.50", Modifier.testTag("priceHint"), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
}

@Composable private fun ListingPlace(draft: ListingDraft, state: MarketSnapshot, chooseAreas: () -> Unit) = Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    if (!draft.kind.knownService) Choice(draft.category, listingCategories, { it }, Modifier.fillMaxWidth().testTag("listingCategory"), "Category") { draft.category = it }
    if (draft.category == "Transport") {
        Text("Service type", fontWeight = FontWeight.Medium)
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            NativeTransportType.entries.forEach { choice -> FilterChip(draft.transport == choice, { draft.choose(choice) }, label = { Text(choice.label) }, shape = CircleShape) }
            FilterChip(draft.transport == null, { draft.transport = null }, label = { Text("Other transport") }, shape = CircleShape)
        }
    }
    MarketField(draft.location, { draft.location = it }, if (draft.servesArea) "Pickup area" else "Location", hint = if (draft.servesArea) "City or area people see" else "e.g. Lisbon, Portugal")
    if (draft.servesArea) {
        OutlinedButton(chooseAreas, Modifier.fillMaxWidth().testTag("transportServiceAreas"), enabled = !state.demo) {
            Icon(Icons.Filled.Map, null); Spacer(Modifier.width(8.dp)); Text(if (draft.serviceAreas == null) "Choose where you pick up and deliver" else "Edit service areas")
        }
        Text("Search a place, drop a pin, and choose your range. Boundaries become public only when you publish.", color = Muted, style = MaterialTheme.typography.bodySmall)
    } else {
        PlaceSearchButton(OrderDeliveryPlace(draft.location, draft.location, draft.mapPoint), enabled = !state.demo) { place ->
            // Only a place name becomes public words; a typed address or the point never does.
            val name = place.label.trim()
            if (name.isNotEmpty() && name != "Meeting point") draft.location = name
            draft.mapPoint = place.coordinates?.takeIf { it.size == 2 }
        }
        if (draft.mapPoint != null) Row(verticalAlignment = Alignment.CenterVertically) {
            Text("People see an area about 20–40 km across", Modifier.weight(1f), color = Muted, style = MaterialTheme.typography.bodySmall)
            TextButton({ draft.mapPoint = null }) { Text("Remove") }
        }
    }
}

/** What protected payment means for whoever posts this. */
@Composable internal fun ProtectionSwitch(on: Boolean, offer: Boolean, transport: Boolean, change: (Boolean) -> Unit) =
    ToolSwitch("Offer protected payment", when {
        !on -> "Money stays locked until the buyer has the order."
        !offer -> "You lock the money first. The seller gets it when you have your order."
        transport -> "The customer’s money is locked before you start. You approve each job. Someone who books you to deliver an order they sold pays you directly, so you can ask for the money first."
        else -> "The buyer’s money is locked before you hand anything over. You approve each order."
    }, on, change)

@Composable private fun ProtectedPaymentOffer(draft: ListingDraft) = Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    ProtectionSwitch(draft.protectedPayment, draft.offer, draft.servesArea) { draft.protectedPayment = it }
    if (draft.protectedPayment && draft.bitcoinTrade) {
        MarketField(draft.bitcoinAmount, { draft.bitcoinAmount = it }, "Bitcoin amount in sats", keyboard = KeyboardType.Number)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("bank_transfer" to "Bank transfer", "cash" to "Cash in person").forEach { (value, label) -> FilterChip(draft.fiatMethod == value, { draft.fiatMethod = value }, label = { Text(label) }, shape = CircleShape) }
        }
        Text("Enter the total price above and choose when the offer expires.", color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}

/** A value and its short list of alternatives. */
@Composable internal fun <T> Choice(value: T, choices: List<T>, name: (T) -> String, modifier: Modifier, label: String? = null, choose: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        OutlinedButton({ open = true }, Modifier.fillMaxWidth().height(56.dp), shape = RoundedCornerShape(14.dp), contentPadding = PaddingValues(horizontal = 14.dp)) {
            if (label != null) Text(label)
            Spacer(Modifier.weight(1f)); Text(name(value)); Icon(Icons.Filled.ExpandMore, null)
        }
        DropdownMenu(open, { open = false }) { choices.forEach { choice -> DropdownMenuItem({ Text(name(choice)) }, { open = false; choose(choice) }) } }
    }
}

@Composable private fun ListingReview(draft: ListingDraft, state: MarketSnapshot, busy: Boolean, publishing: Publishing, back: () -> Unit) {
    BackHandler(onBack = back)
    val escrow = draft.escrow(state)
    val bitcoin = escrow && draft.bitcoinTrade
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp).padding(bottom = 30.dp).testTag("listingReview"), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        PageHeader("Preview", "Keep editing", back)
        ListingDraftPhotos(draft.files)
        Text(draft.title.trim(), style = MaterialTheme.typography.headlineMedium)
        if (!draft.kind.knownService) ReviewLine("Listing", (if (draft.offer) "Selling" else "Buying") + if (bitcoin) " bitcoin" else "")
        if (draft.description.isNotBlank()) ReviewLine("Description", draft.description.trim())
        ReviewLine(if (bitcoin) "Total fiat price" else if (draft.offer) "Price" else "Budget", if (draft.price.isBlank()) "Negotiable" else "${draft.price.trim()} ${if (draft.currency == "SATS") "sats" else draft.currency}")
        if (draft.delivers && draft.deliveryCost.isNotBlank()) ReviewLine("Delivery", if (draft.deliveryCost.trim().replace(',', '.').toDoubleOrNull() == 0.0) "Free" else "${draft.deliveryCost.trim()} ${if (draft.currency == "SATS") "sats" else draft.currency}")
        if (escrow) ReviewLine("Payment protection", if (bitcoin) "Escrow · ${draft.bitcoinAmount} sats · ${if (draft.fiatMethod == "cash") "Cash in person" else "Bank transfer"}" else "Protected payment offered")
        if (draft.kind.provider && state.escrowUi) ReviewLine("Escrow directory", "People can find you and privately invite you to a job.")
        if (!draft.kind.knownService) ReviewLine("Category", draft.category)
        if (draft.category == "Transport") ReviewLine("Service type", draft.transport?.label ?: "Other transport")
        if (draft.location.isNotBlank()) ReviewLine("Location", draft.location.trim())
        ReviewLine("Expires in", draft.expiry.label)
        if (draft.servesArea) ReviewLine("Service areas", if (draft.serviceAreas == null) "Not drawn on the map" else "Pickup and destination areas selected")
        if (draft.imageUrl.isNotBlank()) Text("Linked photo included")
        PublishListing(draft, state, busy, publishing)
    }
}

@Composable private fun ReviewLine(label: String, value: String) = Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Text(label, color = Muted, style = MaterialTheme.typography.bodySmall)
    SelectionContainer { Text(value) }
}
