package to.iris.market

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

/** Starts and stops sharing the way with the people in [order]. */
@Composable internal fun OrderLocationSharing(order: MarketOrder, model: MarketModel, active: Boolean) {
    val share = model.locationShare
    val state by share.state.collectAsStateWithLifecycle()
    val sharing = state.order == order.id
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { if (share.allowed()) share.start(order) else share.refused(order.id) }
    if (order.shareTo == null) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(enabled = active, onClick = {
            if (sharing) share.end()
            // Asks only for what is missing. The notification shows that sharing goes on, and stops it from anywhere.
            else permission.launch(listOfNotNull(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION, if (Build.VERSION.SDK_INT >= 33) Manifest.permission.POST_NOTIFICATIONS else null).toTypedArray())
        }) { Icon(if (sharing) Icons.Filled.LocationOff else Icons.Filled.MyLocation, null, Modifier.size(18.dp)); Spacer(Modifier.width(8.dp)); Text(if (sharing) "Stop sharing location" else "Share live location") }
        Text(if (sharing) "Sharing until ${if (order.live?.ride == true) "the trip ends" else "the order arrives"}, for up to one hour. You can use other apps meanwhile." else if (order.deliveryRequest?.collection != null) "Only the sender and the receiver can see it." else "Shared privately with the people in this order.", color = Muted, style = MaterialTheme.typography.bodySmall)
        state.error?.takeIf { state.failed == order.id }?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    }
}
