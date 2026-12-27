package to.iris.market

import android.annotation.SuppressLint
import android.net.Uri
import android.view.ContextThemeWrapper
import android.webkit.*
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import kotlinx.coroutines.*
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import to.iris.market.core.escrowProfileKey

internal data class EscrowCheckout(val quantity: Int, val note: String, val delivery: OrderDeliveryRequest? = null, val resumeOrder: MarketOrder? = null,
    val fulfillment: OrderFulfillment? = null, val deliverTo: OrderDeliveryPlace? = null, val consumeBasket: Boolean = false,
    /** The buyer asked for another provider than the suggested one. */
    val choosesProvider: Boolean = false,
    /** The one this order was sent with before, who said no or never answered. */
    val without: String? = null) {
    fun selection(): JSONObject = JSONObject().put("quantity", quantity).put("note", note).apply {
        if (choosesProvider) put("choose", true)
        putOpt("without", without)
        // Delivery is part of the price when the seller brings the order.
        putOpt("fulfillment", resumeOrder?.fulfillment ?: fulfillment?.wire)
        resumeOrder?.let { put("resume", true); put("provider", it.escrowProvider) }
    }
}
/** What a payment needs that the wallet does not have yet. */
data class MoneyNeeded(val mint: String, val sats: Long)

internal sealed interface EscrowMode {
    data object Page : EscrowMode
    data object Inline : EscrowMode
    /** Carries trades along while no page shows them. */
    data object Background : EscrowMode
    /** Sends one reviewed order with a provider, without showing a page. */
    data class Request(val id: String, val provider: String) : EscrowMode
}
internal class EscrowEvents(val orderCreated: (String) -> Unit = {}, val contact: (String) -> Unit = {}, val wallet: () -> Unit = {}, val addMoney: (MoneyNeeded) -> Unit = {},
    val height: (Double) -> Unit = {}, val show: (top: Double, bottom: Double) -> Unit = { _, _ -> }, val finished: (String?) -> Unit = {}, val sent: () -> Unit = {}, val chooseProvider: () -> Unit = {})

private const val escrowOrigin = "https://escrow.iris.invalid/"
private val assets = mapOf("index.html" to "text/html", "default-provider.js" to "text/javascript", "trade.js" to "text/javascript", "screen.js" to "text/javascript", "native.js" to "text/javascript", "trade.css" to "text/css")

private class TradeBridge(val model: MarketModel, val owner: String, val listing: String?, @Volatile var trade: String?, val checkout: EscrowCheckout?, val mode: EscrowMode, val scope: CoroutineScope) {
    @Volatile var view: WebView? = null
    var revision: Int? = null
    @Volatile var events = EscrowEvents()
    /** The page waits here while somebody chooses photos. */
    var photos: ValueCallback<Array<Uri>>? = null
    @JavascriptInterface fun request(id: Int, raw: String) {
        // Only a photo is this long: 32 MB as text.
        if (id < 1 || raw.length > if (raw.startsWith("{\"method\":\"sendPhoto\"")) 45_000_000 else 350_000) return
        // Parse large envelopes (up to 45 MB), filter records, encode Base64, and quote replies off the Main thread.
        scope.launch(Dispatchers.Default) {
            val (web, url) = withContext(Dispatchers.Main.immediate) { val w = view; w to w?.url }
            if (web == null) return@launch
            val response = JSONObject()
            try {
                check(url == escrowOrigin + "index.html" && model.state.value.publicKey == owner && !model.state.value.demo && permitted) { "Close this trade and reopen it." }
                val envelope = JSONObject(raw)
                response.put("result", call(envelope.getString("method"), envelope.optJSONObject("args") ?: JSONObject()))
            } catch (_: CancellationException) { return@launch }
            catch (e: Exception) { response.put("error", (marketErrorMessage(e) ?: (e as? IllegalStateException)?.message ?: "The trade could not complete this action.").take(300)) }
            val js = "window.escrowAnswer($id,JSON.parse(" + JSONObject.quote(response.toString()) + "));"
            withContext(Dispatchers.Main.immediate) {
                if (view === web && model.state.value.publicKey == owner) web.evaluateJavascript(js, null)
            }
        }
    }
    private suspend fun onMain(action: () -> Unit) = withContext(Dispatchers.Main.immediate) { action() }
    /** The trade belongs to an order already in Orders, which stays usable when the escrow setting is off. */
    private fun linked(id: String?) = id != null && model.state.value.orders.any { it.escrowTradeId == id }
    private val permitted: Boolean get() = model.state.value.let { s -> mode == EscrowMode.Background || s.escrowUi || linked(trade) || s.escrowInvites.any { it.id == trade && it.joined } }
    /** The one trade this page is about, or any trade the background may carry along. */
    private fun covers(id: String?) = id != null && if (mode == EscrowMode.Background) id in model.state.value.unattendedTrades else id == trade
    private suspend fun status(order: MarketOrder, status: String) = model.escrowSend(JSONObject().put("type", "update_order").put("order_id", order.id).put("patch", JSONObject().put("status", status)), owner)

    private suspend fun call(method: String, args: JSONObject): Any {
        val s = model.state.value
        val id = args.optString("trade_id").takeIf(String::isNotEmpty)
        return when (method) {
            "selection" -> JSONObject().putOpt("listing_id", listing).putOpt("trade_id", trade).putOpt("order", checkout?.selection()).apply {
                when (mode) {
                    EscrowMode.Page -> Unit
                    EscrowMode.Inline -> put("inline", true)
                    EscrowMode.Background -> put("background", true)
                    is EscrowMode.Request -> put("request", JSONObject().put("id", mode.id).put("provider", mode.provider))
                }
            }
            "size" -> { val height = args.optDouble("height"); if ((mode == EscrowMode.Inline || mode == EscrowMode.Page) && height in 1.0..20_000.0) onMain { events.height(height) }; true }
            "show" -> {
                val top = args.optDouble("top"); val bottom = args.optDouble("bottom")
                if (mode == EscrowMode.Inline && top >= 0 && bottom > top && bottom < 20_000) onMain { events.show(top, bottom) }
                true
            }
            "requested" -> { check(mode is EscrowMode.Request); onMain { events.finished(args.textOrNull("error")) }; true }
            "trades" -> JSONObject().put("owner", owner).put("ids", JSONArray(if (mode == EscrowMode.Background) s.unattendedTrades else emptyList<String>()))
            // The order page shows the rest.
            "sent" -> { onMain { events.sent() }; true }
            "chooseProvider" -> { onMain { events.chooseProvider() }; true }
            "openWallet" -> {
                val mint = args.textOrNull("mint"); val sats = args.optLong("sats")
                onMain { if (mint != null && sats > 0) events.addMoney(MoneyNeeded(mint, sats)) else events.wallet() }
                true
            }
            "received", "returned" -> {
                val order = s.orders.firstOrNull { it.id == args.optString("id") && owner in listOf(it.buyer, it.seller) && covers(it.escrowTradeId) }
                if (order != null && if (method == "received") order.status in setOf("accepted", "in-transit") else !order.terminal)
                    try { status(order, if (method == "received") "delivered" else "cancelled") } catch (e: CancellationException) { throw e } catch (_: Exception) {}
                true
            }
            "createOrder" -> createOrder(args.getString("trade_id"), args)
            "acceptOrder" -> {
                val order = s.orders.firstOrNull { it.id == args.getString("id") && it.seller == owner }
                check(order != null && trade != null && id == trade && order.escrowProvider == args.getString("provider") &&
                    s.escrowCards.any { it.id == trade && it.matches(order) && it.outcome != "declined" } && order.status in setOf("requested", "accepted", "in-transit")) { "Review the current order and its provider before accepting." }
                if (order.status == "requested") status(order, "accepted")
                true
            }
            "order" -> {
                val order = s.orders.firstOrNull { it.id == args.getString("id") && owner in listOf(it.buyer, it.seller) && it.escrowTradeId != null && it.escrowProvider != null && it.items.isNotEmpty() }
                    ?: error("The linked order has not reached this device yet.")
                JSONObject().put("id", order.id).put("buyer", order.buyer).put("seller", order.seller).put("listing_id", order.items.first().id).put("title", order.items.first().title).put("currency", order.items.first().currency)
                    .put("provider", order.escrowProvider).put("trade_id", order.escrowTradeId).put("status", order.status).put("trip", order.deliveryRequest != null).put("elsewhere", order.otherDevice).put("cancelled_by", order.cancelledBy ?: "").put("declined", order.declined).put("quantity", order.items.first().quantity).putOpt("fulfillment", order.fulfillment)
            }
            "sendPhoto" -> {
                check(covers(id) && mode != EscrowMode.Background)
                val photo = withContext(Dispatchers.Default) { preparePhoto(android.util.Base64.decode(args.getString("data"), android.util.Base64.DEFAULT), "Photo") }
                model.sendPrivatePhoto(photo, args.getInt("number").coerceIn(1, 20), owner)
            }
            "openPhoto" -> {
                check(covers(id) && mode != EscrowMode.Background)
                val bytes = model.openPrivateFile(args.getString("nhash"))
                check(isPhoto(bytes)) { "Not a photo" }
                "data:image/*;base64," + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
            }
            "contact" -> {
                val peer = args.getString("peer")
                check(peer != owner && trade != null && trade == id && s.escrowCards.any { it.id == trade && peer in it.participants }) { "Choose another participant in this trade." }
                model.escrowSend(JSONObject().put("type", "contact").put("author", peer), owner)
                // What was written for everyone goes along, so it isn't sent there by mistake.
                args.textOrNull("text")?.let { text -> onMain { model.addToMessageDraft(NativeMessageDrafts.key(owner, peer, "general"), text) } }
                onMain { events.contact(peer) }
                true
            }
            "context" -> {
                if (trade == null) PaymentMints.check()
                // A payment is locked where this person already has the money.
                val held = if (trade == null) runCatching { held() }.getOrDefault(JSONObject()) else JSONObject()
                val seller = s.listings.firstOrNull { it.id == listing }?.author ?: listing?.substringBefore(':')
                val needsContacts = trade == null && (mode == EscrowMode.Page || mode == EscrowMode.Inline)
                val names = LinkedHashMap<String, String>()
                if (needsContacts) {
                    for ((key, person) in s.people) names[key] = person.displayName
                } else {
                    if (owner.isNotBlank()) names[owner] = s.person(owner).displayName
                    s.escrowDefault?.profile?.takeIf(String::isNotBlank)?.let { names[it] = s.person(it).displayName }
                }
                // Everyone in this trade has a name, also before their profile is known.
                for (card in s.escrowCards) {
                    if (!covers(card.id)) continue
                    for (participant in card.participants) {
                        if (participant.isNotBlank() && names[participant].isNullOrBlank()) names[participant] = s.person(participant).displayName
                    }
                }
                if (!seller.isNullOrBlank() && names[seller].isNullOrBlank()) names[seller] = s.person(seller).displayName
                val contacts = if (needsContacts) {
                    val candidates = LinkedHashMap<String, JSONObject>(names.size + s.conversations.size)
                    for ((key, name) in names) {
                        if (name.isNotBlank()) candidates[key] = JSONObject().put("id", key).put("name", name)
                    }
                    for (c in s.conversations) {
                        candidates[c.id] = JSONObject().put("id", c.id).put("name", names[c.id] ?: c.name).put("contact", true)
                    }
                    JSONArray(candidates.values.toList())
                } else JSONArray()
                JSONObject().put("owner", owner).put("locale", Locale.getDefault().toLanguageTag()).put("enabled", true).put("canProvide", s.canSign).put("allowFunding", s.escrowUi || linked(trade)).put("names", JSONObject(names))
                    .put("defaultProvider", s.escrowDefault?.let { JSONObject().put("profile", it.profile).put("name", it.name).put("notice", it.notice) } ?: JSONObject.NULL)
                    .put("contacts", contacts).put("mints", JSONArray(PaymentMints.all)).put("closed", JSONArray(PaymentMints.closed)).put("held", held)
            }
            "discoverProviders" -> {
                check(s.escrowUi && trade == null && listing != null && args.getString("listing_id") == listing)
                model.escrowSend(JSONObject().put("type", "discover_escrow_providers"), owner)
                JSONObject(model.escrowRead("listing", listing, owner)).optJSONArray("escrow_candidates") ?: JSONArray()
            }
            "profileKey" -> escrowProfileKey(args.getString("value"))
            "words", "keepWords" -> {
                val kept = model.tradeWords; val key = { place: String -> NativeMessageDrafts.key(owner, "trade:" + args.getString("trade_id"), place) }
                if (method == "words") JSONObject().put("wrong", kept[key("wrong")]).put("comment", kept[key("comment")])
                else { for (place in listOf("wrong", "comment")) kept[key(place)] = args.optString(place); true }
            }
            "records" -> {
                check(covers(id))
                val rows = JSONArray(model.escrowRead(method, "", owner))
                JSONArray().apply { for (i in 0 until rows.length()) rows.getJSONObject(i).let { if (it.getJSONObject("step").optString("trade_id") == id) put(it) } }
            }
            "listing" -> JSONObject(model.escrowRead(method, args.getString("id"), owner, args.optBoolean("latest")))
            "price" -> JSONTokener(model.escrowRead(method, args.getString("key"), owner)).nextValue()
            "certificate" -> { check(covers(id)); JSONObject(model.escrowRead(method, args.getString("key"), owner, tradeId = checkNotNull(id))) }
            "send" -> {
                val step = args.getJSONObject("step"); val next = step.getString("trade_id")
                if (mode == EscrowMode.Background) check(covers(next))
                else if (trade == null) { val deal = step.getJSONObject("deal"); check(step.getString("action") == "invite" && deal.getString("listing_id") == listing && deal.getString("taker") == owner) }
                else check(trade == next)
                model.escrowSend(JSONObject().put("type", "send_trade_step").put("peers", args.getJSONArray("peers")).put("step", step).put("operation_id", args.getString("operation_id")), owner)
                if (mode != EscrowMode.Background) trade = next
                true
            }
            "wallet" -> {
                check(covers(id))
                val op = args.getString("op")
                check(op != "fund" || s.escrowUi || linked(id)) { "Enable escrow in Settings before funding this order." }
                check(op !in setOf("fund", "prepare", "cosign", "complete") || s.messagingReady) { "Approve this device for private messages before moving funds." }
                val material = model.walletMaterial(owner)
                // Reuses a short-lived pooled wallet handle under walletGate; yields immediately when a full wallet screen opens.
                EscrowWalletPool.withWallet(material) { wallet -> JSONTokener(wallet.escrow(args.toString())).nextValue() }
            }
            "rate" -> { check(trade != null && id == trade); val rating = args.getInt("rating"); check(rating in 1..5); model.publishReview(args.getString("profile"), rating, "", owner); true }
            else -> error("Unknown trade action.")
        }
    }
    private suspend fun held(): JSONObject {
        val material = model.walletMaterial(owner)
        val balances = EscrowWalletPool.withWallet(material) { JSONObject(it.snapshot(false)).optJSONArray("balances") }
        val held = JSONObject()
        for (i in 0 until (balances?.length() ?: 0)) balances!!.getJSONObject(i).let { if (it.optString("unit") == "sat") held.put(it.getString("mint"), held.optLong(it.getString("mint")) + it.optLong("amount")) }
        return held
    }
    private suspend fun createOrder(id: String, args: JSONObject): String {
        val checkout = checkNotNull(checkout); val provider = args.getString("provider")
        check(model.state.value.escrowUi && listing != null && listing == args.getString("listing_id") && (trade == null || id == trade))
        check(checkout.quantity == args.getInt("quantity") && checkout.note == args.getString("note"))
        val fulfillment = checkout.resumeOrder?.fulfillment ?: checkout.fulfillment?.wire
        val delivery = checkout.delivery?.json()?.toString()
        fun existing() = model.state.value.orders.firstOrNull { it.escrowTradeId == id && it.buyer == owner && it.escrowProvider == provider && it.items.singleOrNull()?.let { item -> item.id == listing && item.quantity == checkout.quantity } == true &&
            it.note == checkout.note && it.fulfillment == fulfillment && runCatching { it.deliveryRequest?.json()?.toString() }.getOrNull() == delivery }
        val previous = existing()
        if (previous == null || checkout.consumeBasket && checkout.resumeOrder == null) {
            check(checkout.resumeOrder == null) { "The order changed. Reopen it to continue." }
            val request = JSONObject().put("type", "request_order").put("listing_id", listing).put("quantity", checkout.quantity).put("note", checkout.note).put("escrow_trade_id", id).put("escrow_provider", provider)
            checkout.delivery?.let { request.put("delivery_request", it.json()) }
            checkout.deliverTo?.let { request.put("deliver_to", it.json()) }
            fulfillment?.let { request.put("fulfillment", it) }
            if (checkout.consumeBasket) request.put("consume_basket", true)
            model.escrowSend(request, owner)
        }
        val order = previous ?: existing() ?: error("Could not save this order.")
        if (checkout.resumeOrder == null) onMain { events.orderCreated(order.id) }
        return order.id
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable private fun EscrowWeb(model: MarketModel, listing: String?, trade: String?, checkout: EscrowCheckout?, mode: EscrowMode, events: EscrowEvents, revision: Int, modifier: Modifier) {
    val scope = rememberCoroutineScope()
    val dark = MaterialTheme.colorScheme.background.luminance() < .5f
    val themeKey = if (mode == EscrowMode.Background || mode is EscrowMode.Request) false else dark
    val pages = remember { WebPages() }
    key(themeKey, pages.current) {
        val bridge = remember { TradeBridge(model, model.state.value.publicKey, listing, trade, checkout, mode, scope) }
        SideEffect { bridge.events = events }
        val choosePhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(4)) { bridge.photos?.onReceiveValue(it.toTypedArray()); bridge.photos = null }
        WebViewLifecycle { bridge.view }
        DisposableEffect(bridge) { onDispose { bridge.view?.let { it.removeJavascriptInterface("IrisNativeEscrow"); it.stopLoading(); it.destroy() }; bridge.view = null } }
        AndroidView(factory = { base ->
            // The page follows the app's own light or dark choice.
            val ctx = ContextThemeWrapper(base, if (dark) android.R.style.Theme_DeviceDefault_NoActionBar else android.R.style.Theme_DeviceDefault_Light_NoActionBar)
            WebView(ctx).apply {
                settings.javaScriptEnabled = true; settings.domStorageEnabled = false; settings.allowFileAccess = false; settings.allowContentAccess = false
                settings.blockNetworkLoads = true; settings.javaScriptCanOpenWindowsAutomatically = false; settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                // The app's own page color shows until the trade is drawn.
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                if (mode == EscrowMode.Inline) { isVerticalScrollBarEnabled = false; isHorizontalScrollBarEnabled = false }
                webViewClient = object : RestartingWebClient(pages) {
                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        // An order request may have gone out already, so it is not simply sent again.
                        if (mode is EscrowMode.Request) { view.destroy(); bridge.view = null; bridge.events.finished("Could not send this order. Try again."); return true }
                        return super.onRenderProcessGone(view, detail)
                    }
                    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true
                    override fun shouldInterceptRequest(view: WebView?, req: WebResourceRequest?): WebResourceResponse? {
                        // An opened photo, handed over by this app.
                        if (req?.url?.scheme == "data") return null
                        val name = req?.url?.toString()?.removePrefix(escrowOrigin)
                        val mime = assets[name]
                        return if (mime != null && req?.url?.toString() == escrowOrigin + name) WebResourceResponse(mime, "UTF-8", ctx.assets.open(name!!))
                        else WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), null)
                    }
                }
                webChromeClient = object : WebChromeClient() {
                    override fun onShowFileChooser(view: WebView?, answer: ValueCallback<Array<Uri>>, wanted: FileChooserParams?): Boolean {
                        bridge.photos?.onReceiveValue(null); bridge.photos = answer
                        return runCatching { choosePhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }.onFailure { bridge.photos = null }.isSuccess
                    }
                }
                addJavascriptInterface(bridge, "IrisNativeEscrow"); bridge.view = this; loadUrl(escrowOrigin + "index.html")
            }
        }, modifier = modifier, update = { if (bridge.revision != revision) { bridge.revision = revision; it.evaluateJavascript("window.escrowRefresh?.()", null) } })
    }
}
/** Pages that only work in the background are nothing to look at or read. */
private val unseen = Modifier.size(1.dp).alpha(.01f).clearAndSetSemantics {}

/** A page in a window of its own shows the clock and battery in a colour that can be read, also after dark mode changes. */
@Composable internal fun PageBars() {
    val view = LocalView.current; val light = Cream.luminance() > .5f
    SideEffect {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        WindowCompat.getInsetsController(window, view).apply { isAppearanceLightStatusBars = light; isAppearanceLightNavigationBars = light }
    }
}
/** A whole-screen page above whatever is open. */
@Composable internal fun FullPage(close: () -> Unit, content: @Composable () -> Unit) = Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
    PageBars()
    Surface(Modifier.fillMaxSize(), color = Cream) { Column(Modifier.fillMaxSize().systemBarsPadding().imePadding()) {
        // It covers the note of the page below it.
        OfflineNote()
        Box(Modifier.fillMaxWidth().weight(1f)) { content() }
    } }
}

/** The private chat and the wallet, which a trade opens on request. */
private class EscrowDestinations {
    var chat by mutableStateOf<String?>(null)
    var wallet by mutableStateOf(false)
    var needed by mutableStateOf<MoneyNeeded?>(null)
    /** The trade looks at the wallet again after one of its pages closes. */
    fun revision(state: MarketSnapshot) = state.escrowPageRevision + if (wallet || needed != null) 1 else 0
}
@Composable private fun EscrowDestinationPages(pages: EscrowDestinations, state: MarketSnapshot, model: MarketModel) {
    DisposableEffect(model) { model.escrowPages++; onDispose { model.escrowPages-- } }
    pages.chat?.let { peer -> FullPage({ pages.chat = null }) {
        val chat = state.conversations.firstOrNull { it.id == peer } ?: Conversation(peer, "Conversation", emptyList())
        ConversationView(chat.copy(messages = chat.messages.filter { it.threadKey == "general" }), state.person(peer), model, false, {}, context = null, accountID = state.publicKey, threadKey = "general", back = { pages.chat = null })
    } }
    if (pages.wallet) FullPage({ pages.wallet = false }) { WalletView(model, state) { pages.wallet = false } }
    pages.needed?.let { needed -> FullPage({ pages.needed = null }) { AddMoneyView(needed, state, model) { pages.needed = null } } }
}

@Composable internal fun EscrowDialog(model: MarketModel, listing: String?, trade: String?, checkout: EscrowCheckout? = null, orderCreated: (String) -> Unit = {}, done: () -> Unit) {
    val state by model.state.collectAsStateWithLifecycle()
    val owner = remember { state.publicKey }
    val pages = remember { EscrowDestinations() }
    LaunchedEffect(state.publicKey) { if (state.publicKey != owner) done() }
    FullPage(done) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.padding(start = 24.dp, end = 12.dp, top = 4.dp)) { PageHeader("Protected payment", "Done", done) }
            // The page takes a moment to load.
            var shown by remember { mutableStateOf(false) }
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                EscrowWeb(model, listing, trade, checkout, EscrowMode.Page, EscrowEvents(orderCreated, { pages.chat = it }, { pages.wallet = true }, { pages.needed = it }, height = { shown = true }, sent = done), pages.revision(state), Modifier.fillMaxSize())
                if (!shown) CircularProgressIndicator()
            }
        }
        EscrowDestinationPages(pages, state, model)
    }
}

/** Heights the panel had before, so opening an order again does not make the page jump. */
private val panelHeights = BoundedLruMap<String, Double>(64)

internal fun clearEscrowPanelHeights() {
    panelHeights.clear()
}

/** The protected payment of an order, on the order page itself. */
@Composable internal fun OrderEscrowSection(order: MarketOrder, state: MarketSnapshot, model: MarketModel, openOrder: (String) -> Unit = {}) {
    /** Sending this order again with another provider, and the order that made. */
    var again by remember(order.id) { mutableStateOf<EscrowCheckout?>(null) }
    var sentAgain by remember(order.id) { mutableStateOf<String?>(null) }
    val pages = remember(order.id) { EscrowDestinations() }
    val known = state.escrowCards.any { it.matches(order) }
    val item = order.items.firstOrNull()
    if (item != null && order.escrowTradeId != null && (known || order.buyer == state.publicKey && order.status != "cancelled" && !order.otherDevice)) key(order.escrowTradeId, known) {
        var height by remember { mutableStateOf<Double?>(null) }
        val reveal = remember { BringIntoViewRequester() }; val scope = rememberCoroutineScope(); val density = LocalDensity.current
        Box(Modifier.fillMaxWidth()) {
            EscrowWeb(model, if (known) null else item.id, order.escrowTradeId, if (known) null else EscrowCheckout(item.quantity, order.note, order.deliveryRequest, order), EscrowMode.Inline,
                EscrowEvents(contact = { pages.chat = it }, wallet = { pages.wallet = true }, addMoney = { pages.needed = it }, height = { height = it; panelHeights.put(order.id, it) },
                    // The page has just grown around it.
                    show = { top, bottom -> scope.launch { delay(150); with(density) { reveal.bringIntoView(Rect(0f, (top - 16).dp.toPx(), 1f, (bottom + 16).dp.toPx())) } } },
                    chooseProvider = {
                        sentAgain = null
                        again = EscrowCheckout(item.quantity, order.note, order.deliveryRequest, null, OrderFulfillment.entries.firstOrNull { it.wire == order.fulfillment }, order.deliverTo, choosesProvider = true, without = order.escrowProvider)
                    }),
                pages.revision(state), Modifier.fillMaxWidth().height((height ?: panelHeights.get(order.id) ?: 250.0).dp).bringIntoViewRequester(reveal))
            // The panel takes a moment to load. Until then this shows the step the app already knows, unless the page around it does.
            val step = order.nextStep.takeIf { order.pageStep == null }
            if (height == null) Surface(Modifier.fillMaxWidth(), color = Cream, shape = RoundedCornerShape(16.dp), border = BorderStroke(2.dp, Line)) {
                Row(Modifier.padding(17.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(step?.title ?: "Protected payment", fontSize = 19.sp, fontWeight = FontWeight.Bold); step?.let { Text(it.detail, color = Muted) }
                    }
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                }
            }
        }
    } else if (order.status != "cancelled" && order.otherDevice) {
        // Only the device that sent this order may finish sending it. Another one would order, and pay, twice.
        val buyer = order.buyer == state.publicKey
        Surface(Modifier.fillMaxWidth(), color = Cream, shape = RoundedCornerShape(16.dp), border = BorderStroke(2.dp, Line)) {
            Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(if (buyer) "You ordered this on another device" else "You accepted this on another device", fontSize = 19.sp, fontWeight = FontWeight.Bold)
                Text(if (buyer) "Open Iris Market there to pay, release the money or get help. If it was paid, the money is still locked." else "Open Iris Market there to see whether the money is locked, and to collect it.")
                Text("Don’t have that device anymore? The ${if (buyer) "seller" else "buyer"} and the escrow provider can still settle it together.", color = Muted)
                order.escrowProvider?.let { provider -> OutlinedButton(onClick = { pages.chat = provider }) { Text("Message escrow provider") } }
            }
        }
    } else if (order.status != "cancelled") Text("The payment details are on their way from the buyer.", color = Muted, style = MaterialTheme.typography.bodyMedium)
    again?.let { checkout -> EscrowDialog(model, item?.id, null, checkout, orderCreated = { id ->
        if (sentAgain == null) {
            sentAgain = id
            // The new order takes the place of this one.
            if (model.state.value.orders.firstOrNull { it.id == order.id }?.actions?.any { it.id == "cancel" } == true) model.updateOrder(order.id, JSONObject().put("status", "cancelled")) {}
        }
    }) { again = null; sentAgain?.let(openOrder) } }
    EscrowDestinationPages(pages, state, model)
}

/** Sends a reviewed order with the suggested provider in one step, without another page. */
@Composable internal fun EscrowOrderRequest(model: MarketModel, listing: String, provider: String, tradeId: String, checkout: EscrowCheckout, onOrder: (String) -> Unit, onFinish: (String?) -> Unit) =
    EscrowWeb(model, listing, null, checkout, EscrowMode.Request(tradeId, provider), EscrowEvents(orderCreated = onOrder, finished = onFinish), 0, unseen)

/** Carries protected payments along while no page shows them, so nobody waits for someone to reopen an order. */
@Composable internal fun EscrowBackground(state: MarketSnapshot, model: MarketModel) {
    val phase by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    if (phase.isAtLeast(Lifecycle.State.RESUMED) && model.escrowPages == 0 && state.unattendedTrades.isNotEmpty()) key(state.publicKey) {
        EscrowWeb(model, null, null, null, EscrowMode.Background, EscrowEvents(), state.escrowPageRevision, unseen)
    }
}
