package to.iris.market

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import to.iris.market.core.newRecoveryWords
import to.iris.market.core.profileSecretFromWords
import to.iris.market.core.publicKeyForSecret
import to.iris.market.core.recoveryWordsToCheck

/** The twelve words that a profile was made from. They stay in secure storage, apart from everything else. */
internal object RecoveryWords {
    fun name(owner: String) = "recovery-words-$owner"
    /** A new profile: its secret key, and what is kept so that its words are never lost before its key. */
    fun newProfile(): Pair<String, Map<String, String>> {
        val words = newRecoveryWords()
        val secret = profileSecretFromWords(words)
        return secret to mapOf(name(publicKeyForSecret(secret)) to words)
    }
}

/** [money] says whether the words also bring back the money on this device, [madeHere] whether this device made them. */
internal class KeptWords(val words: String, val money: Boolean, val madeHere: Boolean)

/** Whether this person said what became of their other device, remembered on this device only. */
internal object LostDevice {
    private fun store(context: Context) = context.getSharedPreferences("lost-device", Context.MODE_PRIVATE)
    fun answered(context: Context, owner: String): Boolean = store(context).getBoolean(owner, false)
    fun answer(context: Context, owner: String) = store(context).edit().putBoolean(owner, true).apply()
}

/** The words of the open profile. Null while they are being read, and when it has none. */
@Composable internal fun rememberKeptWords(model: MarketModel, owner: String): KeptWords? {
    var kept by remember(owner) { mutableStateOf<KeptWords?>(null) }
    LaunchedEffect(owner) { kept = withContext(Dispatchers.IO) { runCatching { model.recoveryWords(owner) }.getOrNull() } }
    return kept
}

/** Shows the words, and lets the person check what they wrote down by typing two of them. */
@OptIn(ExperimentalLayoutApi::class)
@Composable internal fun ColumnScope.RecoveryWordsPage(kept: KeptWords, saved: Boolean, done: () -> Unit) {
    val context = LocalContext.current
    val words = remember(kept) { kept.words.split(" ") }
    val asked = remember { recoveryWordsToCheck().map { it.toInt() } }
    var checking by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    var typed by remember { mutableStateOf(listOf("", "")) }
    var error by remember { mutableStateOf<String?>(null) }
    fun right(index: Int) = typed[index].trim().lowercase() == words[asked[index]]
    fun finish() { if (right(0) && right(1)) done() else error = "Word ${asked[if (right(0)) 1 else 0] + 1} is different on your paper. Look at the words again." }
    if (!checking) {
        Text((if (kept.money) "These words bring your profile and your money back on any device." else "These words bring your profile back on any device.") + if (saved) "" else " Write them on paper, in this order. Nobody can reset them for you.", style = MaterialTheme.typography.bodyLarge)
        Surface(color = White, shape = RoundedCornerShape(18.dp), modifier = Modifier.fillMaxWidth().testTag("recoveryWords")) {
            // A word that breaks in two is hard to copy.
            val column = if (androidx.compose.ui.platform.LocalDensity.current.fontScale > 1.3f) 1f else 0.48f
            FlowRow(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                words.forEachIndexed { index, word ->
                    Row(Modifier.fillMaxWidth(column).semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("${index + 1}", Modifier.widthIn(min = 22.dp), color = Muted)
                        Text(word, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
        if (!saved) MarketButton("I wrote them down", Modifier.testTag("wroteWordsDown")) { checking = true; error = null }
        MarketButton(if (copied) "Copied. Copy again" else "Copy", primary = false) { copySensitive(context, kept.words); copied = true }
        if (copied) Text("Paste them somewhere safe now.", color = Muted, style = MaterialTheme.typography.bodySmall)
        Text("Whoever has these words can use your profile${if (kept.money) " and your money" else ""}, so never share them.${if (kept.money) "" else " Money has its own backup. Find it in Wallet."}", color = Muted, style = MaterialTheme.typography.bodySmall)
        return
    }
    val fields = remember { listOf(FocusRequester(), FocusRequester()) }
    LaunchedEffect(Unit) { runCatching { fields[0].requestFocus() } }
    Text("Type two of the words from what you wrote down.", style = MaterialTheme.typography.bodyLarge)
    fields.forEachIndexed { index, focus ->
        OutlinedTextField(
            value = typed[index],
            // The second right word finishes it.
            onValueChange = { text -> typed = typed.toMutableList().also { it[index] = text }; error = null; if (right(0) && right(1)) done() },
            label = { Text("Word ${asked[index] + 1}") },
            singleLine = true,
            shape = RoundedCornerShape(16.dp),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password, imeAction = if (index == 0) ImeAction.Next else ImeAction.Done),
            keyboardActions = KeyboardActions(onNext = { fields[1].requestFocus() }, onDone = { finish() }),
            modifier = Modifier.fillMaxWidth().focusRequester(focus).testTag("checkWord$index"),
        )
    }
    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    MarketButton("Done", enabled = typed.all { it.isNotBlank() }) { finish() }
    MarketButton("Show the words", primary = false) { checking = false; error = null }
}
