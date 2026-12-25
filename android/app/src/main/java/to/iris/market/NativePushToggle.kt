package to.iris.market

import android.Manifest
import android.os.Build
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

/** Turning notifications on asks the phone first; [denied] means it said no. */
internal class NotificationAsk(val denied: Boolean, val turnOn: () -> Unit)
@Composable internal fun rememberNotificationAsk(model: MarketModel, state: MarketSnapshot): NotificationAsk {
    var denied by remember { mutableStateOf(false) }
    var requestedScope by remember { mutableStateOf<String?>(null) }
    var requestedOwner by remember { mutableStateOf<String?>(null) }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        val owner = requestedOwner; val scope = requestedScope; requestedOwner = null; requestedScope = null
        if (owner == model.state.value.publicKey && scope == model.pushConsentScope()) { denied = !allowed; if (allowed) model.setPushEnabled(true, owner, scope) }
    }
    return NotificationAsk(denied) {
        if (Build.VERSION.SDK_INT >= 33) { requestedOwner = state.publicKey; requestedScope = model.pushConsentScope(); request.launch(Manifest.permission.POST_NOTIFICATIONS) }
        else model.setPushEnabled(true, state.publicKey)
    }
}
@Composable private fun AllowNotifications() {
    val context = LocalContext.current
    TextButton(onClick = { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))) }) { Text("Allow notifications in system settings") }
}

@Composable fun NativePushToggle(model: MarketModel, state: MarketSnapshot) {
    val enabled by model.pushEnabled.collectAsStateWithLifecycle()
    val ask = rememberNotificationAsk(model, state)
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Notifications", Modifier.weight(1f))
        Spacer(Modifier.width(12.dp))
        Switch(checked = enabled, enabled = !state.demo && !state.profileNameRequired && state.publicKey.isNotBlank(), onCheckedChange = { value -> if (value) ask.turnOn() else model.setPushEnabled(false, state.publicKey) })
    }
    if (ask.denied) AllowNotifications()
}

/** Offered once with somebody's orders; the switch in Profile stays. */
internal object NotificationOffer {
    private fun store(context: Context) = context.getSharedPreferences("notification-offer", Context.MODE_PRIVATE)
    fun due(context: Context, owner: String): Boolean = !store(context).getBoolean(owner, false)
    fun answered(context: Context, owner: String) = store(context).edit().putBoolean(owner, true).apply()
}
@Composable internal fun NotificationOfferCard(model: MarketModel, state: MarketSnapshot, answered: () -> Unit) {
    val context = LocalContext.current
    val ask = rememberNotificationAsk(model, state)
    Surface(color = White, shape = RoundedCornerShape(20.dp)) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) { Icon(Icons.Filled.Notifications, null, Modifier.size(20.dp)); Text("Hear about your orders", fontWeight = FontWeight.SemiBold) }
            Text("Get a notification when an order changes or somebody writes to you, also when the app is closed.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            if (ask.denied) AllowNotifications()
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                MarketButton("Turn on", Modifier.weight(1f).testTag("turnOnNotifications"), onClick = ask.turnOn)
                MarketButton("Not now", Modifier.weight(1f), primary = false) { NotificationOffer.answered(context, state.publicKey); answered() }
            }
        }
    }
}
