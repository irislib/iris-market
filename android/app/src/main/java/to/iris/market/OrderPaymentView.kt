package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Trying a payment again reuses the wallet's saved transfer, so it is only paid once. Sending money back is
 * another transfer, and so is paying again after taking the money back: that is what `round` counts.
 */
internal fun orderPaymentRequestId(orderId: String, mint: String, amount: String, returning: Boolean = false, round: Int = 0): String =
    (if (returning) "order-return:" else "order-payment:") + java.security.MessageDigest.getInstance("SHA-256")
        .digest(("$orderId\n$mint\n$amount" + if (round > 0) "\n$round" else "").toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }

/** The buyer pays the seller directly, or the seller of a cancelled order sends the money back. */
/** With [finish] a payment that was cut off goes on by itself: its amount and fee were seen when it was started. */
@Composable fun OrderPaymentView(order: MarketOrder, state: MarketSnapshot, model: MarketModel, finish: Boolean, close: () -> Unit) {
    val owner = state.publicKey
    val returning = order.returnsMoney(owner)
    val payment = order.due(owner)
    var needed by remember(order.id) { mutableStateOf<MoneyNeeded?>(null) }
    // What stood here before they changed it.
    val opened = remember(order.id) { payment?.amount }
    var finishes by remember(order.id) { mutableStateOf(finish) }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader(if (returning) "Send money back" else "Pay order", "Done", close)
        val missing = needed
        if (payment == null) Text("There is nothing to pay on this order now.")
        // Only one page can hold the wallet, so this one starts over after adding money.
        else if (missing != null) FullPage({ needed = null }) { AddMoneyView(missing, state, model) { needed = null } }
        else key(owner, payment.mint, payment.amount) { OrderPaymentReview(order, payment, opened?.takeIf { it != payment.amount }, returning, state, model, { needed = MoneyNeeded(payment.mint, it) }, { finishes.also { finishes = false } }, close) }
    }
}

@Composable private fun ColumnScope.OrderPaymentReview(order: MarketOrder, payment: OrderPayment, before: String?, returning: Boolean, state: MarketSnapshot, model: MarketModel, addMoney: (Long) -> Unit, finishes: () -> Boolean, close: () -> Unit) {
    val session = remember { NativeWalletSession(model, state.publicKey) }
    val wallet by session.state.collectAsStateWithLifecycle()
    DisposableEffect(session) { onDispose { session.close() } }
    // The order changes while this page is open, for example when the payment reaches it.
    val request = remember { orderPaymentRequestId(order.id, payment.mint, payment.amount, returning, order.takenBack) }
    fun review() = session.run {
        if (!this.state.value.ready) open()
        if (this.state.value.snapshot.optBoolean("review_required")) refresh(true)
        bringBackEarlier(order.unsent)
        if (returning) reviewRefund(payment.mint, payment.amount.toULong(), request) else reviewSend(payment.mint, payment.amount.toULong(), request)
    }
    LaunchedEffect(session) { review() }
    // Paid on another device meanwhile, or no longer wanted: the order page says so.
    val wanted = remember { order.takesPayment }
    LaunchedEffect(order.takesPayment, wallet.busy) { if (wanted && !order.takesPayment && !wallet.busy) close() }
    fun money(sats: Long) = displayWalletAmount(sats.toString(), payment.mint, state)
    val payee = state.person(if (returning) order.buyer else order.seller)
    val review = wallet.sendReview
    val paid = payment.amount.toLong()
    val amount = review?.optLong("amount_sat")?.takeIf { it > 0 } ?: paid
    UserRow(payee, order.items.joinToString { it.title }, 44.dp)
    Text(money(amount), style = MaterialTheme.typography.headlineMedium)
    before?.toLongOrNull()?.let { Text("They just changed the amount from ${money(it)} to ${money(paid)}.", Modifier.testTag("payChanged")) }
    order.agreedSats?.let { Text("This order comes to ${money(it)}. You are asked for more than that.", Modifier.testTag("payAgreed"), color = MaterialTheme.colorScheme.error) }
    if (amount < paid) Text("They paid ${money(paid)}. Payment fees take the rest.", Modifier.testTag("refundLess"), color = Muted)
    if (isTestMint(payment.mint)) Text("Test money · no bitcoin value", style = MaterialTheme.typography.bodySmall)
    val missing = wallet.missing
    if (review != null) {
        val existing = review.optBoolean("existing"); val fee = review.optLong("fee_sat")
        if (fee > 0) Text("Plus ${money(fee)} payment fee", color = Muted)
        if (existing && wallet.error.isBlank()) Text("You started this payment earlier. You only pay once.", color = Muted)
        // The order page shows what happens next.
        fun pay() = session.run { payOrder(review, order.id); withContext(Dispatchers.Main) { close() } }
        LaunchedEffect(wallet.busy) { if (existing && !wallet.busy && wallet.error.isBlank() && finishes()) pay() }
        MarketButton(if (existing) "Finish the payment" else if (returning) "Send back " + money(amount) else "Pay " + money(review.optLong("max_total_sat", amount + fee)), Modifier.testTag("payOrder"), enabled = !wallet.busy) { pay() }
    } else if (missing != null) {
        Text("You need ${money(missing)} more, payment fee included." + if (returning) " If you collected their payment on another device, send it back from there." else "", Modifier.testTag("payMissing"))
        if (wallet.usedElsewhere) Text(WalletWords.ELSEWHERE_USED, color = Muted)
        MarketButton("Add money", enabled = !wallet.busy) { addMoney(missing) }
    }
    else if (wallet.error.isNotBlank()) MarketButton("Try again", primary = false, enabled = !wallet.busy, onClick = ::review)
    else Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp); Text("Checking your wallet…", color = Muted) }
    Text(if (returning) "The money goes straight back to ${payee.displayName}. They collect it on their order." else "The money goes straight to ${payee.displayName}. Until they collect it, you can take it back.", color = Muted, style = MaterialTheme.typography.bodySmall)
    if (wallet.error.isNotBlank() && missing == null) Text(wallet.error, color = MaterialTheme.colorScheme.error)
}
