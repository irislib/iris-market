package to.iris.market

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.UUID

/** Whether the buyer's money is locked until they have the order, and who helps if something goes wrong. */
internal class OrderPaymentChoice(protected: Boolean) {
    data class Request(val listing: String, val checkout: EscrowCheckout, val provider: String)
    var protected by mutableStateOf(protected)
    /** Paying directly is never the silent default: the buyer chooses it, or is asked to. */
    var undecided by mutableStateOf(!protected)
    fun choose(value: Boolean) { protected = value; undecided = false; error = null }
    fun ready(): Boolean { error = "Choose how you want to pay.".takeIf { undecided }; return !undecided }
    var otherProvider by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var sending by mutableStateOf<Request?>(null)
    /** The suggested provider. */
    var provider by mutableStateOf<EscrowDefault?>(null)
    /** The order has no total in sats yet, so the next page asks for it. */
    var needsAmount by mutableStateOf(false)
    /** Stays the same for this checkout, so trying again never creates a second order. */
    val tradeId: String = (UUID.randomUUID().toString() + UUID.randomUUID()).replace("-", "")
    /** The payment page comes first, instead of sending the order in one step. */
    val choosesProvider: Boolean get() = protected && (otherProvider || provider == null || needsAmount)
    val nextTitle: String get() = if (otherProvider || provider == null) "Choose escrow provider" else "Continue"
    fun send(listing: String, checkout: EscrowCheckout) {
        val chosen = provider ?: return
        if (sending != null) return
        error = null; sending = Request(listing, checkout, chosen.profile)
    }
}

/** The provider to suggest: configured and not part of this order. */
internal fun MarketSnapshot.suggestedProvider(listing: Listing): EscrowDefault? =
    escrowDefault?.takeIf { it.profile != listing.author && it.profile != publicKey }

@Composable internal fun OrderPaymentChoiceView(choice: OrderPaymentChoice, listing: Listing, quantity: Int, delivery: DeliveryCost?, state: MarketSnapshot, openProfile: (String) -> Unit) {
    val suggested = state.suggestedProvider(listing); val sats = state.sats(listing, quantity, delivery)
    SideEffect { choice.provider = suggested; choice.needsAmount = sats == null }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Payment", style = MaterialTheme.typography.titleMedium)
        val helper = suggested?.name?.takeUnless { choice.otherProvider } ?: "An escrow provider"
        PaymentOption(choice.protected, "Protected payment", "Your money is locked until ${if (listing.isTransport) "the job is done" else "you have your order"}. Something wrong? $helper helps settle it.", Modifier.testTag("protectedPayment")) { choice.choose(true) }
        if (choice.protected && suggested != null) Column(Modifier.padding(horizontal = 6.dp)) {
            Text(if (choice.otherProvider) "You choose the provider next." else suggested.notice, color = Muted, style = MaterialTheme.typography.bodySmall)
            if (!choice.otherProvider) TextButton(onClick = { openProfile(suggested.profile) }, contentPadding = PaddingValues(0.dp)) { Text("About ${suggested.name}") }
            TextButton(onClick = { choice.otherProvider = !choice.otherProvider }, contentPadding = PaddingValues(0.dp)) { Text(if (choice.otherProvider) "Use ${suggested.name}" else "Use another escrow provider") }
            if (!choice.otherProvider && sats == null) Text("${if ((listing.price.toDoubleOrNull() ?: 0.0) > 0) "Today’s exchange rate isn’t available right now." else "This has no fixed price."} Next, you set the amount in sats.", Modifier.testTag("amountNext"), color = Muted, style = MaterialTheme.typography.bodySmall)
            if (!choice.otherProvider && !MarketMoney.inSats(listing.currency)) sats?.let { Text("You will lock ${MarketMoney.whole(it)} at today’s rate.", color = Muted, style = MaterialTheme.typography.bodySmall) }
        }
        PaymentOption(!choice.protected && !choice.undecided, if (listing.isTransport) "Pay them directly" else "Pay the seller directly", "Choose this only if you trust ${if (listing.isTransport) "them" else "the seller"}. Nobody can help you get the money back.", Modifier.testTag("directPayment")) { choice.choose(false) }
        choice.error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
    }
}

@Composable private fun PaymentOption(selected: Boolean, title: String, detail: String, modifier: Modifier, choose: () -> Unit) =
    Surface(modifier.fillMaxWidth().selectable(selected, role = Role.RadioButton, onClick = choose), color = White, shape = RoundedCornerShape(16.dp), border = BorderStroke(if (selected) 2.dp else 1.dp, if (selected) Ink else Line)) {
        Row(Modifier.padding(15.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            RadioButton(selected, onClick = null)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) { Text(title, fontWeight = FontWeight.SemiBold); Text(detail, color = Muted, style = MaterialTheme.typography.bodyMedium) }
        }
    }

/** When money moves, said before the button that sends the order. */
/** [direct]: the order offers no protection, so the page has not said yet who holds the money. */
@Composable internal fun OrderPaymentTiming(protected: Boolean, trip: Boolean = false, direct: Boolean = false, several: Boolean = false) {
    if (direct) Text("You pay ${if (trip) "them" else "the seller"} directly${if (several) " for several items in one order" else ""}. Order only if you trust them: nobody can help you get the money back.", Modifier.testTag("paidDirectly"), color = Muted, style = MaterialTheme.typography.bodyMedium)
    Text(if (protected) "You pay only after ${if (trip) "they accept" else "the seller accepts"}." else "${if (trip) "They confirm" else "The seller confirms"} your request first. No payment is taken here.", color = Muted, style = MaterialTheme.typography.bodyMedium)
}

/** Sends the reviewed order with the suggested provider, then opens it. */
@Composable internal fun OrderPaymentSender(choice: OrderPaymentChoice, model: MarketModel, onOrder: (String) -> Unit) {
    val request = choice.sending ?: return
    var created by remember { mutableStateOf<String?>(null) }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp); Text("Sending your order…", color = Muted, style = MaterialTheme.typography.bodyMedium) }
    EscrowOrderRequest(model, request.listing, request.provider, choice.tradeId, request.checkout, onOrder = { created = it }) { error ->
        choice.sending = null
        // The order page finishes an invitation that could not be sent yet.
        created?.let(onOrder) ?: run { choice.error = error ?: "Could not send this order. Try again." }
    }
}
