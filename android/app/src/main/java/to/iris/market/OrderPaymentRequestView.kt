package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

internal fun paymentRequest(mint: String, sats: Long) = JSONObject().put("payment", JSONObject().put("mint", mint).put("amount", sats.toString()).put("unit", "sat").put("status", "requested"))

/** Asks the buyer or customer for the agreed price. The amount is already filled in when its rate is known. */
@Composable fun OrderPaymentRequestView(order: MarketOrder, state: MarketSnapshot, model: MarketModel, busy: Boolean, close: () -> Unit) {
    val mints = PaymentMints.all
    LaunchedEffect(Unit) { PaymentMints.check() }
    var amount by remember(order.id) { mutableStateOf(order.payment?.amount ?: order.askSats?.toString().orEmpty()) }
    var chosen by remember { mutableStateOf(order.payment?.mint) }
    val action = if (order.payment != null) "Change the amount" else "Request payment"
    val mint = chosen ?: if (order.testPriced) PaymentMints.play else PaymentMints.preferred
    var error by remember { mutableStateOf<String?>(null) }
    val value = amount.toLongOrNull()?.takeIf { it in 1L..1_000_000_000_000L }
    val payer = state.people[order.buyer]?.displayName ?: if (order.deliveryRequest == null) "The buyer" else "The customer"
    val rate = state.satsDisplayPrice
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        PageHeader(action, "Cancel", close)
        if (order.items.isNotEmpty() && order.items.none { it.price.isBlank() }) ValueRow("Agreed price", order.formattedTotal)
        OutlinedTextField(amount, { amount = it.filter { digit -> digit in '0'..'9' }.take(13) }, Modifier.fillMaxWidth().testTag("paymentRequestAmount"), label = { Text("Amount") },
            suffix = { Text(if (isTestMint(mint)) "test sats" else "sats", color = Muted) }, textStyle = LocalTextStyle.current.copy(fontSize = 24.sp, fontWeight = FontWeight.SemiBold),
            singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
        if (value != null && rate != null && !isTestMint(mint)) ValueRow("At today’s rate", MarketMoney.display(value, rate.currency, false, rate))
        if (value != null && order.isMoreThanAgreed(value)) Text("This is more than the agreed price. $payer is warned before paying, so tell them why in messages.", Modifier.testTag("asksMore"))
        if (value != null && order.isLessThanAgreed(value)) Text("This is less than the agreed price. $payer won’t owe you the rest.", Modifier.testTag("asksLess"))
        Text("$payer sees the amount and pays from their wallet. You collect the money on this order.", color = Muted, style = MaterialTheme.typography.bodyMedium)
        if (PaymentMints.isClosed(mint)) Text("${mintLabel(mint)} takes no new money right now. Choose another service under More options, or agree on another way to pay.", color = MaterialTheme.colorScheme.error)
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        MarketButton(action, Modifier.testTag("sendPaymentRequest"), enabled = !busy && value != null && !PaymentMints.isClosed(mint)) {
            error = null
            model.updateOrder(order.id, paymentRequest(mint, value!!), close) { error = it }
        }
        FoldedSection("More options") {
            Text("Wallet service", style = MaterialTheme.typography.titleSmall)
            mints.forEach { choice ->
                Row(Modifier.fillMaxWidth().selectable(choice == mint, role = Role.RadioButton) { chosen = choice }.padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    RadioButton(choice == mint, onClick = null); Spacer(Modifier.width(10.dp)); Text(walletServiceName(choice))
                }
            }
            Text("This service holds the money until you spend it or move it out.", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable internal fun ValueRow(label: String, value: String) = Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Text(label, Modifier.weight(1f), color = Muted); Text(value)
}
