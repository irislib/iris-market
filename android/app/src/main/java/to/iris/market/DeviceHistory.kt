package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Devices
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

/** What this person's other devices have, or lack, of what came before they joined. */
@Immutable data class DeviceHistory(
    /** Signed in after this one, and nobody has said yet whether they get what came before. */
    val asking: List<String> = emptyList(),
    val declined: List<String> = emptyList(),
    /** The earlier history is still on another device. */
    val waiting: Boolean = false,
    val receiving: Boolean = false,
) {
    companion object {
        const val ELSEWHERE = "If you used Iris Market on another device, open it there to bring your earlier ones over."
        fun parse(o: JSONObject) = DeviceHistory(list(o.optJSONArray("asking")), list(o.optJSONArray("declined")), o.optBoolean("waiting"), o.optBoolean("receiving"))
        private fun list(a: JSONArray?) = a?.let { (0 until it.length()).map(it::getString) } ?: emptyList()
    }
}

internal fun MarketModel.shareHistory(devices: List<String>, share: Boolean) =
    devices.forEach { command(JSONObject().put("type", "share_history").put("device", it).put("share", share)) }

/** Asks whether this person's other devices get what came before they joined. */
@Composable internal fun DeviceHistoryCard(history: DeviceHistory?, model: MarketModel, busy: Boolean, reading: Boolean) {
    if (history != null && history.asking.isNotEmpty()) Surface(color = White, shape = RoundedCornerShape(20.dp)) {
        val one = history.asking.size == 1
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Filled.Devices, null, Modifier.size(20.dp))
                Text(if (one) "You’re also signed in on another device" else "You’re also signed in on ${history.asking.size} other devices", fontWeight = FontWeight.SemiBold)
            }
            Text("Send ${if (one) "it" else "them"} your earlier orders and messages? They include addresses, so say yes only if you signed in there yourself.", color = Muted, style = MaterialTheme.typography.bodyMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                MarketButton("Send them", Modifier.weight(1f).testTag("sendHistory"), enabled = !busy) { model.shareHistory(history.asking, true) }
                MarketButton("Not now", Modifier.weight(1f).testTag("keepHistory"), primary = false, enabled = !busy) { model.shareHistory(history.asking, false) }
            }
        }
    } else if (reading || history?.receiving == true) Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        Text("Getting your earlier orders and messages…", color = Muted, style = MaterialTheme.typography.bodyMedium)
    }
}
