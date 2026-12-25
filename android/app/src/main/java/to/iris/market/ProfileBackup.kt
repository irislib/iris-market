package to.iris.market

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Key
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Whether this person has saved their profile's key, remembered on this device only. */
internal object ProfileBackupReminder {
    private fun store(context: Context) = context.getSharedPreferences("profile-backup", Context.MODE_PRIVATE)
    /** Asks again a week after "Later", and never once it is saved. */
    fun due(context: Context, owner: String, now: Long = System.currentTimeMillis()): Boolean = now >= store(context).getLong(owner, 0)
    fun later(context: Context, owner: String) = store(context).edit().putLong(owner, System.currentTimeMillis() + 7 * 86_400_000L).apply()
    fun isSaved(context: Context, owner: String): Boolean = store(context).getLong(owner, 0) == Long.MAX_VALUE
    fun saved(context: Context, owner: String) = store(context).edit().putLong(owner, Long.MAX_VALUE).apply()
}

/** Saves the only way back into a profile that no company can reset. */
@Composable internal fun ProfileBackupView(model: MarketModel, owner: String, close: () -> Unit) = FullPage(close) {
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var key by remember { mutableStateOf("") }
    LaunchedEffect(owner) {
        withContext(Dispatchers.IO) { runCatching { model.profileBackupKey(owner) } }
            .onSuccess { if (it == null) error = "This profile’s key is kept by your signer or another device." else key = it }.onFailure { error = "Your key could not be opened. Try again." }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PageHeader("Back up your profile", "Done", close)
        Icon(Icons.Filled.Key, null, Modifier.size(34.dp))
        Text("This key is the only way back into your profile on another device. Nobody can reset it for you.", style = MaterialTheme.typography.bodyLarge)
        Text("Anyone who has it can act as you. Keep it somewhere private, such as a password manager.", color = Muted)
        MarketButton(if (copied) "Copied. Copy again" else "Copy backup key", Modifier.testTag("copyProfileBackup"), primary = !copied, enabled = key.isNotEmpty()) { copySensitive(context, key); copied = true }
        if (copied) {
            Text("Paste it somewhere safe now.", color = Muted, style = MaterialTheme.typography.bodySmall)
            MarketButton("I saved it", Modifier.testTag("profileBackupSaved")) { ProfileBackupReminder.saved(context, owner); close() }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Text("The key doesn’t bring back your orders. To keep a copy of those, sign in on a second device too. Money in your wallet has its own backup. Find it in Wallet.", color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}

/** Comes before another profile takes this one's place while its key was never saved. */
@Composable internal fun LeaveProfile(model: MarketModel, owner: String, name: String, answered: (saved: Boolean) -> Unit) {
    val context = LocalContext.current
    var backup by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf(false) }
    Icon(Icons.Filled.Key, null, Modifier.size(44.dp), tint = Forest)
    Text("Save the key to $name first", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
    Text("The money, orders and messages of $name stay on this device, but only this key opens them again. Nobody can reset it for you.", color = Muted, textAlign = TextAlign.Center)
    MarketButton("Save the key", Modifier.testTag("leaveBackUp")) { backup = true }
    TextButton(onClick = { confirming = true }, modifier = Modifier.fillMaxWidth().testTag("leaveWithoutKey")) { Text("Continue without it") }
    if (backup) ProfileBackupView(model, owner) { backup = false; if (ProfileBackupReminder.isSaved(context, owner)) answered(true) }
    if (confirming) AlertDialog(onDismissRequest = { confirming = false }, title = { Text("Leave $name for good?") },
        text = { Text("Once you use another profile, you can’t come back to this one. Any money in its wallet is lost to you.") },
        confirmButton = { TextButton(onClick = { confirming = false; answered(false) }) { Text("Leave without the key", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirming = false }) { Text("Cancel") } })
}

/** True once it is known that this device holds the profile's own key. */
@Composable internal fun rememberCanBackUp(model: MarketModel, owner: String): Boolean {
    var can by remember(owner) { mutableStateOf(false) }
    LaunchedEffect(owner) { can = withContext(Dispatchers.IO) { runCatching { model.profileBackupKey(owner) }.getOrNull() != null } }
    return can
}

/** Shown with the orders of someone who has not saved their key yet. */
@Composable internal fun ProfileBackupReminderCard(model: MarketModel, owner: String, alone: Boolean, answered: () -> Unit) {
    val context = LocalContext.current
    var open by remember { mutableStateOf(false) }
    Surface(color = White, shape = RoundedCornerShape(20.dp)) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) { Icon(Icons.Filled.Key, null, Modifier.size(20.dp)); Text("Don’t lose your profile", fontWeight = FontWeight.SemiBold) }
            Text("Nobody can reset it for you. A backup brings back your name, listings and reviews, but not your orders. ${if (alone) "Sign in on a second device to keep a copy of those. " else ""}Money has its own backup in Wallet.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                MarketButton("Back up", Modifier.weight(1f).testTag("backUpProfile")) { open = true }
                MarketButton("Later", Modifier.weight(1f), primary = false) { ProfileBackupReminder.later(context, owner); answered() }
            }
        }
    }
    if (open) ProfileBackupView(model, owner) { open = false; answered() }
}
