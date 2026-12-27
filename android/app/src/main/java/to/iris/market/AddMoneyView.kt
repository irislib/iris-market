package to.iris.market

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import org.json.JSONObject

/** Adds what one payment needs, notices when it arrives and goes back to that payment. Zero sats: any amount, for the wallet itself. */
@Composable internal fun AddMoneyView(needed: MoneyNeeded, state: MarketSnapshot, model: MarketModel, close: () -> Unit) {
    val context = LocalContext.current
    // Only one page can hold the wallet, so it is handed over to the whole wallet and taken back.
    var fullWallet by remember { mutableStateOf(false) }
    var start by remember { mutableStateOf<Long?>(null) }
    if (fullWallet) { FullPage({ fullWallet = false }) { WalletView(model, state) { fullWallet = false } }; return }
    val session = remember(state.publicKey) { NativeWalletSession(model, state.publicKey) }
    val wallet by session.state.collectAsStateWithLifecycle()
    DisposableEffect(session) { onDispose { session.close() } }
    var amount by remember { mutableStateOf(needed.sats.takeIf { it > 0 }?.toString().orEmpty()) }
    var asking by remember { mutableStateOf(false) }
    var asked by remember(session) { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    val balance = wallet.balance(needed.mint)
    val invoice = wallet.invoice
    val test = isTestMint(needed.mint) || invoice?.optBoolean("test_only") == true
    val value = amount.toLongOrNull()?.takeIf { it > 0 }
    val arrived = wallet.arrived(invoice)
    fun money(sats: Long) = displayWalletAmount(sats.toString(), needed.mint, state, test)
    fun ask(sats: Long) { asking = true; session.run { topUp(needed.mint, sats.toULong()) } }
    LaunchedEffect(session) { session.run { open() } }
    LaunchedEffect(needed.mint) { PaymentMints.check(listOf(needed.mint)) }
    val refusal = PaymentMints.refusal(needed.mint)
    LaunchedEffect(wallet.ready) {
        if (!wallet.ready) return@LaunchedEffect
        // Money may have come in another way while the whole wallet was open.
        val had = start
        if (had == null) start = balance else if (balance >= had + needed.sats) close()
    }
    // What a payment needs is known, so there is nothing to choose. The wallet takes one task at a time.
    val idle = wallet.ready && !wallet.busy
    LaunchedEffect(idle, start) {
        val had = start
        if (!idle || asked || had == null || needed.sats <= 0 || balance >= had + needed.sats || refusal != null) return@LaunchedEffect
        asked = true; ask(needed.sats)
    }
    LaunchedEffect(arrived) { if (arrived) { delay(1_200); close() } }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val invoiceCode = invoice?.optString("invoice")
    val invoiceExpiresAt = invoice?.optLong("expires_at")?.takeIf { it > 0L }
    LaunchedEffect(invoiceCode, invoiceExpiresAt, arrived, lifecycle) {
        if (invoiceCode == null || arrived) return@LaunchedEffect
        var resuming = false
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var waitMs = 3_000L
            if (resuming) session.run { refresh(true) }
            resuming = true
            while (true) {
                // Somebody may have paid in its last seconds, so there is one more look after that.
                val over = invoiceExpiresAt != null && System.currentTimeMillis() / 1000 >= invoiceExpiresAt
                delay(waitMs)
                session.run { refresh(true) }
                if (over) break
                waitMs = if (waitMs == 3_000L) 5_000L else 10_000L
            }
        }
    }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader("Add money", "Cancel", close)
        if (arrived) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { Icon(Icons.Filled.CheckCircle, null); Text("Money added", style = MaterialTheme.typography.titleLarge) }
            if (needed.sats > 0) Text("Your payment is next.", color = Muted)
        } else if (invoice != null) {
            val code = invoice.getString("invoice")
            Text(money(invoice.optLong("amount")), style = MaterialTheme.typography.headlineLarge)
            if (test) Text("Test money arrives by itself. Don’t pay this with real bitcoin.", color = Muted) else {
                Text("Scan or open this in a Lightning wallet.", color = Muted)
                wallet.qr?.let { Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { InvoiceQr(it) } }
                MarketButton("Open wallet app") {
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("lightning:" + code.removePrefix("lightning:")))) }.onFailure { problem = "No Lightning wallet is available. Copy the payment code to your wallet." }
                }
                MarketButton(if (copied) "Copied" else "Copy invoice", primary = false) { copySensitive(context, code); copied = true }
            }
            Working("Waiting for the money. This page closes when it arrives.")
            if (!test) Text("No bitcoin yet? People sell it here: search for “bitcoin” on Home.", color = Muted, style = MaterialTheme.typography.bodyMedium)
        } else if (refusal != null) Text(refusal)
        else if (needed.sats > 0 && (wallet.busy || wallet.error.isBlank())) {
            Text(money(needed.sats), style = MaterialTheme.typography.headlineLarge)
            Working("Getting your invoice…")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) { Text(value?.let(::money) ?: if (needed.sats > 0) "" else "How much?", style = MaterialTheme.typography.headlineLarge); Text(if (needed.sats > 0) "What your payment and its fee still need." else "Choose how much to add to your wallet.", color = Muted) }
            OutlinedTextField(amount, { amount = it.filter { digit -> digit in '0'..'9' }.take(13) }, Modifier.fillMaxWidth().testTag("addMoneyAmount"), label = { Text(if (test) "Amount in test sats" else "Amount in sats") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            MarketButton("Continue", Modifier.testTag("addMoneyContinue"), enabled = wallet.ready && !wallet.busy && value != null) { ask(value!!) }
            // Some mints take a while to answer.
            if (wallet.busy && asking) Working("Getting your invoice…")
            Text("Next you get an invoice to pay from any bitcoin wallet that supports Lightning. " + if (test) "This is test money without value." else "No bitcoin yet? People sell it here: search for “bitcoin” on Home. ${mintLabel(needed.mint)} holds the balance until you spend it.", color = Muted, style = MaterialTheme.typography.bodyMedium)
        }
        (problem ?: wallet.error.takeIf(String::isNotBlank))?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (wallet.ready && !arrived && needed.sats > 0) TextButton(enabled = !wallet.busy, onClick = { fullWallet = true }) { Text("Other ways to add money") }
    }
}

@Composable private fun Working(text: String) =
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp); Text(text, color = Muted, style = MaterialTheme.typography.bodyMedium) }

/** Whether the money of one request for it has arrived. The balance can’t tell: spent coins of a restored wallet may leave it at the same moment. */
internal fun NativeWalletState.arrived(invoice: JSONObject?): Boolean {
    val id = invoice?.optString("id")?.takeIf(String::isNotEmpty) ?: return false
    val entries = snapshot.optJSONArray("activity") ?: return false
    return (0 until entries.length()).any { entries.getJSONObject(it).run { optString("id") == id && optString("status") == "complete" } }
}
internal fun NativeWalletState.balance(mint: String): Long {
    val rows = snapshot.optJSONArray("balances") ?: return 0
    return (0 until rows.length()).mapNotNull(rows::optJSONObject).firstOrNull { it.optString("mint").trimEnd('/') == mint.trimEnd('/') }?.optLong("amount") ?: 0
}
