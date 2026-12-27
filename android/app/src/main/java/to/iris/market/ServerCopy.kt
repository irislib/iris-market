package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

/** An optional locked copy of this person's orders and messages on our server. */
@Immutable data class ServerCopy(
    val on: Boolean = false,
    val saving: Boolean = false,
    val savedAt: Long? = null,
    val failed: Boolean = false,
    /** Turned off, but the server still has it. */
    val leaving: Boolean = false,
    /** Earlier orders and messages are coming in from a copy. */
    val reading: Boolean = false,
    val others: List<Other> = emptyList(),
    /** Another device kept a copy, and nobody has said yet whether this one goes on with it. */
    val offer: Boolean = false,
) {
    @Immutable data class Other(val entry: String, val at: Long, val removing: Boolean)

    /** How it is going, or nothing while there is nothing to say. */
    val line: String? get() = when {
        on && failed -> "The copy could not be saved yet. This device tries again by itself."
        saving -> "Saving the copy…"
        on && savedAt != null -> "Saved. New orders and messages follow within a minute."
        leaving -> if (failed) "The copy is turned off as soon as a server answers." else "Turning the copy off…"
        else -> null
    }

    companion object {
        fun parse(o: JSONObject) = ServerCopy(
            o.optBoolean("on"), o.optBoolean("saving"), o.optLong("saved_at").takeIf { it > 0 }, o.optBoolean("failed"), o.optBoolean("leaving"), o.optBoolean("reading"),
            o.optJSONArray("others")?.let { list -> (0 until list.length()).map { list.getJSONObject(it) }.map { Other(it.getString("entry"), it.optLong("at"), it.optBoolean("removing")) } }.orEmpty(),
            o.optBoolean("offer"),
        )
    }
}

/** Somebody who kept a copy on another device is asked once whether this one goes on with it. */
@Composable internal fun ServerCopyOfferCard(model: MarketModel) {
    Surface(color = White, shape = RoundedCornerShape(20.dp)) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Keep your copy going?", fontWeight = FontWeight.SemiBold)
            Text("Your other device kept a locked copy of your orders and messages online. This device doesn’t yet.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                MarketButton("Keep a copy", Modifier.weight(1f).testTag("keepServerCopy")) { model.command(JSONObject().put("type", "set_server_copy").put("on", true)) }
                MarketButton("Not now", Modifier.weight(1f).testTag("declineServerCopy"), primary = false) { model.command(JSONObject().put("type", "decline_server_copy")) }
            }
        }
    }
}

/** Turns the copy on or off, and deletes what other devices left there. */
@Composable internal fun ServerCopyCard(copy: ServerCopy, model: MarketModel) {
    LaunchedEffect(Unit) { model.command(JSONObject().put("type", "look_for_copies")) }
    Surface(color = White, shape = RoundedCornerShape(18.dp)) {
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                Modifier.fillMaxWidth().toggleable(copy.on, role = Role.Switch) { model.command(JSONObject().put("type", "set_server_copy").put("on", it)) }.testTag("serverCopy"),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Keep a locked copy of my orders and messages online", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                Switch(checked = copy.on, onCheckedChange = null)
            }
            Small("Your 12 words then bring those back too, even if you lose this device. Only your words open it. Servers see that you keep a copy, its size and when it changes. Turning it off throws away the key: the locked files may stay online, but nobody can open them.")
            copy.line?.let { Small(it) }
            copy.others.forEach { other ->
                Small("Another device saved a copy on ${DateFormat.getDateInstance(DateFormat.LONG).format(Date(other.at * 1000))}.")
                TextButton(enabled = !other.removing, contentPadding = PaddingValues(0.dp), onClick = { model.command(JSONObject().put("type", "remove_server_copy").put("entry", other.entry)) }) { Text(if (other.removing) "Turning it off…" else "Turn it off") }
            }
        }
    }
}

@Composable private fun Small(text: String) = Text(text, color = Muted, style = MaterialTheme.typography.bodySmall)
