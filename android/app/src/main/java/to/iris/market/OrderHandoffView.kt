package to.iris.market

import android.os.SystemClock
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import org.json.JSONObject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun handoffQRValue(raw: String): String? = raw.takeIf {
    it.length in 16..220 && (it.startsWith("iris-handoff:1:") || it.startsWith("iris-handoff:2:pickup:")) && it.all { c -> c.code in 33..126 }
}

internal fun receiptQRValue(raw: String): String? = raw.takeIf {
    it.length <= 384 && it.startsWith("iris-pickup-receipt:1:") && it.all { c -> c.code in 33..126 }
}

internal fun handoffQRModules(pass: String): List<List<Boolean>> {
    require(handoffQRValue(pass) != null || receiptQRValue(pass) != null)
    val qr = QRCodeWriter().encode(pass, BarcodeFormat.QR_CODE, 1, 1, mapOf(EncodeHintType.MARGIN to 0))
    return List(qr.height) { y -> List(qr.width) { x -> qr[x, y] } }
}

/** What a person does at a handover: show their code or scan the other person's. */
@Composable internal fun OrderHandoffActions(handoffs: List<OrderHandoff>, busy: Boolean, scansPickup: Boolean = false,
    show: suspend (String) -> String, verify: suspend (String, String) -> Unit) {
    val scope = rememberCoroutineScope()
    var active by remember { mutableStateOf<OrderHandoff?>(null) }
    var checking by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val collector = OrderHandoff("pickup", "scan").takeIf { scansPickup }
    val offered = listOfNotNull(collector) + handoffs
    LaunchedEffect(offered) { if (active !in offered) active = null }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        offered.forEach { handoff ->
            if (handoff.action == "checked") HandoffNote(handoff.buttonLabel)
            else OutlinedButton(enabled = !busy && !checking, onClick = { error = null; active = handoff }, modifier = Modifier.fillMaxWidth().height(50.dp), shape = RoundedCornerShape(15.dp)) {
                Icon(if (handoff.action == "scan") Icons.Filled.QrCodeScanner else Icons.Filled.QrCode2, null, Modifier.size(20.dp))
                Spacer(Modifier.width(8.dp)); Text(handoff.buttonLabel)
            }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    active?.takeIf { it in offered }?.let { handoff ->
        val heading = handoff.codeName.replaceFirstChar(Char::uppercaseChar)
        if (handoff.action == "show") HandoffCodeDialog(heading, "$heading QR code", show = { show(handoff.kind) }) { active = null }
        else LocalQRScannerDialog("Scan ${handoff.codeName}", "Scan the code on the other person’s screen.",
            "Allow camera access to scan the code.", ::handoffQRValue, { pass ->
                checking = true
                scope.launch {
                    try { verify(handoff.kind, pass) }
                    catch (e: CancellationException) { throw e }
                    catch (e: Exception) { error = marketErrorMessage(e) ?: "Could not verify this code. Ask for a fresh one and scan again." }
                    finally { checking = false }
                }
            }, { active = null })
    }
}

@Composable private fun HandoffNote(text: String) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    Icon(Icons.Filled.CheckCircle, null, Modifier.size(18.dp)); Text(text, style = MaterialTheme.typography.bodyMedium)
}

@Composable private fun HandoffCodeDialog(title: String, imageLabel: String, permanent: Boolean = false, show: suspend () -> String, close: () -> Unit) {
    var attempt by remember { mutableIntStateOf(0) }
    var modules by remember { mutableStateOf<List<List<Boolean>>?>(null) }
    var message by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val dismiss by rememberUpdatedState(close)
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) dismiss() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(attempt) {
        val deadline = SystemClock.elapsedRealtime() + 120_000
        loading = true
        modules = null
        message = ""
        try {
            val grid = withContext(Dispatchers.Default) { handoffQRModules(show()) }
            if (permanent || SystemClock.elapsedRealtime() < deadline) {
                modules = grid
                loading = false
                if (permanent) return@LaunchedEffect
                delay((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0))
            }
            modules = null
            message = "This code has expired."
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { message = "Couldn’t create the code. Try again." }
        finally { loading = false }
    }
    AlertDialog(onDismissRequest = close, properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        title = { Text(title) },
        text = {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (loading) CircularProgressIndicator()
                modules?.let {
                    MarketQr(it, imageLabel)
                    Text(if (permanent) "Share this receipt only with someone involved in this pickup." else "Show this code in person. It is valid for two minutes.")
                }
                if (message.isNotBlank()) Text(message)
            }
        },
        confirmButton = { TextButton(onClick = close) { Text("Done") } },
        dismissButton = { if (!permanent || modules == null) TextButton(enabled = !loading, onClick = { attempt++ }) { Text(if (permanent) "Try again" else "Refresh code") } })
}

private enum class PickupDialog { Confirm, Authorization, Acknowledgment, Receipt, ScanReceipt }

/** A line that opens to show more. */
@Composable internal fun FoldedSection(title: String, content: @Composable ColumnScope.() -> Unit) {
    var expanded by remember(title) { mutableStateOf(false) }
    Column {
        Row(Modifier.fillMaxWidth().clickable(role = Role.Button) { expanded = !expanded }.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            Icon(if (expanded) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore, if (expanded) "Show less" else "Show more", tint = Muted)
        }
        if (expanded) Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
    }
}

/** The order page offers collecting, confirming and scanning. This folds the signed record away. */
@Composable internal fun PickupReceiptSection(order: MarketOrder, busy: Boolean, execute: suspend (JSONObject) -> String?) {
    val role = order.pickupReceiptRole
    val receipt = order.pickupReceipt
    val active = order.status == "accepted" || order.status == "in-transit"
    val scope = rememberCoroutineScope()
    var dialog by remember(role, active) { mutableStateOf<PickupDialog?>(null) }
    var working by remember { mutableStateOf(false) }
    val signedAt = receipt?.collectedAt
    val fresh by produceState(true, signedAt, receipt?.state) {
        value = true
        if (signedAt != null && receipt.state != "confirmed") {
            val remaining = (signedAt + 121) * 1000 - System.currentTimeMillis()
            if (remaining > 0) delay(remaining)
            value = false
        }
    }
    var error by remember { mutableStateOf<String?>(null) }
    val enabled = !busy && !working
    fun submit(request: JSONObject) {
        if (working) return
        working = true; error = null
        scope.launch {
            try { execute(request) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { error = marketErrorMessage(e) ?: "Could not save the pickup receipt. Try again." }
            finally { working = false }
        }
    }
    LaunchedEffect(role, receipt?.state) { if (receipt?.state == "confirmed" && dialog != PickupDialog.Receipt) dialog = null }
    if (receipt != null || role != null && role != "merchant" && active) FoldedSection("Pickup receipt") {
        receipt?.let { HandoffNote("Collected · ${orderDate(it.collectedAt)}") }
        val confirmedAt = receipt?.confirmedAt
        if (receipt?.state == "confirmed" && confirmedAt != null) {
            HandoffNote("Handed over · ${orderDate(confirmedAt)}")
            TextButton(enabled = enabled, onClick = { dialog = PickupDialog.Receipt }) { Text("Show receipt QR") }
        } else {
            Text(if (receipt == null) "It appears here after the handover. If a phone is offline, scan it from the other person’s screen."
                else if (role == "merchant" && !fresh) "Ask the collector to show a fresh pickup receipt." else "Waiting for the handover to be confirmed.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            if (role == "collector" && active) {
                if (receipt != null && fresh) TextButton(enabled = enabled, onClick = { dialog = PickupDialog.Acknowledgment }) { Text("Show pickup receipt") }
                else if (receipt != null) TextButton(enabled = enabled, onClick = { dialog = PickupDialog.Confirm }) { Text("Ask for the receipt again") }
                else if (order.escrowTradeId != null) TextButton(enabled = enabled, onClick = { dialog = PickupDialog.Confirm }) { Text("I’ve collected it") }
                if (OrderHandoff("pickup", "show") in order.handoffs) TextButton(enabled = enabled, onClick = { dialog = PickupDialog.Authorization }) { Text("Show authorization code") }
            }
            if (role == "collector" || role == "observer") TextButton(enabled = enabled, onClick = { dialog = PickupDialog.ScanReceipt }) { Text("Scan receipt QR") }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    when (dialog) {
        PickupDialog.Confirm -> AlertDialog(onDismissRequest = { dialog = null },
            title = { Text("Have you collected the item?") }, text = { Text("Your acknowledgment will be shared privately with the merchant when connected.") },
            confirmButton = { TextButton(enabled = enabled, onClick = { dialog = null; submit(JSONObject().put("type", "acknowledge_order_pickup")) }) { Text("I collected the item") } },
            dismissButton = { TextButton(onClick = { dialog = null }) { Text("Cancel") } })
        PickupDialog.Receipt, PickupDialog.Acknowledgment, PickupDialog.Authorization -> {
            val completed = dialog == PickupDialog.Receipt
            val authorization = dialog == PickupDialog.Authorization
            val title = if (completed) "Pickup receipt" else if (authorization) "Pickup code" else "Pickup acknowledgment"
            HandoffCodeDialog(title, "$title QR code", permanent = completed, show = {
                requireNotNull(execute(when {
                    completed -> JSONObject().put("type", "show_pickup_receipt")
                    authorization -> JSONObject().put("type", "show_order_handoff").put("kind", "pickup")
                    else -> JSONObject().put("type", "acknowledge_order_pickup")
                }))
            }) { dialog = null }
        }
        PickupDialog.ScanReceipt -> LocalQRScannerDialog("Scan pickup receipt", "Scan the receipt on the other person’s screen.",
            "Allow camera access to scan the code.", ::receiptQRValue, { code -> submit(JSONObject().put("type", "verify_pickup_receipt").put("receipt", code)) }, { dialog = null })
        null -> Unit
    }
}

@Composable internal fun PreviousPickupReceipts(receipts: List<PreviousPickupReceipt>, busy: Boolean, show: suspend (String) -> String) {
    var selected by remember { mutableStateOf<PreviousPickupReceipt?>(null) }
    FoldedSection("Earlier pickup receipts") {
        receipts.forEach { earlier ->
            HandoffNote("Collected · ${orderDate(earlier.collectedAt)}")
            HandoffNote("Handed over · ${orderDate(earlier.confirmedAt)}")
            TextButton(enabled = !busy, onClick = { selected = earlier }) { Text("Show earlier receipt QR") }
        }
    }
    selected?.takeIf { it in receipts }?.let { earlier ->
        HandoffCodeDialog("Earlier pickup receipt", "Earlier pickup receipt QR code", permanent = true, show = { show(earlier.reference) }) { selected = null }
    }
}
