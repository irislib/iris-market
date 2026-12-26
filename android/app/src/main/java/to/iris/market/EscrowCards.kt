package to.iris.market

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/** A protected payment this person takes part in. Participants are the buyer, the seller and the provider. */
@Immutable data class EscrowInboxCard(val id: String, val title: String, val participants: List<String>, val listing: String, val sats: Long?, val outcome: String, val orderId: String?, val joined: Boolean = false, val testMoney: Boolean = false,
    /** What it waits for this person to do: "pay", "deliver" or answer a "return". */
    val needs: String? = null,
    /** Whom it waits for otherwise: "buyer", "seller" or "provider". "locked" and "settling" tell where its money is. */
    val awaits: String? = null) {
    fun matches(order: MarketOrder) = id == order.escrowTradeId && orderId == order.id && listing == order.items.firstOrNull()?.id &&
        participants == listOf(order.buyer, order.seller, order.escrowProvider)
    val status: String get() = when (outcome) { "release" -> "Payment released"; "refund" -> "Payment refunded"; "declined" -> "Declined"; "disputed" -> "Help requested"; else -> if (joined) "In progress" else "Invitation" }
    val past: Boolean get() = outcome in setOf("release", "refund", "declined")
    /** A job this provider has to answer or settle. */
    val needsProvider: Boolean get() = outcome == "disputed" || unanswered
    val unanswered: Boolean get() = !joined && !past
    /** What a protected payment without an order says about itself in the inbox. */
    fun standing(me: String, name: (String) -> String) = if (unanswered) "Accept or decline" else when (needs) {
        "pay" -> "Your turn to pay"; "deliver" -> "Money locked, your turn"; "return" -> "They want their money back"; else -> progress(me, name)
    }
    /** Whom everybody waits for, or where the money is. */
    fun progress(me: String, name: (String) -> String): String = when (awaits) {
        "locked" -> if (participants[0] == me) "Money locked until you release it" else "Money locked"
        "settling" -> "Money on its way"
        "buyer", "seller", "provider" -> "Waiting for " + name(participants[listOf("buyer", "seller", "provider").indexOf(awaits)])
        else -> status
    }
    /** It waits for this buyer or seller. Handing something over leaves no trace here, so that turn counts only until it has been [seen]. */
    fun waitsFor(person: String, seen: Set<String>) = participants[2] != person && (unanswered || needs != null && !(needs == "deliver" && id in seen))
    val amount: String? get() = sats?.let { MarketMoney.whole(it, testMoney) }
}

internal fun escrowCards(snapshot: JSONObject): List<EscrowInboxCard> {
    val rows = snapshot.optJSONArray("trade_steps") ?: return emptyList()
    val owner = snapshot.optString("public_key")
    val cards = linkedMapOf<String, EscrowInboxCard>()
    val joined = mutableSetOf<String>()
    for (i in 0 until rows.length()) {
        val r = rows.optJSONObject(i) ?: continue
        val s = r.optJSONObject("step") ?: continue
        // Whoever sent the invitation is in, also while the rest of it still has to go out.
        if (r.optBoolean("mine") && s.optString("action") in setOf("join", "invite")) joined += s.optString("trade_id")
        val d = s.optJSONObject("deal") ?: continue
        val actor = if (r.optBoolean("mine")) owner else r.optString("peer")
        val participants = listOf("buyer", "seller", "provider").map { d.optString(it) }
        if (s.optString("action") != "invite" || d.optString("taker") != actor || owner !in participants) continue
        val id = s.optString("trade_id")
        cards[id] = EscrowInboxCard(id, d.optString("title", "Trade"), participants, d.optString("listing_id"), d.optLong("sats").takeIf { it > 0 }, s.optString("outcome"), d.textOrNull("order_id"), testMoney = d.textOrNull("mint")?.let(::isTestMint) == true, needs = s.textOrNull("needs"), awaits = s.textOrNull("awaits"))
    }
    return cards.values.reversed().map { it.copy(joined = it.id in joined) }
}

/** Trades this person has opened since their money was locked. */
internal object SeenTurns {
    private const val IDS = "ids"
    /** Redraws the count once another one has been seen. */
    private var changes by mutableIntStateOf(0)
    private fun store(context: Context) = context.getSharedPreferences("trade-turns", Context.MODE_PRIVATE)
    private fun read(context: Context) = store(context).getString(IDS, "").orEmpty().split(' ').filter { it.isNotEmpty() }
    @Composable fun ids(): Set<String> { val context = LocalContext.current; return remember(context, changes) { read(context).toSet() } }
    fun saw(context: Context, card: EscrowInboxCard) {
        val seen = read(context)
        if (card.needs != "deliver" || card.id in seen) return
        store(context).edit().putString(IDS, (seen + card.id).takeLast(64).joinToString(" ")).apply(); changes++
    }
}

/** Trades whose automatic steps may still be ahead. */
internal val MarketSnapshot.unattendedTrades: List<String> get() = if (demo || !messagingReady) emptyList() else escrowCards.filter { card ->
    card.joined && when (card.outcome) {
        // A payment that was cut off before may have gone through.
        "declined" -> orders.any { it.id == card.orderId && it.buyer == publicKey && System.currentTimeMillis() / 1000 - it.updatedAt < 2 * 86_400 }
        // The money has settled it, and the order still has to say so.
        "refund" -> orders.any { it.id == card.orderId && !it.terminal }
        "release" -> orders.any { it.id == card.orderId && !it.terminal && it.isDecided }
        else -> true
    }
}.map { it.id }
/** Changes whenever a trade or its order does. */
internal val MarketSnapshot.escrowPageRevision: Int get() = 31 * escrowRevision + orders.filter { it.escrowTradeId != null }.map { it.id to it.status }.hashCode()

/** Protected payments that are not part of an order, in the inbox or a chat. */
@Composable internal fun EscrowCardsView(state: MarketSnapshot, model: MarketModel, peer: String? = null, listing: String? = null) {
    val context = LocalContext.current
    var active by remember(state.publicKey) { mutableStateOf<String?>(null) }
    val coordinate = listing?.removePrefix("30402:")
    val cards = remember(state.escrowCards, state.orders, state.publicKey, peer, coordinate) {
        state.unorderedTrades.filter { (if (peer == null) it.participants[2] != state.publicKey else peer in it.participants) && (coordinate == null || coordinate == it.listing) }
    }
    if (cards.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        cards.forEach { card -> OutlinedButton(onClick = { SeenTurns.saw(context, card); active = card.id }) {
            Icon(Icons.Filled.Lock, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text(listOfNotNull("Protected payment", card.title, card.amount, card.standing(state.publicKey) { state.person(it).displayName }).joinToString(" · "))
        } }
    }
    active?.let { id -> EscrowDialog(model, null, id) { state.escrowCards.find { it.id == id }?.let { SeenTurns.saw(context, it) }; active = null } }
}

/** Lazily emits what a provider settles for others into a parent [LazyColumn]: what needs them first, then the rest. */
internal fun LazyListScope.escrowJobsItems(state: MarketSnapshot, openJob: (String) -> Unit) {
    val jobs = state.escrowJobs
    if (jobs.isEmpty()) {
        item(key = "escrow-empty") {
            EmptyView("No escrow jobs yet", "Private invitations to provide escrow appear here. You choose which jobs to accept.", Icons.Filled.Lock)
        }
        return
    }
    val sections = listOf(
        "Invitations" to jobs.filter { !it.joined && !it.past },
        "In progress" to jobs.filter { it.joined && !it.past },
        "Past jobs" to jobs.filter { it.past },
    )
    sections.forEach { (title, rows) ->
        if (rows.isNotEmpty()) {
            item(key = "escrow-header-$title") {
                Text(title, color = Muted, style = MaterialTheme.typography.bodyMedium)
            }
            items(rows, key = { "escrow-job-${it.id}" }) { job ->
                EscrowJobRow(job, state) { openJob(job.id) }
            }
        }
    }
}

@Composable private fun EscrowJobRow(job: EscrowInboxCard, state: MarketSnapshot, open: () -> Unit) = Surface(Modifier.fillMaxWidth().clickable(onClick = open), color = White, shape = RoundedCornerShape(20.dp)) {
    Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(job.title.ifBlank { "Protected payment" }, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            job.amount?.let { Text(it, fontWeight = FontWeight.Medium) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(job.participants.take(2).joinToString(" · ") { state.person(it).displayName }, Modifier.weight(1f), color = Muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!job.needsProvider) Text(job.progress(state.publicKey) { state.person(it).displayName }, maxLines = 1, style = MaterialTheme.typography.bodySmall)
        }
        if (job.needsProvider) NextStepLine(if (job.joined) "They need your help" else "Accept or decline", yours = true)
    }
}

/** Whose turn it is, in one line. */
@Composable internal fun NextStepLine(title: String, yours: Boolean) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
    Icon(if (yours) Icons.Filled.ArrowCircleRight else Icons.Filled.Schedule, null, Modifier.size(17.dp), tint = if (yours) Ink else Muted)
    Text(title, color = if (yours) Ink else Muted, style = MaterialTheme.typography.bodyMedium, fontWeight = if (yours) FontWeight.SemiBold else FontWeight.Normal)
}
