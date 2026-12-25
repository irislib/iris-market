package to.iris.market

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/** A protected payment this person takes part in. Participants are the buyer, the seller and the provider. */
data class EscrowInboxCard(val id: String, val title: String, val participants: List<String>, val listing: String, val sats: Long?, val outcome: String, val orderId: String?, val joined: Boolean = false, val testMoney: Boolean = false) {
    fun matches(order: MarketOrder) = id == order.escrowTradeId && orderId == order.id && listing == order.items.firstOrNull()?.id &&
        participants == listOf(order.buyer, order.seller, order.escrowProvider)
    val status: String get() = when (outcome) { "release" -> "Payment released"; "refund" -> "Payment refunded"; "declined" -> "Declined"; "disputed" -> "Help requested"; else -> if (joined) "In progress" else "Invitation" }
    val past: Boolean get() = outcome in setOf("release", "refund", "declined")
    /** A job this provider has to answer or settle. */
    val needsProvider: Boolean get() = outcome == "disputed" || !joined && !past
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
        cards[id] = EscrowInboxCard(id, d.optString("title", "Trade"), participants, d.optString("listing_id"), d.optLong("sats").takeIf { it > 0 }, s.optString("outcome"), d.textOrNull("order_id"), testMoney = d.textOrNull("mint")?.let(::isTestMint) == true)
    }
    return cards.values.reversed().map { it.copy(joined = it.id in joined) }
}

/** An order in Orders keeps its payment usable whatever the setting says. */
internal val MarketSnapshot.escrowCards: List<EscrowInboxCard> get() = if (escrowUi) escrowInvites else {
    val linked = orders.mapNotNullTo(mutableSetOf()) { it.escrowTradeId }
    escrowInvites.filter { it.joined || it.id in linked }
}
/** Trades this person settles for others, the ones that need them first. */
internal val MarketSnapshot.escrowJobs: List<EscrowInboxCard> get() = escrowCards.filter { it.participants[2] == publicKey }.sortedByDescending { it.needsProvider }
/** This person already has a listing where people find them as a provider. */
internal val MarketSnapshot.offersEscrow: Boolean get() = listings.any { it.mine && "escrow-provider" in it.tags }
/** How many orders and escrow jobs wait for this person. */
internal val MarketSnapshot.waitingForMe: Int get() = orders.count { it.waitsForMe } + escrowJobs.count { it.needsProvider }
/** Trades whose automatic steps may still be ahead. */
internal val MarketSnapshot.unattendedTrades: List<String> get() = if (demo || !messagingReady) emptyList() else escrowCards.filter { card ->
    card.joined && when (card.outcome) {
        "declined" -> false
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
    var active by remember(state.publicKey) { mutableStateOf<String?>(null) }
    val coordinate = listing?.removePrefix("30402:")
    // Orders and Escrow jobs already show their own.
    val ordered = state.orders.mapNotNullTo(mutableSetOf()) { it.escrowTradeId }
    val cards = state.escrowCards.filter { it.id !in ordered && (if (peer == null) it.participants[2] != state.publicKey else peer in it.participants) && (coordinate == null || coordinate == it.listing) }
    if (cards.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        cards.forEach { card -> OutlinedButton(onClick = { active = card.id }) {
            Icon(Icons.Filled.Lock, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text(listOfNotNull("Escrow", card.title, card.amount, card.status).joinToString(" · "))
        } }
    }
    active?.let { id -> EscrowDialog(model, null, id) { active = null } }
}

/** What a provider settles for others: what needs them first, then the rest. */
@Composable internal fun EscrowJobsList(state: MarketSnapshot, model: MarketModel) {
    var active by remember(state.publicKey) { mutableStateOf<String?>(null) }
    val jobs = state.escrowJobs
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (jobs.isEmpty()) EmptyView("No escrow jobs yet", "Private invitations to provide escrow appear here. You choose which jobs to accept.", Icons.Filled.Lock)
        listOf("Invitations" to jobs.filter { !it.joined && !it.past }, "In progress" to jobs.filter { it.joined && !it.past }, "Past jobs" to jobs.filter { it.past }).forEach { (title, rows) ->
            if (rows.isNotEmpty()) Text(title, color = Muted, style = MaterialTheme.typography.bodyMedium)
            rows.forEach { job -> EscrowJobRow(job, state) { active = job.id } }
        }
    }
    active?.let { id -> EscrowDialog(model, null, id) { active = null } }
}

@Composable private fun EscrowJobRow(job: EscrowInboxCard, state: MarketSnapshot, open: () -> Unit) = Surface(Modifier.fillMaxWidth().clickable(onClick = open), color = White, shape = RoundedCornerShape(20.dp)) {
    Column(Modifier.padding(17.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(job.title.ifBlank { "Protected payment" }, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            job.amount?.let { Text(it, fontWeight = FontWeight.Medium) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(job.participants.take(2).joinToString(" · ") { state.person(it).displayName }, Modifier.weight(1f), color = Muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!job.needsProvider) Text(job.status, style = MaterialTheme.typography.bodySmall)
        }
        if (job.needsProvider) NextStepLine(if (job.joined) "They need your help" else "Accept or decline", yours = true)
    }
}

/** Whose turn it is, in one line. */
@Composable internal fun NextStepLine(title: String, yours: Boolean) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
    Icon(if (yours) Icons.Filled.ArrowCircleRight else Icons.Filled.Schedule, null, Modifier.size(17.dp), tint = if (yours) Ink else Muted)
    Text(title, color = if (yours) Ink else Muted, style = MaterialTheme.typography.bodyMedium, fontWeight = if (yours) FontWeight.SemiBold else FontWeight.Normal)
}
