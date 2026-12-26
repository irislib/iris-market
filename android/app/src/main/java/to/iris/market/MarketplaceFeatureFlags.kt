package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

@Composable internal fun ToolSwitch(title:String, detail:String, enabled:Boolean, change:(Boolean)->Unit) {
    // The words belong to the switch, so tapping them works too.
    Row(Modifier.toggleable(enabled,role=Role.Switch,onValueChange=change),verticalAlignment=Alignment.CenterVertically, horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f)) {
            Text(title,style=MaterialTheme.typography.titleSmall)
            Text(detail,style=MaterialTheme.typography.bodySmall,color=Muted)
        }
        Switch(enabled,onCheckedChange=null)
    }
}
