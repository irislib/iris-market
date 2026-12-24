package to.iris.market

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountBalanceWallet
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.json.JSONObject

/** A bearer payment is never redeemed or placed on the clipboard without an explicit action. */
data class CashuPayment(val token: String, val amount: String, val mint: String, val unit: String, val status: String, val testOnly:Boolean=false) {
    val displayAmount: String get() {
        val value = amount.toLongOrNull()
        return if (value != null && unit.lowercase() in listOf("sat", "sats")) MarketMoney.whole(value, testOnly || isTestMint(mint)) else "$amount ${unit.uppercase()}"
    }
    val mintLabel: String get() = runCatching { java.net.URI(mint).host }.getOrNull() ?: "Mint"
    companion object {
        fun parse(value: JSONObject): CashuPayment = CashuPayment(value.getString("token"), value.getString("amount"), value.getString("mint"), value.getString("unit"), value.optString("status", "unverified"),value.optBoolean("test_only"))
    }
}

@Composable fun PaymentMessage(payment: CashuPayment, mine: Boolean) {
    val openWallet = LocalWalletOpener.current
    val formatAmount = LocalWalletAmountFormatter.current
    val displayAmount = if(payment.unit.lowercase() in listOf("sat","sats")) formatAmount(payment.amount,payment.mint,payment.testOnly) else payment.displayAmount
    val context = LocalContext.current
    var copied by remember(payment.token) { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { delay(2500); copied = false } }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(Icons.Filled.AccountBalanceWallet, "Payment", Modifier.size(25.dp))
        Text(displayAmount, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
        if(displayAmount!=payment.displayAmount)Text(payment.displayAmount,style=MaterialTheme.typography.bodySmall)
        Text(payment.mintLabel, style = MaterialTheme.typography.bodySmall)
        Text("Open it in your wallet to keep the money.", style = MaterialTheme.typography.bodySmall)
        TextButton(onClick={openWallet(payment.token)}) { Text("Open in wallet") }
        TextButton(onClick = {
            val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = ClipData.newPlainText("Payment code", payment.token)
            if (Build.VERSION.SDK_INT >= 33) {
                clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
            }
            manager.setPrimaryClip(clip)
            copied = true
        }, colors = ButtonDefaults.textButtonColors(contentColor = if (mine) OnInk else Ink)) {
            Icon(Icons.Filled.ContentCopy, null, Modifier.size(16.dp)); Spacer(Modifier.width(7.dp)); Text(if (copied) "Copied" else "Copy payment code")
        }
    }
}
