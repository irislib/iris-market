package to.iris.market

import android.app.ActivityManager
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.res.Configuration
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import to.iris.market.core.MarketApp
import to.iris.market.core.generateSecretKey
import to.iris.market.core.MarketDeviceLink
import to.iris.market.core.looksLikeRecoveryWords
import to.iris.market.core.profileSecretFromWords
import to.iris.market.core.publicKeyForSecret
import to.iris.market.core.readRecoveryWords
import to.iris.market.core.recoveryWalletSeed
import to.iris.market.core.seedNewProfileRelays
import to.iris.market.core.MarketSignerPairing
import to.iris.market.core.SignerApproval
import to.iris.market.core.registerRemoteIdentityDevice
import to.iris.market.core.registerIdentityDevice
import to.iris.market.core.secretKeyBackup

@Immutable data class ListingSpec(val name: String, val value: String)
@Immutable data class VariationChoice(val listing: Listing, val label: String)
@Immutable data class VariationAxisOption(val value: String, val listingId: String, val selected: Boolean)
@Immutable data class VariationAxis(val name: String, val options: List<VariationAxisOption>)
@Immutable data class ListingVariations(
    val activeId: String,
    val groupId: String,
    val loading: Boolean,
    val choices: List<VariationChoice>,
    val axes: List<VariationAxis>,
) {
    fun listingFor(id: String): Listing? = choices.firstOrNull { it.listing.id == id }?.listing
    companion object {
        fun parse(o: JSONObject): ListingVariations {
            val rawChoices = o.optJSONArray("choices") ?: JSONArray()
            val choices = (0 until minOf(rawChoices.length(), 128)).mapNotNull { i ->
                val item = rawChoices.optJSONObject(i) ?: return@mapNotNull null
                val listing = item.optJSONObject("listing")?.let(Listing::parse) ?: return@mapNotNull null
                VariationChoice(listing, item.optString("label", listing.title))
            }
            val rawAxes = o.optJSONArray("axes") ?: JSONArray()
            val axes = (0 until minOf(rawAxes.length(), 8)).mapNotNull { i ->
                val axis = rawAxes.optJSONObject(i) ?: return@mapNotNull null
                val name = axis.optString("name").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                val rawOptions = axis.optJSONArray("options") ?: JSONArray()
                val options = (0 until minOf(rawOptions.length(), 64)).mapNotNull { j ->
                    val opt = rawOptions.optJSONObject(j) ?: return@mapNotNull null
                    val value = opt.optString("value").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val listingId = opt.optString("listing_id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    VariationAxisOption(value, listingId, opt.optBoolean("selected"))
                }
                if (options.isEmpty()) null else VariationAxis(name, options)
            }
            return ListingVariations(
                activeId = o.optString("active_id"),
                groupId = o.optString("group_id"),
                loading = o.optBoolean("loading"),
                choices = choices,
                axes = axes,
            )
        }
    }
}

@Immutable data class Listing(
    val id: String, val author: String, val title: String, val description: String, val side: String,
    val price: String, val currency: String, val location: String, val category: String,
    val imageUrl: String?, val saved: Boolean, val mine: Boolean, val status: String,
    val delivery: String, val relevance: String?, val relevanceShow: Boolean?, val coordinates: List<Double>? = null,
    val serviceAreas: String? = null, val priceDisplay: PriceDisplay? = null, val expiresAt: Long? = null, val tags: List<String> = emptyList(), val createdAt: Long = 0, val directMatch: Boolean = false, val relevanceScore: Double? = null, val relevanceUnavailable: Boolean = false, val escrow: EscrowOffer? = null,
    val eventId: String = "", val externalOrder: ExternalBitcoinOrder? = null,
    val isVariable: Boolean = false, val variationOf: String? = null, val specs: List<ListingSpec> = emptyList(),
    /** More photos, shown after `imageUrl`. */
    val photos: List<String> = emptyList(),
    /** What the seller charges to bring an order. Null means the two of them agree on it. */
    val deliveryCost: DeliveryCost? = null
) {
    val allPhotos: List<String> get() = (listOfNotNull(imageUrl) + photos).distinct()
    /** What the seller asks for, to notice when that changes under somebody who is about to order. */
    val asks: List<String?> get() = listOf(price, currency, deliveryCost?.price, deliveryCost?.currency)
    val variationGroupId: String? get() = variationOf ?: if (isVariable) id else null
    val isBitcoinOffer: Boolean get() = externalOrder != null || escrow?.trade == "bitcoin_fiat"
    val isTransport: Boolean get() = category.trim().equals("transport", ignoreCase = true) || NativeTransportType.classify(tags) != null
    val isGoodsOffer: Boolean get() = side == "offer" && !isBitcoinOffer && !isTransport &&
        (escrow?.trade == "goods" || category.trim().lowercase() !in setOf("services", "service", "work", "digital"))
    /** An order for this can use a protected payment. */
    val offersOrderEscrow: Boolean get() = side == "offer" && !mine && status == "active" && externalOrder == null && escrow?.trade == "goods" &&
        (expiresAt == null || expiresAt > System.currentTimeMillis() / 1000)
    /** What protected payment means for whoever looks at this listing, its owner included. */
    val protection: String? get() = when {
        !mine && !offersOrderEscrow || mine && (status != "active" || externalOrder != null || escrow?.trade != "goods") -> null
        !mine || side == "request" -> "Your money stays locked until ${if (isTransport) "the job is done" else "you have your order"}."
        isTransport -> "The customer’s money is locked before you start."
        else -> "The buyer’s money is locked before you hand anything over."
    }
    val reviewAddress: String get() = if(isBitcoinOffer) id else "30402:" + id
    val matchesSearch: Boolean get() = externalOrder != null || relevanceShow == true
    val justPosted: Boolean get() = mine && createdAt > System.currentTimeMillis() / 1000 - 600
    val localSearchRevision: String by lazy(LazyThreadSafetyMode.PUBLICATION) {
        if (eventId.isNotEmpty()) eventId
        else {
            val content = (listOf(title, description, side, price, currency, location, category) + tags).joinToString("\u0000")
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
            "$id|$createdAt|${digest.joinToString("") { "%02x".format(it) }}"
        }
    }
    /** Location words, or a note that the listing has a map area without words. */
    /** The kind of thing it is, as the listing page names it. */
    val kindLabel: String get() = if (category.trim().equals("transport", ignoreCase = true)) NativeTransportType.classify(tags)?.offer ?: category else category
    /** A trip or a request is as good as the person behind it, so their reviews say more than reviews of the listing. */
    val aboutPerson: Boolean get() = side == "request" || isTransport
    val placeLabel: String get() = location.ifBlank { if (coordinates != null || serviceAreas != null) "On the map" else "" }
    val displayPrice: String get() {
        externalOrder?.let { return it.amounts.joinToString("–") + " " + currency }
        if(isBitcoinOffer) return "$price $currency"
        if (price.isBlank()) return if (side == "request") "Make an offer" else "Negotiable"
        val shown = priceDisplay ?: PriceDisplay(price.toDoubleOrNull() ?: return "$price $currency", currency, false, false)
        return if (!shown.amount.isFinite()) "$price $currency" else if (shown.amount == 0.0) "Free" else shown.formatted
    }
    companion object {
        fun parse(l: JSONObject) = Listing(l.getString("id"), l.optString("author"), l.getString("title"), l.optString("description"),
            l.optString("side", "offer"), l.optString("price"), l.optString("currency", "EUR"),
            l.optString("location"), l.optString("category", "Other"), l.optional("image_url"),
            l.optBoolean("saved"), l.optBoolean("mine"), l.optString("status", "active"),
            l.optString("delivery"), l.optJSONObject("relevance")?.optional("reason"),
            l.optJSONObject("relevance")?.let { decision ->
                if (decision.has("show") && !decision.isNull("show")) decision.optBoolean("show") else null
            }, l.optJSONArray("coordinates")?.let { a -> if (a.length()==2) listOf(a.optDouble(0),a.optDouble(1)).takeIf { values -> values.all { it.isFinite() } } else null },
            l.optJSONObject("service_areas")?.toString()?.takeIf { it.toByteArray(Charsets.UTF_8).size <= 32832 },
            l.optJSONObject("display_price")?.let { d -> PriceDisplay(d.optDouble("amount"),d.optString("currency"),d.optBoolean("approximate"),d.optBoolean("stale")) },
            if(l.has("expires_at")&&!l.isNull("expires_at")) l.getLong("expires_at") else null,
            l.optJSONArray("tags")?.let { a -> (0 until minOf(a.length(),64)).map { a.optString(it) } } ?: emptyList(), l.optLong("created_at"), l.optBoolean("direct_match"),
            l.optJSONObject("relevance")?.optDouble("score")?.takeIf { it.isFinite() && it in 0.0..1.0 }, l.optJSONObject("relevance")?.optBoolean("unavailable") == true, l.optJSONObject("escrow")?.let { offer -> EscrowOffer(offer.optString("trade"),offer.optLong("sats").takeIf { it > 0 },offer.optString("method")) },
            eventId = l.optional("event_id").orEmpty(), externalOrder = l.optJSONObject("external_order")?.let { q ->
                val amounts = q.getJSONArray("amounts")
                ExternalBitcoinOrder(q.getString("platform"), List(amounts.length()) { amounts.getString(it) }, q.getString("methods"), q.getString("link"))
            },
            isVariable = l.optBoolean("is_variable"),
            variationOf = l.optional("variation_of"),
            specs = l.optJSONArray("specs")?.let { a ->
                (0 until minOf(a.length(), 16)).mapNotNull { i ->
                    val s = a.optJSONObject(i) ?: return@mapNotNull null
                    val name = s.optString("name").trim()
                    val value = s.optString("value").trim()
                    if (name.isNotEmpty() && value.isNotEmpty()) ListingSpec(name, value) else null
                }
            } ?: emptyList(),
            photos = l.optJSONArray("photos")?.let { a -> (0 until minOf(a.length(), 7)).map { a.optString(it) }.filter(String::isNotBlank) } ?: emptyList(),
            deliveryCost = DeliveryCost.parse(l.optJSONObject("delivery_cost"), l.optJSONObject("display_delivery")))
    }

}
@Immutable data class ExternalBitcoinOrder(val platform:String, val amounts:List<String>, val methods:String, val link:String)
@Immutable data class EscrowOffer(val trade:String,val sats:Long?,val method:String) {
    val bitcoinTerms: String? get() {
        if(trade!="bitcoin_fiat" || sats==null)return null
        val methodLabel=if(method=="cash") "Cash in person" else "Bank transfer"
        return MarketMoney.amount(sats.toDouble(), "SATS") + " · " + methodLabel
    }
}
@Immutable data class PriceDisplay(val amount: Double, val currency: String, val approximate: Boolean, val stale: Boolean) {
    val formatted: String get() = MarketMoney.amount(amount, currency) + if (stale) " · older rate" else ""
    companion object { fun parse(d: JSONObject) = PriceDisplay(d.optDouble("amount"), d.optString("currency"), d.optBoolean("approximate"), d.optBoolean("stale")) }
}
/** The escrow provider suggested at checkout, once one is configured. */
@Immutable data class EscrowDefault(val profile: String, val name: String, val notice: String) {
    companion object { fun parse(o: JSONObject) = EscrowDefault(o.getString("profile"), o.optString("name"), o.optString("notice")) }
}
/** One basket line: a listing, its count and the line total. */
@Immutable data class BasketLine(val listing: Listing, val quantity: Int, val total: PriceDisplay?) {
    val offersEscrowCheckout: Boolean get() = listing.offersOrderEscrow && !listing.isTransport
    val formattedTotal: String get() = total?.formatted ?: listing.displayPrice
}
/** One seller's basket lines; requesting them makes one order. */
@Immutable data class BasketGroup(val seller: String, val items: List<BasketLine>, val total: PriceDisplay?,
    /** What the seller charges to bring all of it, and the sum with that. */
    val deliveryCost: DeliveryCost? = null, val deliveredTotal: PriceDisplay? = null) {
    val count: Int get() = items.sumOf { it.quantity }
    companion object {
        fun parse(o: JSONObject): BasketGroup {
            val lines = o.optJSONArray("items") ?: JSONArray()
            return BasketGroup(o.getString("seller"), (0 until lines.length()).map { i -> val line = lines.getJSONObject(i)
                BasketLine(Listing.parse(line.getJSONObject("listing")), line.optInt("quantity", 1), line.optJSONObject("total")?.let(PriceDisplay::parse)) },
                o.optJSONObject("total")?.let(PriceDisplay::parse), DeliveryCost.parse(o.optJSONObject("delivery_cost"), o.optJSONObject("display_delivery")), o.optJSONObject("delivered_total")?.let(PriceDisplay::parse))
        }
    }
}
/** A listing somebody has open or in the basket that nobody can order any more. */
@Immutable data class GoneListing(val id: String, val title: String, val inBasket: Boolean)
@Immutable data class MessageContext(val threadId:String,val orderId:String?=null,val listing:String?=null) {
    val key:String get()=orderId?.let { "order:$it" }?:"thread:$threadId"
    fun json()=JSONObject().put("thread_id",threadId).apply { orderId?.let { put("order_id",it) };listing?.let { put("listing",it) } }
    companion object { fun order(id:String)=MessageContext(id.substringAfterLast(':'),id)
        fun parse(value:JSONObject)=MessageContext(value.getString("thread_id"),value.optional("order_id"),value.optional("listing")) }
}
@Immutable data class MessageReaction(val emoji:String,val count:Int,val reactedByMe:Boolean)
/** A locked photo or file in a private message. */
@Immutable data class MessageFile(val nhash:String,val name:String,val image:Boolean)
/** Stands in the text where a payment code was. */
private const val CODE = "Cashu payment"
private val MULTI_SPACE = Regex(" +")
@Immutable data class Message(val id: String, val text: String, val mine: Boolean, val orderId: String? = null, val cashu: CashuPayment? = null,val context:MessageContext?=null,val createdAt:Long=0L,val delivery:String?=null,val reactions:List<MessageReaction> = emptyList(), val escrow: Boolean = false, val unread: Boolean = false, val update: Boolean = false, val refund: Boolean = false, val files: List<MessageFile> = emptyList()) {
    /** What the person wrote. A payment beside it is shown by itself. */
    val words:String get()=if(cashu!=null)text.replace(CODE," ").replace(MULTI_SPACE," ").trim() else if(text==CODE)"Payment" else text.replace(CODE,"payment code")
    /** The newest message in a list of chats. What became of an order may have come about by itself. */
    val preview:String get()=if(!mine||line.isEmpty())line else if(!update)"You: $line" else if(line=="Took the money back.")"You took the money back." else line
    /** One line for a list of chats. */
    val line:String get() {
        if(text.isNotEmpty()||files.isEmpty())return if(text==CODE)"Payment"+cashu?.let {" · "+it.displayAmount}.orEmpty() else text.replace(CODE,"payment code").lines().filter(String::isNotBlank).joinToString(" · ")
        val photos=files.all {it.image}
        return if(files.size==1) (if(photos)"Photo" else "File") else "${files.size} ${if(photos)"photos" else "files"}"
    }
    val threadKey:String get()=orderId?.let { "order:$it" }?:context?.key?:"general"
}
/** The newest message from the other person has not been opened. Money that was collected on the order page says nothing about the words before it. */
internal val List<Message>.hasUnread:Boolean get()=lastOrNull {!it.mine&&(it.unread||it.cashu?.collected!=true)}?.unread==true
@Immutable data class Conversation(val id: String, val name: String, val messages: List<Message>,val timerSeconds:Long?=null)
@Immutable data class SearchDiscoveryStatus(val loading: Boolean, val hasMore: Boolean)
@Immutable data class PersonalHomeSummary(
    val stage: String = "insufficient-data",
    val engaged: Int = 0,
    val purchases: Int = 0,
    val categories: Int = 0,
    val trainMs: Double = 0.0,
    val hasData: Boolean = false,
) {
    fun statusText(enabled: Boolean): String {
        if (!enabled) return "Off. Home uses public social connections, freshness and location."
        if (!hasData) return "Learns locally from listings you open, save or order. Never leaves this device."
        val noun = if (engaged == 1) "listing" else "listings"
        return when (stage) {
            "personalized" -> {
                val cats = if (categories == 1) "category" else "categories"
                "Based on $engaged $noun in $categories $cats. This stays on your device."
            }
            "prior" -> "Based on $engaged $noun you opened, saved or ordered. It learns more as you go."
            else -> "$engaged $noun so far. It starts after you open 2, or save or order 1."
        }
    }
    companion object {
        fun parse(o: JSONObject) = PersonalHomeSummary(
            stage = o.optString("stage", "insufficient-data"),
            engaged = o.optInt("engaged", 0),
            purchases = o.optInt("purchases", 0),
            categories = o.optInt("categories", 0),
            trainMs = o.optDouble("train_ms", 0.0).let { if (it.isFinite()) it else 0.0 },
            hasData = o.optBoolean("has_data", false),
        )
    }
}
@Immutable
internal data class ParsedSettings(
    val currency: String = "USD",
    val escrowUi: Boolean = false,
    val personalizeHome: Boolean = true,
    val aiEnabled: Boolean = false,
    val aiProvider: String = "compatible",
    val aiModel: String = "",
    val aiBaseUrl: String = "",
    val aiCurateFeed: Boolean = false,
    val aiCurateFeedDefaultTrue: Boolean = true,
    val aiInterests: String = "",
    val relaysHash: Int = 0,
) {
    companion object {
        fun from(raw: String): ParsedSettings = runCatching {
            val o = JSONObject(raw)
            val ai = o.optJSONObject("ai")
            ParsedSettings(
                currency = o.optString("currency", "USD"),
                escrowUi = o.optBoolean("escrow_ui"),
                personalizeHome = o.optBoolean("personalize_home", true),
                aiEnabled = ai?.optBoolean("enabled") ?: false,
                aiProvider = ai?.optString("provider", "compatible") ?: "compatible",
                aiModel = ai?.optString("model") ?: "",
                aiBaseUrl = ai?.optString("base_url") ?: "",
                aiCurateFeed = ai?.optBoolean("curate_feed") ?: false,
                aiCurateFeedDefaultTrue = ai?.optBoolean("curate_feed", true) ?: true,
                aiInterests = ai?.optString("interests") ?: "",
                relaysHash = o.optJSONArray("relays")?.toString()?.hashCode() ?: 0,
            )
        }.getOrDefault(ParsedSettings())
    }
}

@Immutable
data class MarketSnapshot(
    val chatRetention:LocalChatRetention=LocalChatRetention(),
    val publicKey: String = "", val canSign: Boolean = false, val messagingReady: Boolean = false, val deviceHistory: DeviceHistory? = null, val serverCopy: ServerCopy? = null, val demo: Boolean = false, val status: String = "Opening your market…",
    /** Kept by this app, see [NativePhotoFilter.underway]. */
    val loadingListings: Boolean = true,
    val error: String? = null, val query: String = "", val side: String = "offer",
    val listings: List<Listing> = emptyList(), val savedCount: Int = 0,
    val settings: String = "{}", val conversations: List<Conversation> = emptyList(),
    val invite: String? = null, val inviteQr: List<List<Boolean>>? = null, val aiSearch: Boolean = false, val sort: String = "suggested",
    val orders: List<MarketOrder> = emptyList(), val liveLocationSupported: Boolean = false,
    val people: Map<String, PublicPerson> = emptyMap(), val profile: PublicProfile? = null, val graphContextLoaded: Boolean = false,
    val personalHome: PersonalHomeSummary? = null,
    val privateMatching: String? = null,
    val profileListings: ProfileListings? = null,
    val listingVariations: ListingVariations? = null,
    val localCuration: LocalCurationBatch? = null,
    val searchDiscovery: SearchDiscoveryStatus? = null,
    val networkOnly: Boolean = true, val feedOrder: Long = 0,
    val showAllResults: Boolean = false, val relatedSearchTerms: List<String> = emptyList(),
    val searchGeneration: Long = 0, val searchPlanPending: Boolean = false, val searchPlanTags: List<String> = emptyList(),
    val satsDisplayPrice: PriceDisplay? = null,
    val supportedCurrencies: List<String> = emptyList(),
    val revision: Long = 0, val aiMessage: String? = null, val aiTestResult: NativeAITestResult? = null, val savedListings: List<Listing>? = null, val basket: List<BasketGroup> = emptyList(), val gone: List<GoneListing> = emptyList(), val escrowInvites: List<EscrowInboxCard> = emptyList(), val escrowRevision: Int = 0, val aiConfigured: Boolean = true, val profileNameRequired: Boolean = false,
    val escrowDefault: EscrowDefault? = null, val used: UsedPlaces = UsedPlaces(),
    /** The listing that was just posted, only in the reply to posting it. */
    val published: Listing? = null,
    /** Listings somebody has open that the current filters keep out of [listings]. */
    val opened: List<Listing> = emptyList()
) {
    internal val parsedSettings: ParsedSettings by lazy(LazyThreadSafetyMode.PUBLICATION) { ParsedSettings.from(settings) }
    val escrowUi: Boolean get() = parsedSettings.escrowUi
    val currency: String get() = parsedSettings.currency
    val personalizeHome: Boolean get() = parsedSettings.personalizeHome
    val unreadThreads: Int by lazy(LazyThreadSafetyMode.PUBLICATION) {
        conversations.sumOf { c -> c.messages.groupBy { it.threadKey }.values.count { it.hasUnread } }
    }
    /** An order in Orders keeps its payment usable whatever the setting says. */
    val escrowCards: List<EscrowInboxCard> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        if (escrowUi) escrowInvites else {
            val linked = orders.mapNotNullTo(mutableSetOf()) { it.escrowTradeId }
            escrowInvites.filter { it.joined || it.id in linked }
        }
    }
    /** Protected payments that belong to no order. Orders and Escrow jobs already show their own. */
    val unorderedTrades: List<EscrowInboxCard> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        val ordered = orders.mapNotNullTo(mutableSetOf()) { it.escrowTradeId }
        escrowCards.filter { it.id !in ordered }
    }
    /** How many of them wait for this person. */
    fun tradesWaiting(seen: Set<String>): Int = unorderedTrades.count { it.waitsFor(publicKey, seen) }
    /** Trades this person settles for others, the ones that need them first. */
    val escrowJobs: List<EscrowInboxCard> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        escrowCards.filter { it.participants[2] == publicKey }.sortedByDescending { it.needsProvider }
    }
    /** This person already has a listing where people find them as a provider. */
    val offersEscrow: Boolean by lazy(LazyThreadSafetyMode.PUBLICATION) {
        listings.any { it.mine && "escrow-provider" in it.tags }
    }
    /** How many orders and escrow jobs wait for this person. */
    val waitingForMe: Int by lazy(LazyThreadSafetyMode.PUBLICATION) {
        orders.count { it.waitsForMe } + escrowJobs.count { it.needsProvider }
    }
    /** Trades whose automatic steps may still be ahead. */
    val unattendedTrades: List<String> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        if (demo || !messagingReady) emptyList() else {
            val now = System.currentTimeMillis() / 1000
            val orderById = if (orders.isEmpty()) emptyMap() else orders.associateBy { it.id }
            escrowCards.mapNotNull { card ->
                if (!card.joined) return@mapNotNull null
                val keep = when (card.outcome) {
                    // A payment that was cut off before may have gone through.
                    "declined" -> card.orderId?.let(orderById::get)?.let { it.buyer == publicKey && now - it.updatedAt < 2 * 86_400 } == true
                    // The money has settled it, and the order still has to say so.
                    "refund" -> card.orderId?.let(orderById::get)?.let { !it.terminal } == true
                    "release" -> false
                    else -> true
                }
                if (keep) card.id else null
            }
        }
    }
    /** Changes whenever a trade or its order does. */
    val escrowPageRevision: Int by lazy(LazyThreadSafetyMode.PUBLICATION) {
        var h = 1
        for (order in orders) {
            if (order.escrowTradeId != null) {
                h = 31 * h + order.id.hashCode()
                h = 31 * h + order.status.hashCode()
            }
        }
        31 * escrowRevision + h
    }
    fun homeFilterActive(localReady: Boolean): Boolean {
        val ai = parsedSettings
        return !showAllResults && ai.aiProvider != CompactSearchFiles.PROVIDER && query.isBlank() && ai.aiEnabled && ai.aiCurateFeed &&
            NativeAIReadiness.isOn(true, ai.aiProvider, ai.aiModel, ai.aiBaseUrl, localReady, demo)
    }
    fun person(author: String): PublicPerson = people[author] ?: PublicPerson.unnamed(author)
    fun isGone(id: String): Boolean = gone.any { it.id == id }
    val goneFromBasket: List<GoneListing> by lazy(LazyThreadSafetyMode.PUBLICATION) { gone.filter { it.inBasket } }
    /** The newest version of a listing that is open on its own. */
    fun latest(id: String): Listing? = listings.firstOrNull { it.id == id }
        ?: savedListings?.firstOrNull { it.id == id }
        ?: opened.firstOrNull { it.id == id }
        ?: listingVariations?.listingFor(id)
        ?: profileListings?.listings?.firstOrNull { it.id == id }
        ?: profileListings?.collections?.asSequence()?.flatMap { it.members.asSequence() }?.firstOrNull { it.id == id && it.listing != null }?.listing
    /** An order total in whole sats, when the listing's price or today's rate gives one. */
    fun sats(listing: Listing, quantity: Int, delivery: DeliveryCost? = null): Long? {
        fun whole(price: String, currency: String, shown: PriceDisplay?): Long? {
            val amount = (shown?.amount ?: price.toDoubleOrNull())?.takeIf { it >= 0 } ?: return null
            val unit = (shown?.currency ?: currency).uppercase()
            if (MarketMoney.inSats(unit)) return amount.toLong()
            val rate = satsDisplayPrice?.takeIf { it.currency.uppercase() == unit && it.amount > 0 } ?: return null
            return Math.rint(amount / rate.amount).toLong()
        }
        val each = whole(listing.price, listing.currency, listing.priceDisplay) ?: return null
        val extra = if (delivery == null) 0 else whole(delivery.price, delivery.currency, delivery.shown) ?: return null
        if (quantity < 1 || each < 1 || each.toDouble() * quantity + extra > 1_000_000_000_000.0) return null
        return each * quantity + extra
    }
    companion object {
        fun parse(raw: String): MarketSnapshot = parse(JSONObject(raw))

        fun parse(o: JSONObject): MarketSnapshot {
            val ls = o.optJSONArray("listings") ?: JSONArray()
            val cs = o.optJSONArray("conversations") ?: JSONArray()
            return MarketSnapshot(
                escrowDefault = o.optJSONObject("escrow_default")?.let(EscrowDefault::parse), used = o.optJSONObject("used")?.let(UsedPlaces::parse) ?: UsedPlaces(),
                published = o.optJSONObject("published")?.let(Listing::parse),
                escrowInvites = escrowCards(o), escrowRevision = o.optJSONArray("trade_steps")?.length() ?: 0,
                publicKey = o.optString("public_key"), canSign = o.optBoolean("can_sign"), messagingReady = o.optBoolean("messaging_ready"), deviceHistory = o.optJSONObject("device_history")?.let(DeviceHistory::parse), serverCopy = o.optJSONObject("server_copy")?.let(ServerCopy::parse), demo = o.optBoolean("demo"),
                status = o.optString("status", "Ready"), error = o.optional("error"), revision = o.optLong("revision"), aiMessage = o.optional("ai_message"), aiTestResult=o.optJSONObject("ai_test_result")?.let {NativeAITestResult.parse(it)},
                query = o.optString("query"), side = o.optString("side", "offer"),
                chatRetention=o.optJSONObject("chat_retention")?.let { LocalChatRetention(it.optString("mode","follow"),if(it.isNull("seconds"))null else it.getLong("seconds")) } ?: LocalChatRetention(),
                listings = (0 until ls.length()).map { Listing.parse(ls.getJSONObject(it)) }, savedCount = o.optInt("saved_count"),
                privateMatching = o.optJSONObject("private_matching")?.toString(),
                settings = (o.optJSONObject("settings") ?: JSONObject()).toString(),
                supportedCurrencies = o.optJSONArray("supported_currencies")?.let { list -> (0 until list.length()).map { list.getString(it) } } ?: emptyList(),
                satsDisplayPrice = o.optJSONObject("sats_display_price")?.let { d -> PriceDisplay(d.optDouble("amount"),d.optString("currency"),d.optBoolean("approximate"),d.optBoolean("stale")) },
                savedListings = o.optJSONArray("saved_listings")?.let { a -> (0 until a.length()).map { Listing.parse(a.getJSONObject(it)) } },
                basket = o.optJSONArray("basket")?.let { a -> (0 until a.length()).map { BasketGroup.parse(a.getJSONObject(it)) } } ?: emptyList(),
                opened = o.optJSONArray("opened")?.let { a -> (0 until a.length()).map { Listing.parse(a.getJSONObject(it)) } } ?: emptyList(),
                gone = o.optJSONArray("gone")?.let { a -> (0 until a.length()).map(a::getJSONObject).map { GoneListing(it.getString("id"), it.optString("title"), it.optBoolean("in_basket")) } } ?: emptyList(),
                aiConfigured = o.optBoolean("ai_configured",true), profileNameRequired = o.optBoolean("profile_name_required"),
                conversations = (0 until cs.length()).map { i ->
                    val c = cs.getJSONObject(i); val ms = c.optJSONArray("messages") ?: JSONArray()
                    Conversation(c.getString("id"), c.optString("name", "Conversation"),
                        (0 until ms.length()).map { j -> val m = ms.getJSONObject(j)
                            Message(m.getString("id"), m.optString("text"), m.optBoolean("mine"), m.optional("order_id"), m.optJSONObject("cashu")?.let(CashuPayment::parse),m.optJSONObject("context")?.let(MessageContext::parse),createdAt=m.optLong("created_at",0L),delivery=m.optional("delivery"),escrow=!m.isNull("escrow"),unread=m.optBoolean("unread"),update=m.optBoolean("update"),refund=m.optBoolean("refund"),files=m.optJSONArray("files")?.let { values -> List(values.length()) { i -> values.getJSONObject(i).let { MessageFile(it.getString("nhash"),it.optString("name"),it.optBoolean("image")) } } }.orEmpty(),reactions=m.optJSONArray("reactions")?.let { values -> (0 until values.length()).map { i -> values.getJSONObject(i).let { reaction -> MessageReaction(reaction.getString("emoji"),reaction.getInt("count"),reaction.optBoolean("reacted_by_me")) } } } ?: emptyList()) }, if(c.isNull("timer_seconds")) null else c.getLong("timer_seconds"))
                }, invite = o.optional("invite"), inviteQr = o.optJSONArray("invite_qr")?.let { rows -> (0 until rows.length()).map { y -> rows.getJSONArray(y).let { row -> (0 until row.length()).map { row.optBoolean(it) } } } }, aiSearch = o.optBoolean("ai_search"), sort = o.optString("sort", "suggested"),
                liveLocationSupported = o.optBoolean("live_location_supported", false),
                orders = o.optJSONArray("orders")?.let { a -> (0 until a.length()).map { MarketOrder.parse(a.getJSONObject(it)) } } ?: emptyList(),
                people = o.optJSONObject("people")?.let { people -> people.keys().asSequence().associateWith { PublicPerson.parse(people.getJSONObject(it)) } } ?: emptyMap(),
                profile = o.optJSONObject("profile")?.let(PublicProfile::parse), graphContextLoaded = o.optBoolean("graph_context_loaded"),
                personalHome = o.optJSONObject("personal_home")?.let(PersonalHomeSummary::parse),
                profileListings = o.optJSONObject("profile_listings")?.let(ProfileListings::parse),
                listingVariations = o.optJSONObject("listing_variations")?.let(ListingVariations::parse),
                searchDiscovery = o.optJSONObject("search_discovery")?.let { SearchDiscoveryStatus(it.optBoolean("loading"),it.optBoolean("has_more")) },
                networkOnly = o.optBoolean("network_only", true), feedOrder = o.optLong("feed_order"),
                showAllResults = o.optBoolean("show_all_results"),
                relatedSearchTerms = o.optJSONArray("related_search_terms")?.let { a -> (0 until minOf(a.length(),8)).map { a.getString(it) } }.orEmpty(),
                searchGeneration = o.optLong("search_generation"), searchPlanPending = o.optBoolean("search_plan_pending"),
                searchPlanTags = o.optJSONArray("search_plan_tags")?.let { a -> (0 until minOf(a.length(),128)).map { a.getString(it) } } ?: emptyList(),
                localCuration = o.optJSONObject("local_curation")?.let { batch ->
                    val candidates = batch.getJSONArray("candidates")
                    require(candidates.length() <= 24)
                    LocalCurationBatch(batch.getString("id"), batch.getString("interests"),
                        (0 until candidates.length()).map { index -> val candidate = candidates.getJSONObject(index)
                            LocalCurationCandidate(candidate.getString("event_id"), Listing.parse(candidate.getJSONObject("listing"))) }, batch.optBoolean("home_feed"))
                }
            )
        }
    }
}
/** What the core says went wrong, in its own words. */
internal fun marketErrorMessage(error: Throwable): String? = (error as? to.iris.market.core.MarketException.Operation)?.reason?.takeIf(String::isNotBlank)
private fun JSONObject.optional(name: String): String? =
    if (isNull(name)) null else optString(name).takeIf { it.isNotBlank() }
private fun JSONObject.fields(): Map<String, Any?> = keys().asSequence().associateWith { get(it) }

/** Shared in-memory cache for encrypted record files, validated against on-disk stat metadata. */
internal class SecureRecordCacheStore(
    private val baseFile: File,
    private val readBacking: () -> Map<String, String>,
    private val writeBacking: (Map<String, String>) -> Unit,
    private val sharedCache: MutableMap<String, Pair<String, Map<String, String>>> = sharedEntries,
    private val lock: Any = recordLock,
) {
    private val cacheKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) {
        runCatching { baseFile.canonicalPath }.getOrElse { baseFile.absolutePath }
    }

    private fun readLocked(): Map<String, String> {
        val stamp = fileStamp(baseFile)
        val cached = sharedCache[cacheKey]
        if (cached != null && cached.first == stamp) return cached.second
        val loaded = if (stamp == "missing") emptyMap() else readBacking()
        sharedCache[cacheKey] = stamp to loaded
        return loaded
    }

    fun get(name: String): String = synchronized(lock) { readLocked()[name].orEmpty() }
    fun contains(name: String): Boolean = synchronized(lock) { readLocked().containsKey(name) }
    fun put(name: String, value: String) = synchronized(lock) {
        val current = readLocked()
        if (current.containsKey(name) && current[name] == value) return
        val next = LinkedHashMap<String, String>(current.size + 1).apply {
            putAll(current)
            put(name, value)
        }
        writeBacking(next)
        sharedCache[cacheKey] = fileStamp(baseFile) to next
    }
    fun putAll(entries: Map<String, String>) {
        if (entries.isEmpty()) return
        synchronized(lock) {
            val current = readLocked()
            var changed = false
            for ((name, value) in entries) {
                if (!current.containsKey(name) || current[name] != value) {
                    changed = true
                    break
                }
            }
            if (!changed) return
            val next = LinkedHashMap<String, String>(current.size + entries.size).apply {
                putAll(current)
                putAll(entries)
            }
            writeBacking(next)
            sharedCache[cacheKey] = fileStamp(baseFile) to next
        }
    }

    internal companion object {
        val recordLock = Any()
        val sharedEntries = HashMap<String, Pair<String, Map<String, String>>>()
        val keyCache = HashMap<String, SecretKey>()

        fun fileStamp(base: File): String {
            val bak = File(base.path + ".bak")
            val target = when {
                base.exists() -> base
                bak.exists() -> bak
                else -> return "missing"
            }
            val key = runCatching {
                Files.readAttributes(target.toPath(), BasicFileAttributes::class.java).fileKey()?.toString()
            }.getOrNull().orEmpty()
            return "${target.name}|${target.length()}|${target.lastModified()}|$key"
        }
    }
}

/** The Keystore key is non-exportable. Only authenticated ciphertext is written to disk. */
class SecureRecord(application: Application, namespace: String = "market") {
    private val baseFile = File(application.noBackupFilesDir, if (namespace == "market") "market-secrets.v1" else "market-notifications.v1")
    private val file = AtomicFile(baseFile)
    private val alias = if (namespace == "market") "iris-market-record-v1" else "iris-market-notifications-v1"
    private val aad = (if (namespace == "market") "to.iris.market.secrets.v1" else "to.iris.market.notifications.v1").toByteArray()
    private val store = SecureRecordCacheStore(baseFile, ::readDisk, ::writeDisk)

    private fun key(): SecretKey {
        SecureRecordCacheStore.keyCache[alias]?.let { return it }
        val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val resolved = (keystore.getKey(alias, null) as? SecretKey)
            ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true).setKeySize(256).build())
                generateKey()
            }
        SecureRecordCacheStore.keyCache[alias] = resolved
        return resolved
    }

    private fun readDisk(): Map<String, String> {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return emptyMap()
        val envelope = JSONObject(String(file.readFully(), Charsets.UTF_8))
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)))
        cipher.updateAAD(aad)
        val json = JSONObject(String(cipher.doFinal(Base64.decode(envelope.getString("data"), Base64.NO_WRAP)), Charsets.UTF_8))
        val result = LinkedHashMap<String, String>(json.length())
        val keys = json.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            result[k] = json.optString(k)
        }
        return result
    }

    private fun writeDisk(values: Map<String, String>) {
        val json = JSONObject()
        for ((k, v) in values) json.put(k, v)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key()); cipher.updateAAD(aad)
        val envelope = JSONObject().put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .put("data", Base64.encodeToString(cipher.doFinal(json.toString().toByteArray()), Base64.NO_WRAP))
        val stream = file.startWrite()
        try { stream.write(envelope.toString().toByteArray()); file.finishWrite(stream) }
        catch (e: Exception) { file.failWrite(stream); throw e }
    }

    fun get(name: String): String = store.get(name)
    fun contains(name: String): Boolean = store.contains(name)
    fun put(name: String, value: String) = store.put(name, value)
    fun putAll(entries: Map<String, String>) = store.putAll(entries)
}

private val LOCAL_AI_RESET_COMMANDS = setOf("set_filter", "set_settings")
private val QUIET_COMMANDS = setOf(
    "save", "record_listing_view", "load_variations", "close_variations",
    "found_money", "collecting_money", "check_money", "check_sent",
    "payment_started", "payment_stopped"
)

class MarketModel(application: Application, private val preview: Boolean) : AndroidViewModel(application) {
    val updates = NativeUpdates(application, viewModelScope, preview)
    private val secure = SecureRecord(application)
    @Volatile private var core: MarketApp? = null
    private val aiIntentGate = NativeAIIntentGate()
    val aiIntentEpoch: Long get() = aiIntentGate.current
    private val mutex = Mutex()
    private val mutable = MutableStateFlow(MarketSnapshot(demo = preview))
    val state = mutable.asStateFlow()
    private fun read(raw: String) = read(JSONObject(raw))
    private fun read(raw: JSONObject): MarketSnapshot = MarketSnapshot.parse(raw).let { it.copy(loadingListings = NativePhotoFilter.underway(state.value.loadingListings, it.status)) }
    private val working = MutableStateFlow(false)
    val busy = working.asStateFlow()
    private val mutableProfileSetupRequested = MutableStateFlow(false)
    val profileSetupRequested = mutableProfileSetupRequested.asStateFlow()
    fun requestProfileSetup() { if (!state.value.demo && state.value.profileNameRequired) mutableProfileSetupRequested.value = true }
    /** Open pages that already carry a protected payment along. */
    internal var escrowPages by mutableIntStateOf(0)
    /** Order forms that were filled in and not sent, while the app is open. */
    internal val orderDrafts = mutableMapOf<String, OrderDraft>()
    /** The finished trip that somebody books once more. */
    internal var bookAgain: String? = null
    /** Choosing a protected payment at checkout turns the setting on. */
    fun startEscrowCheckout(onError: (String) -> Unit, open: () -> Unit) {
        if (state.value.demo) return
        if (state.value.escrowUi) open()
        else orderCommand(JSONObject().put("type", "set_settings").put("settings", JSONObject(state.value.settings).put("escrow_ui", true)), open, onError)
    }
    /** What someone was doing when they were asked for a name. It continues once they gave one. */
    private class HeldForName(val owner: String, val run: () -> Unit, val cancel: () -> Unit)
    private val heldForName = java.util.concurrent.atomic.AtomicReference<HeldForName?>()
    fun whenNamed(cancel: () -> Unit = {}, action: () -> Unit) {
        if (state.value.demo || !state.value.profileNameRequired) { action(); return }
        heldForName.getAndSet(HeldForName(state.value.publicKey, action, cancel))?.cancel?.invoke()
        requestProfileSetup()
    }
    fun dismissProfileSetup() {
        mutableProfileSetupRequested.value = false
        val held = heldForName.getAndSet(null) ?: return
        viewModelScope.launch { if (!state.value.profileNameRequired && state.value.publicKey == held.owner) held.run() else held.cancel() }
    }
    private val alert = MutableStateFlow<String?>(null)
    val notice = alert.asStateFlow()
    private val approval = MutableStateFlow<String?>(null)
    val signerApproval = approval.asStateFlow()
    fun dismissSignerApproval() { approval.value = null }
    @Volatile private var pairing: MarketSignerPairing? = null
    private fun signerObserver(generation: Long) = object : SignerApproval {
        override fun showApproval(url: String) {
            viewModelScope.launch {
                if (accountGeneration == generation) approval.value = url
            }
        }
    }
    fun cancelSignerPairing() {
        pairing?.cancel()
        pairing = null
        approval.value = null
    }
    private val activeFlow = MutableStateFlow(true)
    private val active: Boolean get() = activeFlow.value
    @Volatile private var lastSnapshotRevision: ULong? = null
    private var operationCount = 0
    @Volatile private var accountGeneration = 0L
    private val linking = MutableStateFlow<String?>(null)
    val deviceLinkUrl = linking.asStateFlow()
    private var linkJob: Job? = null
    private val gemma = LocalModel(application, viewModelScope)
    private val compact = CompactSearchModel(application, viewModelScope)
    private fun engineFor(provider: String): NativeLocalModel =
        if (provider == CompactSearchFiles.PROVIDER) compact else gemma
    private val localModel get() = engineFor(state.value.parsedSettings.aiProvider)
    val localModelState get() = localModel.state
    fun localStateFor(provider: String) = engineFor(provider).state
    private fun stopLocalModels() { gemma.stop(); compact.stop() }
    /** What people wrote and have not published yet. Kept while this profile is open. */
    internal val keptListings = ConcurrentHashMap<Pair<String, NewListing>, ListingDraft>()
    private var localCurationJob: Job? = null
    @Volatile private var remoteCurationRunning = false
    @Volatile private var remoteSnapshotLease: Pair<MarketApp, Long>? = null
    private val searchContinuation = NativeSearchContinuation()
    private var browseVisible = false
    private var homeStartedContext: String? = null
    fun homeFilterActive(): Boolean = state.value.homeFilterActive(NativeAIReadiness.localReady(localModelState.value.phase))
    fun setBrowseVisible(value: Boolean) {
        browseVisible=value
        if(value){homeStartedContext=null;viewModelScope.launch {continueLocalSearch()}}
        else if(homeFilterActive())cancelLocalAI()
    }
    fun saveHomeFilter(enabled: Boolean,prompt: String) {
        // Somebody can be done with the filters before the app has read its settings.
        val settings=JSONObject(state.value.settings);val ai=settings.optJSONObject("ai") ?: return
        val text=prompt.trim().take(1000)
        if(ai.optBoolean("curate_feed")==enabled&&ai.optString("interests")==text)return
        ai.put("curate_feed",enabled).put("interests",text)
        saveSettings(settings,ai.optString("provider"),"",false,done={})
    }
    private val drafts=NativeMessageDrafts()
    /** What somebody wrote about a protected order and has not sent, while the app runs. */
    internal val tradeWords=NativeMessageDrafts()
    private val mutableMessageDrafts=MutableStateFlow<Map<NativeMessageDrafts.Key,String>>(emptyMap())
    val messageDrafts=mutableMessageDrafts.asStateFlow()
    fun setMessageDraft(key:NativeMessageDrafts.Key,text:String) {
        if(key.account!=state.value.publicKey)return
        drafts[key]=text;mutableMessageDrafts.value=drafts.snapshot()
    }
    fun addToMessageDraft(key:NativeMessageDrafts.Key,text:String) {
        if(key.account!=state.value.publicKey)return
        drafts.add(text,key);mutableMessageDrafts.value=drafts.snapshot()
    }
    fun finishMessageDraft(key:NativeMessageDrafts.Key,text:String,success:Boolean) {
        drafts.sent(text,key,success);mutableMessageDrafts.value=drafts.snapshot()
    }
    private val pushSecure = SecureRecord(application,"notifications")
    private val pushRuntime = NativePushRuntime.shared(application)
    private val mutablePushEnabled = MutableStateFlow(false)
    val pushEnabled = mutablePushEnabled.asStateFlow()
    private val mutablePushRoute = MutableStateFlow<NativePushRoute?>(null)
    val pushRoute = mutablePushRoute.asStateFlow()
    @Volatile private var activePushPeerID: String? = null
    @Volatile private var activePushThreadID: String? = null
    private var pushDirectory: String? = null
    private var pushDeviceSecret: String? = null
    @Volatile private var pushAccountReady=false
    @Volatile private var pushConsentRevision=0L
    @Volatile private var lastPublishedPushFilters: Pair<String, String>? = null
    private data class PushSyncFingerprint(
        val generation: Long,
        val owner: String,
        val enabled: Boolean,
        val messagingReady: Boolean,
        val profileNameRequired: Boolean,
        val invite: String?,
        val relaysHash: Int,
        val conversationFingerprint: Int,
        val orderCount: Int,
        val escrowRevision: Int,
    )
    @Volatile private var lastPushSyncFingerprint: PushSyncFingerprint? = null
    private var pushSyncJob: Job? = null
    private val pushWriteMutex = Mutex()
    @Volatile private var pendingPushIntent: android.content.Intent? = null
    private val mutableAITest=MutableStateFlow(NativeAITestUI())
    val aiTest=mutableAITest.asStateFlow()
    private val aiTestSession=NativeAITestSession()
    private var aiTestJob: Job?=null
    private val aiTestClearMutex=Mutex()
    @Volatile var aiPreferencesEditing = false

    fun downloadLocalModel(provider: String) { if (!state.value.demo) engineFor(provider).download() }
    fun cancelLocalModelDownload(provider: String) = engineFor(provider).cancelDownload()
    fun deleteLocalModel(provider: String) { if (!state.value.demo) engineFor(provider).delete() }
    fun continueSearch() {
        stopLocalModels()
        searchContinuation.start(searchContext())
        command(JSONObject().put("type", "continue_search")) { if (state.value.aiSearch || homeFilterActive()) ai("curate") }
    }
    fun cancelSearch() {
        stopLocalModels()
        searchContinuation.stop()
        val app = core ?: return
        viewModelScope.launch(Dispatchers.IO) { runCatching { app.command("{\"type\":\"cancel_search\"}") } }
    }
    fun cancelLocalAI() { cancelSearch(); localCurationJob?.cancel() }

    /** Called only after an explicit wallet action; returns a separate secure wallet seed. */
    suspend fun walletMaterial(expectedOwner:String,importedSeed:String?=null): WalletCredentials.Material = withContext(Dispatchers.IO) {
        mutex.withLock {
            check(!preview && state.value.publicKey==expectedOwner && expectedOwner.isNotBlank()) { "Choose your profile before opening its wallet." }
            val device=pushDeviceSecret ?: error("Your device is not ready.")
            WalletCredentials.loadOrCreate(getApplication(),state.value.publicKey,publicKeyForSecret(device),importedSeed)
        }
    }
    private fun openSavedAccount() {
        stopLocalModels()
        localCurationJob?.cancel()
        pushAccountReady=false
        invalidateAITest()
        dismissProfileSetup()
        val previousOwner=state.value.publicKey
        if(!preview) {
            NativePushBridge.attach(this)
            if(!NativePushBridge.withCurrent(this) {
                if(previousOwner.isNotBlank())pushRuntime.setEnabled(previousOwner,false)
                pushSecure.put("preview","")
            })return
        }
        mutablePushRoute.value=null;activePushPeerID=null;activePushThreadID=null
        accountGeneration += 1; privatePhotos.evictAll(); keptListings.clear(); lastPublishedPushFilters = null
        lastPushSyncFingerprint = null; pushSyncJob?.cancel(); pushSyncJob = null
        clearEscrowPanelHeights()
        lastSnapshotRevision = null
        viewModelScope.launch(Dispatchers.IO) { EscrowWalletPool.close() }
        aiIntentGate.advance()
        core?.shutdown();core?.close();core=null
        val application=getApplication<Application>()
        val name=if(preview) "identity-preview" else "identity"
        val legacy=secure.get(name).ifBlank {
            if(preview) generateSecretKey().also {secure.put(name,it)}
            else RecoveryWords.newProfile().let {(secret,words)->secure.putAll(words+mapOf("identity-bootstrap" to publicKeyForSecret(secret), name to secret));secret}
        }
        val owner=if(preview) "" else secure.get("active-account")
        val saved=if(owner.isBlank()) "" else secure.get("account-$owner")
        check(owner.isBlank() || saved.isNotBlank()) { "This profile’s sign-in details are unavailable" }
        val base=File(application.filesDir,if(preview) "preview" else "market")
        if(saved.isNotBlank()) {
            val bundle=JSONObject(saved)
            val directory=if(bundle.optBoolean("legacy")) base else File(base,"accounts/$owner")
            directory.mkdirs()
            pushDirectory=directory.absolutePath;pushDeviceSecret=bundle.getString("device")
            core=MarketApp.withIdentity(directory.absolutePath,owner,bundle.optional("secret"),bundle.getString("device"),bundle.optional("authorization"))
            bundle.optional("signer")?.let { core?.attachRemoteSigner(it, signerObserver(accountGeneration)) }
        } else {
            base.mkdirs()
            pushDirectory=base.absolutePath;pushDeviceSecret=legacy
            // Development builds can start a new profile on a test server.
            if(BuildConfig.DEBUG && !preview) System.getenv("MARKET_ESCROW_TEST_RELAY")?.let {seedNewProfileRelays(base.absolutePath,listOf(it))}
            core=if(!preview && secure.get("identity-bootstrap")==publicKeyForSecret(legacy)) {
                MarketApp.freshProfile(base.absolutePath,legacy).also {secure.put("identity-bootstrap","")}
            } else MarketApp(base.absolutePath,legacy,preview)
        }
        val app = core
        // Without them only the copy online stays away.
        if (!preview) secure.get(RecoveryWords.name(owner.ifBlank { publicKeyForSecret(legacy) })).takeIf { it.isNotBlank() }?.let { words -> runCatching { app?.useRecoveryWords(words) } }
        var latestRaw = app?.command(JSONObject().put("type", "set_filter").put("query", "").put("side", "offer").put("ai_search", false).toString())
        if (app != null && latestRaw != null) {
            val initialJson = JSONObject(latestRaw)
            val initialSettings = initialJson.optJSONObject("settings") ?: JSONObject()
            if (!initialSettings.optBoolean("currency_initialized", true)) {
                val regional = runCatching { java.util.Currency.getInstance(java.util.Locale.getDefault()).currencyCode }.getOrDefault("USD")
                val supported = initialJson.optJSONArray("supported_currencies")
                var supportedRegional = false
                if (supported != null) {
                    for (i in 0 until supported.length()) {
                        if (supported.optString(i) == regional) { supportedRegional = true; break }
                    }
                }
                val preferred = if (supportedRegional) regional else "USD"
                latestRaw = app.command(JSONObject().put("type","initialize_currency").put("currency",preferred).toString())
            }
            val ownerKey = initialJson.optString("public_key")
            val notificationsEnabled = !preview && ownerKey.isNotBlank() && pushSecure.get("enabled-$ownerKey") == "true"
            latestRaw = app.command(JSONObject().put("type","set_push_enabled").put("enabled",notificationsEnabled).toString())
            var drainedPush = false
            if (!preview && ownerKey.isNotBlank()) {
                NativePushPending.drain(application, ownerKey) { payload ->
                    drainedPush = true
                    app.ingestPushPayload(payload)
                }
            }
            val finalRaw = if (drainedPush) app.snapshot() else latestRaw
            val next = read(finalRaw)
            mutable.value = next
            if (state.value === next) lastSnapshotRevision = next.revision.toULong()
            if(!preview && !NativePushBridge.withCurrent(this) {
                mutablePushEnabled.value=notificationsEnabled
                runCatching {com.google.firebase.messaging.FirebaseMessaging.getInstance().isAutoInitEnabled=notificationsEnabled}
                if(notificationsEnabled) {
                    val directory=pushDirectory;val device=pushDeviceSecret
                    if(directory!=null&&device!=null)pushSecure.put("preview",JSONObject().put("owner",next.publicKey).put("device",device).put("directory",directory).toString())
                }
                pushRuntime.activate(next.publicKey,notificationsEnabled)
                pushAccountReady=true
            })return
        } else {
            refreshSnapshot(reset = true)
        }
        syncPush()
        pendingPushIntent?.let {pendingPushIntent=null;handlePushIntent(it)}
        if (!preview) {
            val ai = JSONObject(state.value.settings).optJSONObject("ai") ?: JSONObject()
            val originalEndpoint = ai.optString("base_url")
            val originalProvider = ai.optString("provider", "compatible")
            NativeKeyMigration.migrate(originalProvider, originalEndpoint,
                { endpoint -> NativePreferences.keySlot(originalProvider, endpoint) }, secure::get, secure::contains, secure::put)
            val initialGeneration = accountGeneration
            val initialAIIntent = aiIntentEpoch
            viewModelScope.launch(Dispatchers.IO) {
                val installed = gemma.checkInstalledQuick()
                mutex.withLock {
                    if (installed && accountGeneration == initialGeneration && !state.value.aiConfigured && !aiPreferencesEditing) {
                        val settings = JSONObject(state.value.settings)
                        settings.put("ai", JSONObject(ai.toString()).put("enabled", true).put("provider", "litert").put("base_url", "").put("model", LocalModelManifest.ID))
                        aiIntentGate.perform(initialAIIntent) {
                            val currentApp = core ?: return@perform
                            if(!JSONObject(currentApp.snapshot()).optBoolean("ai_configured", true)) {
                                val updated = currentApp.command(JSONObject().put("type", "set_settings").put("settings", settings).toString())
                                publishSnapshot(read(updated))
                            }
                        }
                    }
                }
            }
        }
    }
    /** [typed] is a backup key, or the twelve words. */
    fun signIn(typed: String? = null, signerLink: String? = null, done:()->Unit) {
        cancelLocalAI()
        if(preview||working.value)return
        val request = signerLink?.let { MarketSignerPairing() }
        pairing = request
        val generation = accountGeneration
        viewModelScope.launch {
            working.value=true;alert.value=null
            try {
                val words = typed?.takeIf { looksLikeRecoveryWords(it) }?.let { text ->
                    try { withContext(Dispatchers.IO) { readRecoveryWords(text) } } catch (e: CancellationException) { throw e } catch (e: Exception) { alert.value = marketErrorMessage(e); return@launch }
                }
                val secret = if (words == null) typed else withContext(Dispatchers.IO) { profileSecretFromWords(words) }
                val paired = if (request != null) withContext(Dispatchers.IO) {
                    request.pair(signerLink, signerObserver(generation))
                } else null
                if (generation != accountGeneration || request != null && pairing !== request) return@launch
                val saved=withContext(Dispatchers.IO) {
                    mutex.withLock {
                        check(generation == accountGeneration && (request == null || pairing === request))
                        val owner = paired?.owner ?: publicKeyForSecret(requireNotNull(secret))
                        val prior=secure.get("account-$owner")
                        val legacy=secure.get("identity")
                        val usesLegacy=legacy.isNotBlank()&&publicKeyForSecret(legacy)==owner
                        val bundle=if(prior.isNotBlank()) JSONObject(prior) else JSONObject().put("owner",owner).put("device",if(usesLegacy)legacy else generateSecretKey()).put("legacy",usesLegacy)
                        bundle.put("secret",secret)
                        bundle.put("signer",paired?.credential)
                        val relays=JSONObject(state.value.settings).optJSONArray("relays")?.toString() ?: "[]"
                        // A profile new to this device starts on the servers already chosen here,
                        // before its first connection; an existing profile keeps its own.
                        if(!bundle.optBoolean("legacy")) {
                            val chosen=JSONArray(relays).let { a -> (0 until a.length()).map(a::getString) }
                            seedNewProfileRelays(File(getApplication<Application>().filesDir,"market/accounts/$owner").absolutePath,chosen)
                        }
                        // Durable local identity and core open do not await relay discovery.
                        secure.putAll(mapOf("account-$owner" to bundle.toString(), "active-account" to owner) + (words?.let { mapOf(RecoveryWords.name(owner) to it) } ?: emptyMap()))
                        openSavedAccount()
                        NativeEnrollment(owner,bundle.getString("device"),relays,accountGeneration)
                    }
                }
                // Whoever types the key or the words in has them saved already.
                if (paired == null) ProfileBackupReminder.saved(getApplication(), saved.owner)
                pairing = null; dismissSignerApproval()
                done()
                viewModelScope.launch(Dispatchers.IO) {
                    try {
                        // No core mutex is held during the blocking enrollment call.
                        val proof = if (paired != null) {
                            registerRemoteIdentityDevice(paired.credential, saved.device, saved.relays, signerObserver(saved.generation))
                        } else registerIdentityDevice(requireNotNull(secret),saved.device,saved.relays)
                        ensureActive()
                        mutex.withLock {
                            ensureActive()
                            if(accountGeneration!=saved.generation || secure.get("active-account")!=saved.owner)return@withLock
                            val current=JSONObject(secure.get("account-${saved.owner}"))
                            if(current.getString("device")!=saved.device)return@withLock
                            approval.value = null
                            current.put("authorization",proof);secure.put("account-${saved.owner}",current.toString())
                            // Core verifies the published proof on its isolated owner-roster
                            // stream; the UI never overrides messagingReady.
                            refreshSnapshot()
                        }
                    } catch(e:CancellationException) {throw e}
                    catch(_:Exception) {
                        mutex.withLock {
                            if(isActive && accountGeneration==saved.generation && runCatching {secure.get("active-account")}.getOrNull()==saved.owner)
                                alert.value="Your profile is ready. Private messaging is waiting for device approval; sign in again to retry."
                        }
                    }
                }
            } catch(e:CancellationException) {throw e}
            catch(_:Exception) {
                if (generation == accountGeneration && (request == null || pairing === request))
                    alert.value = if (request != null) "Could not connect. Check the link and approve the request in your signer." else "Could not save this profile. Check the key and try again."
            }
            finally {
                if (pairing === request) { pairing=null; approval.value=null }
                request?.close()
                working.value=operationCount>0
            }
        }
    }
    private data class NativeEnrollment(val owner:String,val device:String,val relays:String,val generation:Long)
    fun beginDeviceLink() {
        if(preview||working.value)return
        closeDeviceLink()
        linkJob=viewModelScope.launch {
            working.value=true;alert.value=null
            var link:MarketDeviceLink?=null
            try {
                val secret=withContext(Dispatchers.IO) {secure.get("device-link-secret").ifBlank {generateSecretKey().also {secure.put("device-link-secret",it)}}}
                val activeLink=withContext(Dispatchers.IO) {
                    MarketDeviceLink(secret,secure.get("device-link-bootstrap").ifBlank {null},"wss://temp.iris.to").also {secure.put("device-link-bootstrap",it.bootstrap())}
                }
                link=activeLink
                linking.value=activeLink.invitation();working.value=false
                val accountRoot=File(getApplication<Application>().filesDir,"market/accounts")
                while(isActive) {
                    try {
                        val approval=withContext(Dispatchers.IO) {activeLink.poll(accountRoot.absolutePath).also {secure.put("device-link-bootstrap",activeLink.bootstrap())}}
                        if(approval!=null) {
                            ensureActive()
                            val result=JSONObject(approval);val owner=result.getString("owner_public_key")
                            val bundle=JSONObject().put("owner",owner).put("device",secret).put("authorization",result.getJSONObject("authorization").toString()).put("legacy",false)
                            // NonCancellable IO commit cannot race the user's Cancel action and keeps disk crypto off Main.
                            withContext(NonCancellable + Dispatchers.IO) {
                                secure.putAll(mapOf(
                                    "account-$owner" to bundle.toString(),
                                    "active-account" to owner,
                                    "device-link-secret" to "",
                                    "device-link-bootstrap" to "",
                                ))
                                mutex.withLock { openSavedAccount() }
                            }
                            linking.value=null;break
                        }
                    } catch(e:CancellationException) {throw e}
                    catch(_:Exception) {alert.value="Waiting for the device approval server. Trying again…"}
                    delay(4_000)
                }
            } catch(e:CancellationException) {throw e}
            catch(_:Exception) {alert.value="Could not start device linking. Try again."}
            finally {link?.close();working.value=false}
        }
    }
    fun closeDeviceLink() {linkJob?.cancel();linkJob=null;linking.value=null}
    private var leftAt = SystemClock.elapsedRealtime()
    fun setActive(value: Boolean) {
        val returning = value && !activeFlow.value
        val away = if (returning) SystemClock.elapsedRealtime() - leftAt else 0
        if (!value && activeFlow.value) leftAt = SystemClock.elapsedRealtime()
        activeFlow.value = value
        if (!value) { setActivePushContext(null,null);cancelLocalAI() } else { homeStartedContext=null;syncPush(); updates.checkIfDue() }
        // Orders may have moved on while the app was away: show that now, not at the next turn of the loop.
        if (returning) viewModelScope.launch(Dispatchers.IO) { runCatching { pollSnapshot() } }
        // After a longer break Home starts with what is new, not with what was there before.
        if (away > 30 * 60_000 && state.value.query.isBlank()) action("refresh")
    }
    fun onStop() {
        stopLocalModels()
    }
    private fun publishSnapshot(next: MarketSnapshot) {
        mutable.update { previous ->
            if (previous.publicKey == next.publicKey && next.revision < previous.revision) previous else next
        }
        val current = state.value
        if (current === next) {
            lastSnapshotRevision = current.revision.toULong()
        }
        if (!state.value.profileNameRequired || state.value.demo) dismissProfileSetup()
        viewModelScope.launch { continueLocalSearch(); syncPush() }
    }
    private suspend fun pollSnapshot() {
        val lease = remoteSnapshotLease
        if (lease == null) { mutex.withLock { refreshSnapshot() }; return }
        // The command holds the lifecycle mutex; UniFFI also retains each concurrent call.
        // A completed/closed lease is harmless: discard its snapshot or closed-object error.
        runCatching {
            val sinceRevision = lastSnapshotRevision
            val raw = if (sinceRevision != null) {
                lease.first.snapshotIfChanged(sinceRevision) ?: return@runCatching null
            } else {
                lease.first.snapshot()
            }
            read(raw)
        }.getOrNull()?.let { next ->
            if (remoteSnapshotLease === lease && accountGeneration == lease.second && core === lease.first) {
                publishSnapshot(next)
            }
        }
    }
    private fun refreshSnapshot(reset: Boolean = false) { core?.let { app ->
        val sinceRevision = if (reset) null else lastSnapshotRevision
        val raw = if (sinceRevision != null) {
            app.snapshotIfChanged(sinceRevision) ?: return
        } else {
            app.snapshot()
        }
        val next = read(raw)
        if (reset) {
            mutable.value = next
            val current = state.value
            if (current === next) {
                lastSnapshotRevision = current.revision.toULong()
            }
        } else publishSnapshot(next)
    } }
    fun dismissNotice() { alert.value = null }
    internal suspend fun uploadMedia(file:PreparedListingFile,expectedOwner:String):ListingMediaUpload {
        val generation=accountGeneration;val app=core ?: error("App is opening")
        check(!preview&&state.value.publicKey==expectedOwner&&state.value.canSign)
        val raw=withContext(Dispatchers.IO){app.uploadMedia(file.data,file.name,file.mime)}
        check(generation==accountGeneration)
        return ListingMediaUpload.parse(raw)
    }
    /** Opened photos of private messages, for this account only. Sized to ~10% of memory class, capped at 32 MiB. */
    private val privatePhotos: android.util.LruCache<String, android.graphics.Bitmap> = run {
        val am = getApplication<Application>().getSystemService(ActivityManager::class.java)
        val memClassMiB = (am?.memoryClass ?: 128).coerceIn(64, 512)
        val maxKiB = (memClassMiB * 1024 * 10 / 100).coerceIn(4 * 1024, 32 * 1024)
        object : android.util.LruCache<String, android.graphics.Bitmap>(maxKiB) {
            override fun sizeOf(key: String, value: android.graphics.Bitmap) = maxOf(1, value.allocationByteCount / 1024)
        }
    }
    internal fun privatePhoto(file: MessageFile, maxEdge: Int = CHAT_THUMBNAIL_EDGE): android.graphics.Bitmap? =
        privatePhotos.get("$maxEdge|${file.nhash}")
    /** Locks and uploads one photo. Returns the line that goes into the message. */
    internal suspend fun sendPrivatePhoto(file:PreparedListingFile,number:Int,expectedOwner:String):String {
        val generation=accountGeneration;val app=core ?: error("App is opening")
        check(!preview&&state.value.publicKey==expectedOwner)
        val link=withContext(Dispatchers.IO){app.sendPrivatePhoto(file.data,number.toUInt())}
        check(generation==accountGeneration)
        return link
    }
    internal suspend fun openPrivateFile(nhash:String):ByteArray {
        val generation=accountGeneration;val app=core ?: error("App is opening")
        check(!preview)
        val bytes=withContext(Dispatchers.IO){app.openPrivateFile(nhash)}
        check(generation==accountGeneration)
        return bytes
    }
    internal suspend fun openPrivatePhoto(file: MessageFile, maxEdge: Int = CHAT_THUMBNAIL_EDGE): android.graphics.Bitmap {
        privatePhoto(file, maxEdge)?.let { return it }
        val generation = accountGeneration
        val bytes = openPrivateFile(file.nhash)
        val photo = withContext(Dispatchers.Default) { decodePhoto(bytes, maxEdge) }
        check(generation == accountGeneration)
        privatePhotos.put("$maxEdge|${file.nhash}", photo)
        return photo
    }
    internal suspend fun privateMatchCandidates(entry:String): List<JSONObject> {
        val generation = accountGeneration
        val app = core ?: return emptyList()
        val rows = withContext(Dispatchers.IO) { JSONArray(app.privateMatchCandidates(entry)) }
        check(generation == accountGeneration)
        return List(rows.length()) { rows.getJSONObject(it) }
    }
    internal suspend fun merchantNotice(listingId: String, send: Boolean): String {
        val generation = accountGeneration
        val app = core ?: error("App is opening")
        check(!preview)
        val result = withContext(Dispatchers.IO) { app.merchantNotice(listingId, send) }
        check(generation == accountGeneration)
        return result
    }
    internal suspend fun loadReviews(target:String,product:Boolean,refresh:Boolean):List<MarketReview> {
        val generation=accountGeneration;val app=core ?: return emptyList()
        val raw=withContext(Dispatchers.IO){app.reviews(target,product,refresh)}
        check(generation==accountGeneration)
        return MarketReview.parse(raw)
    }
    internal suspend fun publishReview(target:String,rating:Int,body:String,expectedOwner:String):List<MarketReview> {
        val generation=accountGeneration;val app=core ?: error("App is opening")
        check(!preview&&rating in 1..5&&state.value.publicKey==expectedOwner&&state.value.canSign)
        val raw=withContext(Dispatchers.IO){app.publishReview(target,rating.toUByte(),body)}
        check(generation==accountGeneration)
        return MarketReview.parse(raw)
    }
    fun command(request: JSONObject, onSuccess: (() -> Unit)? = null) = submit(request, onSuccess, null)
    fun openCollection(author: String, identifier: String?) {
        if (state.value.profileListings?.author == author)
            command(JSONObject().put("type","open_collection").put("author",author).put("identifier",identifier ?: JSONObject.NULL))
    }
    fun saveCollection(owner: String, request: JSONObject, onSuccess: () -> Unit, onError: (String) -> Unit) {
        if (state.value.publicKey != owner || !state.value.canSign || preview) {
            onError("Open your profile to publish this collection.")
            return
        }
        submit(request, onSuccess, onError)
    }
    /** The order knows about a payment before the wallet makes it, so its money is never lost sight of. */
    suspend fun paymentStarted(orderID:String,requestID:String,expectedOwner:String) {
        check(!preview&&state.value.publicKey==expectedOwner)
        kotlinx.coroutines.suspendCancellableCoroutine<Unit> { continuation ->
            submit(JSONObject().put("type","payment_started").put("order_id",orderID).put("request_id",requestID),
                {if(continuation.isActive)continuation.resumeWith(Result.success(Unit))},
                {reason->if(continuation.isActive)continuation.resumeWith(Result.failure(WalletProblem(reason)))})
        }
    }
    /** It isn't on its way any more. [over] when nothing of it is left to finish or to bring back. */
    internal fun paymentStopped(requestID:String,over:Boolean) = submit(JSONObject().put("type","payment_stopped").put("request_id",requestID).put("over",over),null,{})
    suspend fun sendOrderPaymentToken(orderID:String,token:String,expectedOwner:String) {
        val generation=accountGeneration
        check(!preview&&state.value.publicKey==expectedOwner)
        val order=state.value.orders.firstOrNull {it.id==orderID} ?: error("Order unavailable")
        if(!(order.buyer==expectedOwner&&order.payment?.status=="requested"||order.returnsMoney(expectedOwner)))throw WalletProblem("This order changed before your payment reached them. The money is still yours.")
        kotlinx.coroutines.suspendCancellableCoroutine<Unit> { continuation ->
            submit(JSONObject().put("type","send_order_payment_token").put("order_id",orderID).put("token",token),
                {if(continuation.isActive)continuation.resumeWith(if(generation==accountGeneration)Result.success(Unit)else Result.failure(kotlinx.coroutines.CancellationException()))},
                {reason->if(continuation.isActive)continuation.resumeWith(Result.failure(WalletProblem(if(reason.startsWith("You already "))reason else "Your payment is saved in your wallet but hasn’t been sent yet. Try again, you only pay once.\n$reason")))})
        }
    }
    /** Until the wallet says what came of it, a code that looks used may have been used right here. */
    internal fun collectingMoney(token:String) = submit(JSONObject().put("type","collecting_money").put("token",token),null,{})
    /** What the wallet found out about a payment code from a message: it is here now, or somebody used it. */
    internal fun foundMoney(token:String,kept:Boolean,came:Long=0,orderID:String?=null) = submit(JSONObject().put("type","found_money").put("token",token).put("found",if(kept)"kept" else "gone").apply {if(kept&&came>0)put("came",came);if(orderID!=null)put("order_id",orderID)},null,{})
    /** Finds out whether money that waits for this seller is still there. */
    internal fun checkMoney(orderID:String) = submit(JSONObject().put("type","check_money").put("order_id",orderID),null,{})
    /** The same for codes this person sent in a chat. */
    internal fun checkSent(peer:String) = submit(JSONObject().put("type","check_sent").put("peer",peer),null,{})
    internal suspend fun escrowRead(method:String,value:String,owner:String,refresh:Boolean=false,tradeId:String=""):String = withContext(Dispatchers.IO) {
        val app=core ?: error("Open your profile first")
        check(!preview && state.value.publicKey==owner)
        when(method) {
            "records"->app.tradeSteps()
            "listing"->app.tradeListing(value,refresh)
            "certificate"->app.escrowProvider(value,tradeId)
            "price"->app.escrowPrice(value)
            else->error("Unknown trade action")
        }
    }
    internal suspend fun escrowSend(request:JSONObject,owner:String) {
        check(!preview && state.value.publicKey==owner)
        kotlinx.coroutines.suspendCancellableCoroutine<Unit> { c ->
            submit(request,{if(c.isActive)c.resumeWith(Result.success(Unit))},{error->if(c.isActive)c.resumeWith(Result.failure(IllegalStateException(error)))})
        }
    }
    internal suspend fun orderHandoff(owner: String, orderId: String, kind: String, scanned: String? = null): String? {
        val request = JSONObject().put("kind", kind)
        if (scanned == null) request.put("type", "show_order_handoff")
        else request.put("type", "verify_order_handoff").put("pass", scanned)
        return orderHandoffCommand(owner, orderId, request)
    }

    /** The returned code is transient. Only the projection of the receipt enters observable state. */
    internal suspend fun orderHandoffCommand(owner: String, orderId: String, request: JSONObject): String? {
        val generation = accountGeneration
        return withContext(Dispatchers.IO) {
            mutex.withLock {
                check(!preview && generation == accountGeneration && state.value.publicKey == owner)
                val raw = (core ?: error("Profile unavailable")).command(request.put("order_id", orderId).toString())
                if (generation != accountGeneration || state.value.publicKey != owner) throw CancellationException("Profile changed")
                val reply = JSONObject(raw)
                val next = read(reply)
                next.error?.takeIf { it.isNotBlank() }?.let { error(it) }
                publishSnapshot(next)
                reply.optString("handoff_pass").takeIf { it.isNotBlank() }
            }
        }
    }

    fun publishListing(draft: JSONObject, expiry: NativeListingExpiry, onError: (String) -> Unit, onSuccess: (Listing?) -> Unit) {
        var live: Listing? = null
        submit(JSONObject().put("type","publish").put("draft",JSONObject(draft.toString())), { onSuccess(live) }, onError, publishExpiry=expiry) { live = it.published }
    }
    /** Somebody is set up here, or already has money or orders, so another profile would take their place. */
    internal fun inUse(): Boolean = state.value.let { !it.demo && it.publicKey.isNotBlank() && (!it.profileNameRequired || it.orders.isNotEmpty() || hasWallet(it.publicKey)) }
    /** This profile's own key for a backup the person asks for. Null when a signer or another device keeps it. */
    internal fun profileBackupKey(owner: String): String? {
        if (preview || owner.isEmpty() || owner != state.value.publicKey) return null
        if (secure.get("active-account") == owner) return JSONObject(secure.get("account-$owner")).optional("secret")?.let { secretKeyBackup(it) }
        return secure.get("identity").takeIf { it.isNotBlank() && publicKeyForSecret(it) == owner }?.let { secretKeyBackup(it) }
    }
    /** The twelve words of the open profile. Null for a profile that was not made from any. */
    internal fun recoveryWords(owner: String): KeptWords? {
        if (preview || owner.isEmpty() || owner != state.value.publicKey) return null
        val words = secure.get(RecoveryWords.name(owner)).ifBlank { return null }
        val device = publicKeyForSecret(if (secure.get("active-account") == owner) JSONObject(secure.get("account-$owner")).getString("device") else secure.get("identity"))
        val seed = secure.get(WalletCredentials.name(owner, device))
        return KeptWords(words, seed.isBlank() || seed == recoveryWalletSeed(words, owner, device), device == owner)
    }
    @Volatile private var locationShareInitialized = false
    internal val locationShare by lazy { locationShareInitialized = true; LocationShare(getApplication(), viewModelScope, this) }
    private fun isSharingLocation(): Boolean = locationShareInitialized && locationShare.state.value.order != null
    fun updateOrder(id: String, patch: JSONObject, onSuccess: () -> Unit = {}, onError: (String) -> Unit) =
        submit(JSONObject().put("type", "update_order").put("order_id", id).put("patch", patch), onSuccess, onError)
    fun orderCommand(request: JSONObject, onSuccess: () -> Unit = {}, onError: (String) -> Unit) = submit(request, onSuccess, onError)
    private fun submit(request: JSONObject, onSuccess: (() -> Unit)?, onError: ((String) -> Unit)?, expectedAIIntent: Long? = null, publishExpiry: NativeListingExpiry? = null, onReply: (MarketSnapshot) -> Unit = {}) {
        if (NativeProfileSetupGate.requiresSetup(request.optString("type"), state.value.profileNameRequired, state.value.demo)) {
            whenNamed({ onError?.invoke("Choose a name to continue.") }) { submit(request, onSuccess, onError, expectedAIIntent, publishExpiry, onReply) }
            return
        }
        val generation = accountGeneration
        val requestType = request.optString("type")
        if (requestType in LOCAL_AI_RESET_COMMANDS) cancelLocalAI()
        val preferenceEpoch = if(requestType=="set_settings") expectedAIIntent ?: aiIntentEpoch else null
        val showsBusy = requestType !in QUIET_COMMANDS &&
            request.optJSONObject("patch")?.has("location") != true
        viewModelScope.launch {
            if (showsBusy) { operationCount += 1; working.value = true }
            try {
                withContext(Dispatchers.IO) {
                    mutex.withLock {
                        if (generation != accountGeneration) throw CancellationException("Profile changed")
                        val app = core ?: error("Not ready")
                        if(preferenceEpoch!=null) {
                            val next=aiIntentGate.perform(preferenceEpoch) {
                                val commit=JSONObject(request.toString())
                                val fresh=JSONObject(app.snapshot()).optJSONObject("settings") ?: JSONObject()
                                if(expectedAIIntent==null) commit.getJSONObject("settings").put("ai",fresh.getJSONObject("ai"))
                                else commit.put("settings",JSONObject(NativeSettingsCommit.editorSave(fresh.fields(),commit.getJSONObject("settings").fields())))
                                read(app.command(commit.toString()))
                            } ?: throw CancellationException("Superseded AI preference")
                            publishSnapshot(next)
                        } else {
                            val commit=JSONObject(request.toString())
                            if(publishExpiry!=null && requestType=="publish") commit.getJSONObject("draft").put("expires_at",publishExpiry.deadline(System.currentTimeMillis()/1000) ?: JSONObject.NULL)
                            val response = app.command(commit.toString())
                            val next = read(response)
                            onReply(next)
                            publishSnapshot(next.copy(published = null))
                        }
                    }
                }
                onSuccess?.invoke()
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                val message = marketErrorMessage(e) ?: "Couldn’t save that change. Check the details and try again."
                if (onError != null) onError(message) else alert.value = message
            }
            finally { if (showsBusy) { operationCount -= 1; working.value = operationCount > 0 } }
        }
    }
    private fun disableAI(epoch: Long, requestedAI: JSONObject? = null, done: () -> Unit = {}) {
        cancelLocalAI()
        val app=core ?: return
        val generation=accountGeneration
        viewModelScope.launch {
            operationCount+=1;working.value=true
            try {
                val next=withContext(Dispatchers.IO) { aiIntentGate.perform(epoch) {
                    val settings=JSONObject(app.snapshot()).optJSONObject("settings") ?: JSONObject()
                    if(requestedAI!=null) settings.put("ai",JSONObject(requestedAI.toString()))
                    settings.getJSONObject("ai").put("enabled",false)
                    read(app.command(JSONObject().put("type","set_settings").put("settings",settings).toString()))
                } }
                if(generation==accountGeneration&&next!=null) {
                    publishSnapshot(next)
                    if(next.error.isNullOrBlank()) done() else alert.value=next.error
                }
            } catch(e:CancellationException){throw e}
            catch(_:Exception){if(generation==accountGeneration) alert.value="Could not turn AI search off. Try again."}
            finally{operationCount-=1;working.value=operationCount>0}
        }
    }
    fun filter(query: String, side: String, aiSearch: Boolean = false, networkOnly: Boolean? = null, remembered: Boolean = false) =
        command(JSONObject().put("type", "set_filter").put("query", query).put("side", side).put("ai_search", aiSearch).apply {
            networkOnly?.let { put("network_only", it).put("remember_network", remembered) }
        }) { if (query.isNotBlank()) searchContinuation.start(searchContext()) }
    fun selectResultView(showAll: Boolean) {
        val current=state.value
        val useAI=!showAll && current.query.isNotBlank()
        command(JSONObject().put("type","set_filter").put("query",current.query).put("side",current.side)
            .put("ai_search",useAI).put("show_all_results",showAll)) {
            if(current.query.isNotBlank()) searchContinuation.start(searchContext())
            if(useAI && state.value.aiSearch) ai("curate")
        }
    }
    fun searchAI(query: String, side: String) = command(JSONObject().put("type", "set_filter").put("query", query).put("side", side).put("ai_search", true)) { searchContinuation.start(searchContext()); ai("curate") }
    fun save(id: String) = command(JSONObject().put("type", "save").put("id", id))
    fun action(type: String) = command(JSONObject().put("type", type))
    private fun aiTestContext(): NativeAITestContext {
        val ai = state.value.parsedSettings
        return NativeAITestContext(accountGeneration,aiIntentEpoch,ai.aiProvider,ai.aiModel,ai.aiBaseUrl,ai.aiEnabled)
    }
    private fun invalidateAITest(): Long {
        val revision=aiTestSession.invalidate();aiTestJob?.cancel();aiTestJob=null;mutableAITest.value=NativeAITestUI();return revision
    }
    fun clearAITest() {
        val ui = mutableAITest.value
        if (aiTestJob == null && !ui.busy && ui.result == null && ui.error == null && state.value.aiTestResult == null) return
        val revision=invalidateAITest();val app=core ?: return;val generation=accountGeneration
        mutableAITest.value=NativeAITestUI(busy=true)
        viewModelScope.launch {
            aiTestClearMutex.withLock { withContext(Dispatchers.IO) { runCatching {app.command("{\"type\":\"check_ai\",\"clear\":true,\"token\":\"$revision\"}")} } }
            if(accountGeneration==generation&&aiTestSession.revision==revision) mutableAITest.value=NativeAITestUI()
        }
    }
    fun testAI(sample: NativeAITestInput) {
        if(working.value || mutableAITest.value.busy || localCurationJob?.isActive==true)return
        val revision=invalidateAITest();val context=aiTestContext()
        sample.validationError?.let {mutableAITest.value=NativeAITestUI(error=it);return}
        if(state.value.demo){mutableAITest.value=NativeAITestUI(error="Preview stays offline. Leave preview to test this provider.");return}
        if(NativeAIReadiness.isLocal(context.provider)&&!localModelState.value.available){mutableAITest.value=NativeAITestUI(error=if(localModelState.value.busy) "The on-device model is preparing. Try again when ready." else "Download and verify the on-device model in Settings first.");return}
        if(!NativeAIReadiness.isLocal(context.provider)&&!NativeAIReadiness.canEnable(context.provider,context.model,context.endpoint,false)){mutableAITest.value=NativeAITestUI(error="Choose a model and provider URL before testing.");return}
        val app=core ?: return
        mutableAITest.value=NativeAITestUI(busy=true)
        aiTestJob=viewModelScope.launch {
            val started=System.nanoTime()
            try {
                val result=if(NativeAIReadiness.isLocal(context.provider)) {
                    val matched=withTimeout(45_000){NativeAITestRunner.run(sample) {engineFor(context.provider).classify(it,sandbox=true)}}
                    ensureActive()
                    NativeAITestResult(matched,(System.nanoTime()-started)/1_000_000,context.provider,context.model)
                } else withContext(Dispatchers.IO) { mutex.withLock {
                    check(aiTestSession.accepts(revision,context,aiTestContext()))
                    val settings=JSONObject(app.snapshot()).optJSONObject("settings")?.optJSONObject("ai") ?: JSONObject()
                    check(settings.optString("provider")==context.provider&&settings.optString("model")==context.model&&settings.optString("base_url")==context.endpoint&&settings.optBoolean("enabled")==context.enabled)
                    val key=secure.get(NativePreferences.keySlot(context.provider,context.endpoint))
                    val request=JSONObject().put("type","check_ai").put("api_key",key).put("test",JSONObject().put("query",sample.query).put("listing",sample.listing)).put("token",revision.toString())
                        .put("expected",JSONObject().put("provider",context.provider).put("model",context.model).put("base_url",context.endpoint).put("enabled",context.enabled))
                    aiTestClearMutex.withLock {
                        check(aiTestSession.accepts(revision,context,aiTestContext()))
                        app.command(JSONObject().put("type","check_ai").put("clear",true).put("token",revision.toString()).toString())
                    }
                    val reply=JSONObject(app.command(request.toString()))
                    val returned=reply.optJSONObject("settings")?.optJSONObject("ai") ?: JSONObject()
                    check(returned.optString("provider")==context.provider&&returned.optString("model")==context.model&&returned.optString("base_url")==context.endpoint&&returned.optBoolean("enabled")==context.enabled)
                    reply.optJSONObject("ai_test_result")?.let { NativeAITestResult.parse(it) }?.takeIf {it.provider==context.provider&&it.model==context.model}
                } }
                ensureActive()
                if(aiTestSession.accepts(revision,context,aiTestContext())) mutableAITest.value=NativeAITestUI(result=result,error=if(result==null) "Test cancelled. Try again when ready." else null)
            } catch(_:TimeoutCancellationException){if(aiTestSession.accepts(revision,context,aiTestContext())) mutableAITest.value=NativeAITestUI(error="The model took too long to finish this test.")}
            catch(e:CancellationException){throw e}
            catch(e:Exception){if(aiTestSession.accepts(revision,context,aiTestContext())) mutableAITest.value=NativeAITestUI(error=if(e.message?.contains("Stop the current search before testing.")==true) "Stop the current search before testing." else "Could not finish the test. Check this model’s settings and try again.")}
            catch(_:LinkageError){if(aiTestSession.accepts(revision,context,aiTestContext())) mutableAITest.value=NativeAITestUI(error="This model could not load on this device.")}
            catch(_:OutOfMemoryError){if(aiTestSession.accepts(revision,context,aiTestContext())) mutableAITest.value=NativeAITestUI(error="Not enough memory for this model.")}
            finally {if(aiTestSession.revision==revision) {mutableAITest.value=mutableAITest.value.copy(busy=false);aiTestJob=null}}
        }
    }
    private fun searchContext(): String {
        val snapshot = state.value
        val ai = snapshot.parsedSettings
        return listOf(snapshot.publicKey, snapshot.query, snapshot.side, ai.aiProvider, ai.aiModel, ai.aiBaseUrl, ai.aiInterests, ai.aiCurateFeed.toString()).joinToString("\n")
    }
    private fun continueDiscovery() {
        val snapshot = state.value
        val discovery = snapshot.searchDiscovery ?: return
        if (!active || working.value || mutableAITest.value.busy || localCurationJob?.isActive == true || snapshot.query.isBlank() || snapshot.error != null || discovery.loading || !discovery.hasMore) return
        val unresolved = snapshot.aiSearch && snapshot.listings.any { it.externalOrder == null && it.relevanceShow == null }
        val matches = if (snapshot.aiSearch) snapshot.listings.count { it.matchesSearch } else snapshot.listings.size
        if (!unresolved && matches < 24 && searchContinuation.claimHistory(searchContext())) command(JSONObject().put("type", "continue_search"))
    }
    private fun continueLocalSearch() {
        continueDiscovery()
        val snapshot = state.value
        val ai = snapshot.parsedSettings
        val home=homeFilterActive()
        if(browseVisible&&home&&homeStartedContext!=searchContext()){homeStartedContext=searchContext();searchContinuation.start(searchContext())}
        if (!active || working.value || mutableAITest.value.busy || localCurationJob?.isActive == true || !(home&&browseVisible||snapshot.aiSearch&&snapshot.query.isNotBlank()) || !ai.aiEnabled || snapshot.error != null) return
        if (snapshot.listings.count { it.relevanceShow != null && it.matchesSearch } >= 24) return
        val local = NativeAIReadiness.isLocal(ai.aiProvider)
        val candidates = snapshot.listings.asSequence().filter { it.externalOrder == null && it.relevanceShow == null }.map { it.localSearchRevision }
        if (searchContinuation.canReview(searchContext(), candidates.asIterable(), batchSize = if (local) 24 else 12)) {
            ai("curate")
        }
    }
    fun ai(type: String) {
        if (remoteCurationRunning || mutableAITest.value.busy) return
        val provider = state.value.parsedSettings.aiProvider
        if (NativeAIReadiness.isLocal(provider)) { runLocalCuration(checkOnly = type == "check_ai"); return }
        val requestEpoch=aiIntentEpoch
        val generation=accountGeneration
        val context=searchContext()
        val searchGeneration=state.value.searchGeneration
        remoteCurationRunning = true
        operationCount += 1; working.value = true
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { mutex.withLock {
                    val app = core ?: error("Not ready")
                    val rawInitial = JSONObject(app.snapshot())
                    val settings = rawInitial.optJSONObject("settings")?.optJSONObject("ai") ?: JSONObject()
                    check(settings.optString("provider") == provider) { "Provider changed" }
                    val key = secure.get(NativePreferences.keySlot(provider, settings.optString("base_url")))
                    val initialListings = if (type == "curate") {
                        val ls = rawInitial.optJSONArray("listings") ?: JSONArray()
                        List(ls.length()) { Listing.parse(ls.getJSONObject(it)) }
                    } else emptyList()
                    val hadCandidates = initialListings.any { it.externalOrder == null && it.relevanceShow == null }
                    val before = initialListings.asSequence().filter { it.relevanceShow != null }.map { it.localSearchRevision }.toSet()
                    val next = try {
                        if (type == "curate") remoteSnapshotLease = app to generation
                        read(app.command(JSONObject().put("type", type).put("api_key", key).toString()))
                    } finally { remoteSnapshotLease = null }
                    if (type == "curate" && requestEpoch == aiIntentEpoch && generation == accountGeneration && context == searchContext() && searchGeneration == next.searchGeneration) {
                        // Planning can reorder the selected twelve: count actual decisions, not a guessed prefix.
                        val reviewed = next.listings.asSequence().filter { it.relevanceShow != null }
                            .map { it.localSearchRevision }.filterNot { it in before }.toList()
                        searchContinuation.record(reviewed)
                        if (next.error != null || reviewed.isEmpty() && hadCandidates) searchContinuation.stop()
                    }
                    publishSnapshot(next)
                } }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { if(requestEpoch==aiIntentEpoch&&generation==accountGeneration) {
                if (type == "curate") searchContinuation.stop()
                alert.value = if (type == "curate") "Search paused. Check this provider’s settings and try again." else "Could not test this provider. Check its settings and try again."
            } }
            finally {
                remoteCurationRunning = false
                operationCount -= 1; working.value = operationCount > 0
                if (type == "curate" && requestEpoch == aiIntentEpoch && generation == accountGeneration) continueLocalSearch()
            }
        }
    }

    private fun runLocalCuration(checkOnly: Boolean) {
        if (state.value.demo || localCurationJob?.isActive == true || mutableAITest.value.busy) return
        val selected = localModel
        val previous = localCurationJob
        localCurationJob = viewModelScope.launch {
            previous?.join()
            if (!selected.state.value.available) {
                if (!checkOnly) searchContinuation.stop()
                alert.value = "Download the on-device model in Settings first."
                return@launch
            }
            operationCount += 1; working.value = true
            var batchId: String? = null
            var generation = -1L
            var searchGeneration = 0L
            var planning: LocalSearchPlanInput? = null
            val context = searchContext()
            val run = if (checkOnly) null else searchContinuation.runFor(context)
            var finished = false
            try {
                val batch = withContext(Dispatchers.IO) { mutex.withLock {
                    generation = accountGeneration
                    if (checkOnly) LocalCurationBatch("", "wooden dining table", listOf(
                        LocalCurationCandidate("local-check-table", Listing("local-check-table","","Oak dining table",
                            "Solid oak dining table, seats six.","offer","80","EUR","","furniture",null,false,false,"active","",null,null)),
                        LocalCurationCandidate("local-check-shoes", Listing("local-check-shoes","","Running shoes",
                            "A pair of used running shoes, size 42.","offer","20","EUR","","clothing",null,false,false,"active","",null,null))
                    )) else {
                        val app = core ?: error("Not ready")
                        val current = state.value
                        searchGeneration = current.searchGeneration
                        if (current.searchPlanPending && current.searchPlanTags.isNotEmpty() && current.listings.size > 24) {
                            planning = LocalSearchPlanInput(current.query, current.searchPlanTags)
                            LocalCurationBatch("", current.query, emptyList())
                        } else {
                            publishSnapshot(read(app.command(JSONObject().put("type", "begin_local_curation").toString())))
                            state.value.localCuration ?: error("Could not prepare listings")
                        }
                    }
                } }
                batchId = batch.id.takeIf { it.isNotEmpty() }
                if (!checkOnly) searchContinuation.record(batch.candidates.map { it.listing.localSearchRevision })
                if (!checkOnly && planning == null && batch.candidates.isEmpty()) {
                    finished = true
                    return@launch
                }
                var activeBatch = batch
                val checkStarted = System.nanoTime()
                val decisions = withTimeout(270_000) { selected.classify(batch, run = run, planning = planning, onPlan = { terms ->
                    withContext(Dispatchers.IO) { mutex.withLock {
                        ensureActive()
                        check(accountGeneration == generation && state.value.searchGeneration == searchGeneration) { "Search changed" }
                        val app = core ?: error("Not ready")
                        app.command(JSONObject().put("type", "apply_search_plan").put("generation", searchGeneration).put("terms", JSONArray(terms)).toString())
                        publishSnapshot(read(app.command(JSONObject().put("type", "begin_local_curation").toString())))
                        activeBatch = state.value.localCuration ?: error("Could not prepare listings")
                        batchId = activeBatch.id
                        searchContinuation.record(activeBatch.candidates.map { it.listing.localSearchRevision })
                        activeBatch
                    } }
                }, onDecision = { decision ->
                    if (!checkOnly) withContext(Dispatchers.IO) { mutex.withLock {
                        ensureActive()
                        check(accountGeneration == generation) { "Profile changed" }
                        val rows = JSONArray().put(JSONObject().put("event_id", decision.eventId)
                            .put("show", decision.show).put("reason", decision.reason).apply {
                                if (decision.unavailable) put("unavailable", true)
                                decision.score?.let { put("score", it) }
                            })
                        val request = JSONObject().put("type", "apply_local_curation").put("id", activeBatch.id)
                            .put("partial", true).put("decisions", rows)
                        publishSnapshot(read((core ?: error("Not ready")).command(request.toString())))
                    } }
                }) }
                ensureActive()
                finished = true
                if (run != null && (searchContinuation.remainingBudget(context) < 24 || state.value.listings.count { it.matchesSearch } >= 24)) {
                    stopLocalModels()
                }
                if (!checkOnly && activeBatch.candidates.isNotEmpty()) batchId = null
                if (checkOnly) alert.value = if (decisions.none { it.unavailable } && decisions.map { it.show } == listOf(true,false)) "Search check passed · %.1f s".format((System.nanoTime()-checkStarted)/1_000_000_000.0)
                    else "The model missed the search check. Listings remain visible."
            } catch (e: TimeoutCancellationException) {
                alert.value = "The model took too long. Listings remain visible."
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { alert.value = "The on-device model could not finish. Listings remain visible." }
            catch (_: LinkageError) { alert.value = "This model could not load on this device. Listings remain visible." }
            catch (_: OutOfMemoryError) { alert.value = "Not enough memory for this model. Listings remain visible." }
            finally {
                // Keep a failed local review paused until an explicit retry, as with other providers.
                if (isActive && !finished && run != null && searchContinuation.runFor(context) == run && generation == accountGeneration &&
                    searchGeneration == state.value.searchGeneration && context == searchContext()) searchContinuation.stop()
                val id = batchId
                try {
                    if (id != null) withContext(NonCancellable + Dispatchers.IO) { mutex.withLock {
                        if (accountGeneration == generation) runCatching {
                            core?.command(JSONObject().put("type", "cancel_local_curation").put("id", id).toString())
                            refreshSnapshot()
                        }
                    } }
                } finally { operationCount -= 1; working.value = operationCount > 0 }
            }
        }
    }
    fun saveSettings(settings: JSONObject, provider: String, apiKey: String, replaceKey: Boolean, expectedAIIntent: Long? = null, onIntentCommitted: (Long) -> Unit = {}, done: () -> Unit) {
        viewModelScope.launch {
            try {
                if(expectedAIIntent!=null&&expectedAIIntent!=aiIntentEpoch) return@launch
                if (replaceKey) {
                    val written=withContext(Dispatchers.IO) { aiIntentGate.perform(expectedAIIntent ?: aiIntentEpoch) {
                        NativeKeyMigration.replace(provider, NativePreferences.keySlot(provider, settings.getJSONObject("ai").optString("base_url")), apiKey, secure::put)
                        true
                    } }
                    if(written==null) return@launch
                }
                if(expectedAIIntent!=null&&expectedAIIntent!=aiIntentEpoch) return@launch
                val turningOff=JSONObject(state.value.settings).optJSONObject("ai")?.optBoolean("enabled")==true&&!settings.getJSONObject("ai").optBoolean("enabled")
                val committedEpoch=if(turningOff) aiIntentGate.advance() else expectedAIIntent ?: aiIntentEpoch
                val committed={onIntentCommitted(committedEpoch);done()}
                if(turningOff) disableAI(committedEpoch,settings.getJSONObject("ai"),committed)
                else submit(JSONObject().put("type", "set_settings").put("settings", settings), committed, null, expectedAIIntent)
            } catch (_: Exception) { alert.value = "Could not securely save your provider key." }
        }
    }
    fun markMessagesRead(messageIDs:List<String>,onComplete:(Boolean)->Unit) = submit(JSONObject().put("type","mark_messages_read").put("message_ids",JSONArray(messageIDs.take(256))),{onComplete(true)},{onComplete(false)})
    fun recordListingView(listingId: String, dwellMs: Long? = null) {
        if (listingId.isBlank()) return
        val payload = JSONObject().put("type", "record_listing_view").put("id", listingId)
        if (dwellMs != null && dwellMs >= 4_000L) payload.put("dwell_ms", dwellMs.coerceAtMost(45_000L))
        submit(payload, null, null)
    }
    fun loadVariations(listingId: String) {
        if (listingId.isBlank()) return
        submit(JSONObject().put("type", "load_variations").put("id", listingId), null, {})
    }
    fun closeVariations(listingId: String) {
        if (listingId.isBlank()) return
        submit(JSONObject().put("type", "close_variations").put("id", listingId), null, {})
    }
    fun resetPersonalization() = command(JSONObject().put("type", "reset_personalization"))
    fun setActivePushContext(peerID:String?,threadID:String?) {activePushPeerID=peerID;activePushThreadID=threadID}
    /** Opens the chat with someone; with a listing, the conversation about that listing. */
    fun openConversation(peer: String, listing: String? = null, onOpen: () -> Unit = {}) {
        command(JSONObject().put("type", "contact").put("author", peer).apply { listing?.let { put("listing_id", it) } }) {
            onOpen()
            mutablePushRoute.value = NativePushRoute(peer, listing = listing)
        }
    }
    /** A private-match chat already exists locally under its alias; it never contacts an account. */
    fun openMatchChat(chat: String, onOpen: () -> Unit) {
        if (!chat.startsWith("match:")) return
        onOpen()
        mutablePushRoute.value = NativePushRoute(chat)
    }
    fun consumePushRoute(){mutablePushRoute.value=null}
    fun suppressPush(route:NativePushRoute?):Boolean {
        if(!active || route==null || activePushPeerID!=route.peerID)return false
        val key=route.orderID?.let {"order:$it"} ?: route.threadID?.let {"thread:$it"} ?: "general"
        return activePushThreadID=="*" || activePushThreadID==key
    }
    fun pushConsentScope():String = "$accountGeneration|$pushConsentRevision|${state.value.publicKey}"
    fun setPushEnabled(enabled:Boolean,expectedOwner:String?=null,expectedScope:String?=null) {
        if(preview || NativePushBridge.current()!==this || !pushAccountReady || state.value.publicKey.isBlank() || state.value.profileNameRequired || expectedOwner!=null&&expectedOwner!=state.value.publicKey || expectedScope!=null&&expectedScope!=pushConsentScope())return
        pushConsentRevision+=1
        mutablePushEnabled.value=enabled
        lastPublishedPushFilters = null
        lastPushSyncFingerprint = null
        val owner=state.value.publicKey
        val directory=pushDirectory
        val device=pushDeviceSecret
        if(enabled && (directory == null || device == null)) return
        val generation = accountGeneration
        val revision = pushConsentRevision
        viewModelScope.launch {
            val persisted = withContext(Dispatchers.IO) {
                pushWriteMutex.withLock {
                    if (accountGeneration != generation || pushConsentRevision != revision) return@withLock false
                    runCatching {com.google.firebase.messaging.FirebaseMessaging.getInstance().isAutoInitEnabled=enabled}
                    val previewValue = if(enabled) JSONObject().put("owner",owner).put("device",device).put("directory",directory).toString() else ""
                    pushSecure.putAll(mapOf("enabled-$owner" to enabled.toString(), "preview" to previewValue))
                    pushRuntime.setEnabled(owner,enabled)
                    true
                }
            }
            if (persisted && accountGeneration == generation && pushConsentRevision == revision) {
                command(JSONObject().put("type","set_push_enabled").put("enabled",enabled)){syncPush(force = true)}
            }
        }
    }
    private fun pushSyncFingerprint(snapshot: MarketSnapshot, generation: Long, enabled: Boolean): PushSyncFingerprint {
        var convHash = snapshot.conversations.size
        for (c in snapshot.conversations) {
            convHash = 31 * convHash + c.id.hashCode()
            convHash = 31 * convHash + c.messages.size
        }
        return PushSyncFingerprint(
            generation = generation,
            owner = snapshot.publicKey,
            enabled = enabled,
            messagingReady = snapshot.messagingReady,
            profileNameRequired = snapshot.profileNameRequired,
            invite = snapshot.invite,
            relaysHash = snapshot.parsedSettings.relaysHash,
            conversationFingerprint = convHash,
            orderCount = snapshot.orders.size,
            escrowRevision = snapshot.escrowRevision,
        )
    }
    fun syncPush(force: Boolean = false) {
        val snapshot = state.value
        if(preview || !snapshot.publicKey.isNotBlank())return
        val enabled = mutablePushEnabled.value
        if(!force && !enabled)return
        val app=core ?: return;val owner=snapshot.publicKey;val generation=accountGeneration
        val fingerprint = pushSyncFingerprint(snapshot, generation, enabled)
        if (!force && lastPushSyncFingerprint == fingerprint) return
        lastPushSyncFingerprint = fingerprint
        pushSyncJob?.cancel()
        pushSyncJob = viewModelScope.launch(Dispatchers.IO) {
            if (!force) delay(250)
            if (accountGeneration != generation) return@launch
            val filters=runCatching {app.pushSnapshot()}.getOrNull() ?: return@launch
            if(accountGeneration!=generation)return@launch
            val next = owner to filters
            if (!force && lastPublishedPushFilters == next) return@launch
            lastPublishedPushFilters = next
            pushRuntime.publish(owner,filters)
        }
    }
    fun ingestBackgroundPush(payload:String) {
        if(payload.length>65536)return
        viewModelScope.launch(Dispatchers.IO) {mutex.withLock {
            core?.let {app->runCatching {app.ingestPushPayload(payload)};refreshSnapshot()}
        }}
    }
    fun handlePushIntent(intent:android.content.Intent) {
        val payload=intent.getStringExtra("market_push_payload") ?: return
        val messageID=intent.getStringExtra("market_push_message_id")
        if(core==null){
            pendingPushIntent=android.content.Intent(intent)
            intent.removeExtra("market_push_payload");intent.removeExtra("market_push_message_id");return
        }
        intent.removeExtra("market_push_payload");intent.removeExtra("market_push_message_id")
        if(payload.length>65536)return
        viewModelScope.launch(Dispatchers.IO) {mutex.withLock {
            val app=core ?: return@withLock
            runCatching {app.ingestPushPayload(payload)}
            val next=read(app.snapshot());publishSnapshot(next)
            // Never trust an externally supplied peer/order route. Resolve the message locally.
            next.conversations.firstNotNullOfOrNull {thread->thread.messages.firstOrNull {it.id==messageID}?.let {message->
                NativePushRoute(thread.id,message.context?.threadId,message.orderId ?: message.context?.orderId)
            }}?.let {mutablePushRoute.value=it}
        }}
    }
    private val memoryCallbacks = object : ComponentCallbacks2 {
        @Suppress("DEPRECATION")
        override fun onTrimMemory(level: Int) {
            when {
                level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND ||
                    level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> {
                    privatePhotos.evictAll()
                    stopLocalModels()
                    viewModelScope.launch(Dispatchers.IO) { EscrowWalletPool.close() }
                }
                level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
                    level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN -> {
                    privatePhotos.trimToSize(privatePhotos.maxSize() / 2)
                    stopLocalModels()
                }
            }
        }
        override fun onConfigurationChanged(newConfig: Configuration) {}
        @Deprecated("Deprecated in Java")
        override fun onLowMemory() {
            privatePhotos.evictAll()
            stopLocalModels()
            viewModelScope.launch(Dispatchers.IO) { EscrowWalletPool.close() }
        }
    }
    // Last on purpose: this starts on another thread at once and uses everything declared above.
    init {
        MarketPhotoCache.init(application)
        application.registerComponentCallbacks(memoryCallbacks)
        viewModelScope.launch(Dispatchers.IO) {
            try {
                mutex.withLock { openSavedAccount() }
                // Someone sharing the way behind another app still hears, more slowly, when the order is done.
                // When backgrounded and not sharing location, suspend with 0 background wakeups.
                while (isActive) {
                    if (activeFlow.value) {
                        delay(2_000)
                        if (activeFlow.value) pollSnapshot()
                    } else if (isSharingLocation()) {
                        withTimeoutOrNull(10_000) { activeFlow.first { it } }
                        if (!activeFlow.value && isSharingLocation()) pollSnapshot()
                    } else {
                        activeFlow.first { it }
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { alert.value = "Your market could not open. Close and reopen the app to try again." }
        }
    }
    override fun onCleared() {
        getApplication<Application>().unregisterComponentCallbacks(memoryCallbacks)
        keptListings.clear()
        privatePhotos.evictAll()
        if (locationShareInitialized) locationShare.end()
        stopLocalModels()
        NativePushBridge.detach(this)
        invalidateAITest()
        val app=core
        super.onCleared()
        CoroutineScope(Dispatchers.IO).launch {
            EscrowWalletPool.close()
            runCatching { app?.shutdown() }
            mutex.withLock {
                val opened=core
                if(opened!==app)runCatching {opened?.shutdown()}
                opened?.close();core=null
            }
        }
    }
}

@Immutable data class ProfileListings(val author: String, val listings: List<Listing>, val loading: Boolean, val canLoadMore: Boolean, val error: String?,
    val collections: List<ProfileCollection> = emptyList(), val collectionsError: String? = null) {
    companion object {
        fun parse(o: JSONObject): ProfileListings {
            val author = o.getString("author")
            val rows = o.optJSONArray("listings") ?: JSONArray()
            return ProfileListings(author, (0 until rows.length()).map { Listing.parse(rows.getJSONObject(it)) }.filter { it.author == author },
                o.optBoolean("loading"), o.optBoolean("can_load_more"), o.optional("error"),
                o.optJSONArray("collections")?.let { values -> List(values.length()) { ProfileCollection.parse(values.getJSONObject(it)) } }.orEmpty(),
                o.optional("collections_error"))
        }
    }
}

@Immutable data class ProfileCollection(val identifier: String, val title: String, val eventId: String, val delivery: String, val members: List<Member>) {
    @Immutable data class Member(val id: String, val listing: Listing?)
    companion object {
        fun parse(o: JSONObject): ProfileCollection {
            val members = o.getJSONArray("members")
            return ProfileCollection(o.getString("identifier"), o.getString("title"), o.getString("event_id"), o.getString("delivery"),
                List(members.length()) { index ->
                    val member = members.getJSONObject(index)
                    Member(member.getString("id"), member.optJSONObject("listing")?.let(Listing::parse))
                })
        }
    }
}

@Immutable data class PublicConnection(val badge: String?, val distance: Int?, val knownFollowers: Int, val description: String) {
    companion object { fun parse(o: JSONObject) = PublicConnection(o.optional("badge"), if(o.isNull("follow_distance")) null else o.optInt("follow_distance"), o.optInt("followed_by_friends"), o.optString("description")) }
}
@Immutable data class PublicPerson(val author: String, val name: String, val pictureUrl: String?, val connection: PublicConnection) {
    companion object {
        fun unnamed(author: String) = PublicPerson(author,NativeProfileNames.name(author),null,PublicConnection(null,null,0,""))
        fun parse(o: JSONObject) = PublicPerson(o.getString("author"), o.optString("name","Unnamed user"), o.optional("picture_url"), PublicConnection.parse(o.getJSONObject("connection")))
    }
}
@Immutable data class PublicProfile(val person: PublicPerson, val about: String, val website: String?, val following: List<PublicPerson>, val followingCount: Int,
    val followers: List<PublicPerson>, val known: List<PublicPerson>, val graphLabel: String, val graphLoaded: Boolean, val coverage: String, val loading: Boolean, val error: String?, val followersLoaded: Boolean = false, val followersLoading: Boolean = false, val followersError: String? = null) {
    companion object {
        fun parse(o: JSONObject): PublicProfile {
            fun people(key: String): List<PublicPerson> { val a = o.optJSONArray(key) ?: return emptyList(); return (0 until a.length()).map { PublicPerson.parse(a.getJSONObject(it)) } }
            return PublicProfile(PublicPerson.parse(o.getJSONObject("person")),o.optString("about"),o.optional("website"),people("following"),o.optInt("following_count"),
                people("followers"),people("followed_by_known"),o.optString("graph_label"),o.optBoolean("graph_context_loaded"),o.optString("coverage"),o.optBoolean("loading"),o.optional("error"),o.optBoolean("followers_loaded"),o.optBoolean("followers_loading"),o.optional("followers_error"))
        }
    }
}
